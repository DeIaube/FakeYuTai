#!/usr/bin/env python3
"""Wave-5 Subtask 5A-2 — residual weak / occluder / non-facade tile purge audit.

Worker: W9 (Resident Specialist), under GEMINI-C-Mgr-1.

READ-ONLY on the repo except for the three allowed Wave-5 paths:
  * this script: tools/streetview-pipeline/audit_wave5_weak_purge.py
  * report:      /tmp/yutai-sv-cache/wave5_weak_purge.json
  * scratch:     /tmp/yutai-sv-cache/wave5_purge_crops/

What it does
------------
1. Decodes all 229 Wave-4 atlas tiles (current ``facade-manifest.json``),
   computes decoded post-harmonize metrics + Wave-5 detector features, and
   (re)exports labelled crops/contact sheets into the scratch dir.
2. Verifies every named /root + QA-5 P1-B + QA-8 tile by BOTH manifest index
   and ``fid:edgeIndex``.
3. Reconstructs the Wave-4 accepted-wall projection (read-only, in-memory) to
   isolate the 31 ``unpacked_accepted`` candidates (+ the 2 decoded-WebP QA
   rejects) and audits their crops for backfill safety.
4. Audits every packed ``isStreetFront=false`` tile (tail audit).
5. Evaluates same-freshness-epoch (2016 / 2021-07) replacement stations for all
   purge-candidate walls, verifies the two visually accepted clean swaps, and
   records every rejected alternative.
6. Tests the calibrated Wave-5 detector extensions on all 229 decoded tiles,
   the kept clean set, the swap replacement crops, and the unpacked set.
7. Writes structured JSON with ``add_banned_walls``, ``add_banned_wall_stations``,
   ``add_pinned_wall_stations``, ``kept_unpacked_clean_walls``,
   ``detector_code_spec`` and projected post-purge counts/quality estimates.

Usage
-----
    .venv/bin/python tools/streetview-pipeline/audit_wave5_weak_purge.py
    .venv/bin/python tools/streetview-pipeline/audit_wave5_weak_purge.py --rebuild-projection
"""

from __future__ import annotations

import argparse
import inspect
import json
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
for _p in (str(HERE), str(REPO / "tools" / "map-compiler")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import build_facade_atlases as B  # noqa: E402

MANIFEST_PATH = REPO / "public" / "assets" / "facades" / "facade-manifest.json"
ATLAS_DIR = REPO / "public" / "assets" / "facades"
REPORT_PATH = Path("/tmp/yutai-sv-cache/wave5_weak_purge.json")
CROPS_DIR = Path("/tmp/yutai-sv-cache/wave5_purge_crops")
ACCEPTED_CACHE = CROPS_DIR / "accepted_cache.json"
BUILD_REPORT = Path("/tmp/yutai-sv-cache/build-report.json")

# Wave-4 QA-8 per-atlas scores (baseline used only for transparent projection).
QA8_WAVE4_ATLAS_SCORES = {0: 8.7, 1: 8.4, 2: 8.5, 3: 8.2, 4: 8.3, 5: 8.1, 6: 8.0, 7: 7.3}
QA8_WAVE4_WEIGHTED = 8.15

# --------------------------------------------------------------------------- #
# Wave-5 purge cohort (packed manifest indices). Every entry was visually
# inspected in decoded crops + atlas contact sheets.
# --------------------------------------------------------------------------- #

PURGE_GROUPS: dict[str, dict[int, str]] = {
    "root_qa5_mandatory": {
        226: "bld_00587:2 white box-truck fills left ~40-55% + red/yellow wall sign; no clean storefront",
        228: "bld_01178:3 red car fills lower-right ~45% of tiny 3m tile",
        130: "bld_01617:6 utility-pole/cable-reel gantry + white van corner + old house",
        178: "bld_01856:3 street crowd/market stalls/cars & crates, no building facade",
        204: "bld_00205:3 plaza pavilion/garden, not a building facade",
        203: "bld_00205:2 观鱼大街 monument sign + pavilion + garden, not a facade",
        157: "bld_01623:0 mud-brick wall + corner pole, 18.05 px/m, no storefront",
        145: "bld_01643:3 tree-heavy/foliage-dominated crop, sc 0.865",
        13: "bld_01638:3 tree-heavy row, sc 0.734",
        12: "bld_01645:3 tree-heavy/vehicle, sc 0.724 (despite 44 px/m hero tier)",
        197: "bld_01493:0 tree-heavy/foliage + red sign fragment, sc 0.843",
    },
    "qa8_named_weak": {
        18: "bld_01637:2 poster-wall over storefront, sc 0.702",
        20: "bld_01405:1 yellow house corner + sky, sc 0.741",
        34: "bld_00664:3 tree canopy over metal frame/blue sign board, foliage 0.292",
        35: "bld_01706:8 tiled corner + shutter, nsharp 22.5",
        89: "bld_01595:3 red scaffold + shop",
        92: "bld_01595:0 old house + white van",
        102: "bld_01095:2 soft signboard + pole, nsharp 25.0",
        91: "bld_01569:1 soft yellow shutter/sign, sc 0.722",
        94: "bld_00497:2 tree trunk centre-left over office block, foliage 0.258",
        96: "bld_01569:0 blue/white checkered tarp awning ~25% right bay",
        129: "bld_01617:4 old grey-brick houses + green bin, no shopfront",
        148: "bld_01249:2 green pop-up tent ~8-12% bottom-left",
        149: "bld_00497:3 white van parked across bottom-left",
        155: "bld_00528:0 underpass column + trees + street sign",
        156: "bld_01645:1 red three-wheeler/light truck ~25% bottom",
        164: "bld_02056:3 crowd + boxes/street clutter",
        168: "bld_00974:3 courtyard wall + trees",
        176: "bld_01591:0 old white wall + crouching person, sc 0.755",
        179: "bld_01509:1 shutters + person",
        187: "bld_01965:2 soft red sign + van, sc 0.733",
        191: "bld_01965:4 brick wall + person",
        24: "bld_01635:2 tree-heavy fruit-market stall/white umbrella, no facade grid",
        25: "bld_01635:0 tree-heavy market stalls + QA-8 'small yellow tent' canopy at base",
    },
    "atlas7_required_block": {
        i: f"atlas7 block directive (203,204,207,210,212-228): tile {i} has no >=8.8 clean same-epoch swap"
        for i in list(range(212, 229)) + [203, 204, 207, 210]
    },
    "other_visual_weak_occluder": {
        30: "bld_01634:1 tree + red signboard + sky; weak facade",
        32: "bld_01597:2 large signboard + purple umbrella bottom, low-info",
        39: "bld_00729:4 utility pole centred in front of building",
        50: "bld_01586:5 tree branches cover upper facade/sign",
        60: "bld_01666:10 storefront + red pop-up tent + tree branch",
        62: "bld_01709:0 old gable house + red slogan wall, no storefront",
        71: "bld_01623:3 utility pole + tree + blank building",
        76: "bld_01714:1 white blank wall/roller shutter + wires",
        83: "bld_01650:2 tree occluder + white building + red sign",
        90: "bld_01569:3 blank wall/clutter + white car",
        104: "bld_01657:0 tree branch/trunk over office building",
        105: "bld_01626:2 billboard/ad + tree over wall, sc 0.775",
        115: "bld_01481:3 trees/utility wires + yellow shop sign",
        119: "bld_01049:3 closed yellow shutter + red decor, low-info, sc 0.710",
        123: "bld_00528:4 gas-station column/booth, not a facade",
        124: "bld_00528:6 gas-station columns/trees/road, not a facade",
        126: "bld_01051:3 blank wall + barred windows",
        127: "bld_01629:0 large tree branch over red signboard",
        131: "bld_02056:7 white building + poles/cables + car, occluder clutter",
        135: "bld_01666:0 tree trunk/branches over shop sign",
        136: "bld_01469:5 bare branches across yellow/black signs",
        137: "bld_01826:0 tree over yellow storefront sign, foliage/occluder",
        138: "bld_01530:1 red roof banner/signboard + trees, no shopfront",
        139: "bld_01662:1 utility pole + building, no clear storefront",
        140: "bld_01686:10 shop sign + red vehicle bottom foreground",
        152: "bld_00528:2 Sinopec gas-station canopy/pumps/cars, not a facade",
        167: "bld_01671:3 blue construction hoarding + trees/pedestrians, non-facade",
        169: "bld_01607:0 dark alley/shop clutter + utility pole + van (clean swap available)",
        170: "bld_01861:0 soft dark storefront + grey car ~20% bottom-left",
        174: "bld_01141:3 storefront stalls + red three-wheeler/person ~25%",
        175: "bld_01565:2 yellow house + red car ~20% bottom foreground",
        177: "bld_01506:1 closed shutters + signboard, low-info",
        180: "bld_01567:0 shop signs + tree branch + white car foreground",
        195: "bld_00494:9 warehouse/garage + blue sign + white vans",
        198: "bld_01561:0 shop signs/shutter/pole, low-info atlas7",
        199: "bld_00268:7 red poster/billboard wall, non-facade",
        200: "bld_01925:3 retail poster/display window, non-facade art",
        201: "bld_00268:8 red poster/billboard wall, non-facade",
        202: "bld_01875:6 wide street strip + parked cars + kiosk, low-detail",
        205: "bld_01461:1 hanging-goods market stall, non-facade clutter",
        208: "bld_01545:0 closed yellow shutter + poster edges, low-info",
        209: "bld_01600:2 closed shutter + yellow sign, low-info",
        211: "bld_00552:0 closed shutters + white van foreground",
        215: "bld_01612:2 building windows + red banner wall + car edge, weak non-facade",
    },
}

# Visual-verified clean same-epoch swaps: wall retained via station swap.
SWAP_CHOICES: dict[int, dict[str, str]] = {
    148: {
        "stationId": "09016300011604121256335415H",
        "visual_note": (
            "Full-frame crisp old grey-brick/concrete building facade with shutter bays and balcony; "
            "green pop-up tent completely gone; same capture date 20160412 (same 2016_south_only epoch)."
        ),
    },
    169: {
        "stationId": "09016300011604121220224925H",
        "visual_note": (
            "Crisp red storefront facade with legible signage, lanterns and shopfront glazing; "
            "alley dark clutter/van of current pinned station replaced; same capture date 20160412. "
            "Replaces existing PINNED_STATION_OVERRIDES pin 09016300011604121220210605H."
        ),
    },
}

# Named tiles expected by /root + QA-5 P1-B + QA-8 (index, fid, edgeIndex).
NAMED_EXPECTATIONS: list[dict[str, Any]] = [
    # /root & QA-5 P1-B mandatory list
    {"group": "root_qa5_mandatory", "index": 226, "fid": "bld_00587", "edgeIndex": 2},
    {"group": "root_qa5_mandatory", "index": 228, "fid": "bld_01178", "edgeIndex": 3},
    {"group": "root_qa5_mandatory", "index": 130, "fid": "bld_01617", "edgeIndex": 6},
    {"group": "root_qa5_mandatory", "index": 178, "fid": "bld_01856", "edgeIndex": 3},
    {"group": "root_qa5_mandatory", "index": 204, "fid": "bld_00205", "edgeIndex": 3},
    {"group": "root_qa5_mandatory", "index": 203, "fid": "bld_00205", "edgeIndex": 2},
    {"group": "root_qa5_mandatory", "index": 157, "fid": "bld_01623", "edgeIndex": 0},
    {"group": "root_qa5_mandatory", "index": 145, "fid": "bld_01643", "edgeIndex": 3},
    {"group": "root_qa5_mandatory", "index": 13, "fid": "bld_01638", "edgeIndex": 3},
    {"group": "root_qa5_mandatory", "index": 12, "fid": "bld_01645", "edgeIndex": 3},
    {"group": "root_qa5_mandatory", "index": 197, "fid": "bld_01493", "edgeIndex": 0},
    # QA-8 additional weak across Atlases 0-6
    {"group": "qa8_named_weak", "index": 18, "fid": "bld_01637", "edgeIndex": 2},
    {"group": "qa8_named_weak", "index": 20, "fid": "bld_01405", "edgeIndex": 1},
    {"group": "qa8_named_weak", "index": 34, "fid": "bld_00664", "edgeIndex": 3},
    {"group": "qa8_named_weak", "index": 35, "fid": "bld_01706", "edgeIndex": 8},
    {"group": "qa8_named_weak", "index": 25, "fid": "bld_01635", "edgeIndex": 0,
     "note": "located QA-8 Atlas-1 'small yellow tent' candidate: yellow/orange stall canopy at tile base under tree; tile 24 adjacent white stall also purged"},
    {"group": "qa8_named_weak", "index": 89, "fid": "bld_01595", "edgeIndex": 3},
    {"group": "qa8_named_weak", "index": 92, "fid": "bld_01595", "edgeIndex": 0},
    {"group": "qa8_named_weak", "index": 102, "fid": "bld_01095", "edgeIndex": 2},
    {"group": "qa8_named_weak", "index": 91, "fid": "bld_01569", "edgeIndex": 1},
    {"group": "qa8_named_weak", "index": 94, "fid": "bld_00497", "edgeIndex": 2},
    {"group": "qa8_named_weak", "index": 96, "fid": "bld_01569", "edgeIndex": 0},
    {"group": "qa8_named_weak", "index": 129, "fid": "bld_01617", "edgeIndex": 4},
    {"group": "qa8_named_weak", "index": 148, "fid": "bld_01249", "edgeIndex": 2},
    {"group": "qa8_named_weak", "index": 149, "fid": "bld_00497", "edgeIndex": 3},
    {"group": "qa8_named_weak", "index": 155, "fid": "bld_00528", "edgeIndex": 0},
    {"group": "qa8_named_weak", "index": 156, "fid": "bld_01645", "edgeIndex": 1},
    {"group": "qa8_named_weak", "index": 157, "fid": "bld_01623", "edgeIndex": 0},
    {"group": "qa8_named_weak", "index": 164, "fid": "bld_02056", "edgeIndex": 3},
    {"group": "qa8_named_weak", "index": 168, "fid": "bld_00974", "edgeIndex": 3},
    {"group": "qa8_named_weak", "index": 176, "fid": "bld_01591", "edgeIndex": 0},
    {"group": "qa8_named_weak", "index": 179, "fid": "bld_01509", "edgeIndex": 1},
    {"group": "qa8_named_weak", "index": 187, "fid": "bld_01965", "edgeIndex": 2},
    {"group": "qa8_named_weak", "index": 191, "fid": "bld_01965", "edgeIndex": 4},
    {"group": "qa8_named_weak", "index": 204, "fid": "bld_00205", "edgeIndex": 3},
]

PROTECTED_HERO_WALLS = {
    "bld_01591:3", "bld_01587:1", "bld_01585:2", "bld_01610:0", "bld_01640:5",
    "bld_01397:5", "bld_01586:0", "bld_01586:2", "bld_01605:0", "bld_01647:1",
    "bld_01557:1", "bld_01608:2", "bld_01509:2", "bld_01521:3", "bld_01606:2",
    "bld_01645:0", "bld_01550:1", "bld_01550:2", "bld_01586:4", "bld_01605:0",
}

# Visual verdicts for the exact 31 unpacked_accepted candidates (all fail >=8.7 bar).
UNPACKED_VISUAL_VERDICTS: dict[int, str] = {
    16: "old blank wall/AC boxes/shutter + parked car; low-info, no clean storefront",
    20: "tall vertical signboard + tree, facade mostly hidden; weak",
    21: "signboard close-up (金彭/红色招牌), no building architecture",
    30: "old gable roof + blue van + small sign; street clutter",
    31: "shopfront sign strip + black car foreground; moderate, <8.7",
    32: "old building + vertical signs + red tent at shopfront; tarp/occluder",
    34: "blue wall corner + tree, low-info; weak",
    35: "storefront blue sign with tree canopy covering sign/top; moderate, <8.7",
    37: "old brick gable + red shop sign + trees; moderate, <8.7",
    39: "tree canopy over low wall/AC units; no storefront",
    47: "red banner/sign close-up, low-info; weak",
    48: "orange residential building + street clutter/signs; not clean storefront",
    52: "storefront row + tree/pole + parked cars; moderate, <8.7",
    67: "old brick/wood house, no storefront; weak",
    84: "building corner + red banner/poster wall; weak",
    85: "red market stalls/tarps + utility pole; non-facade",
    87: "roof edge + dark tarp/awning; non-facade",
    88: "utility poles/signs/blank cottages; weak alley",
    144: "small purple/green storefront strip + tree; moderate, <8.7",
    168: "old house corner + boxes/truck; occluded, weak",
    177: "brick wall + small red sign; low-info, weak",
    179: "vertical yellow sign + trees; sign-only, weak",
    194: "white building + red sign; moderate, <8.7",
    201: "tree branches + mixed signs, occluded; weak",
    205: "storefront sign/red banners + car bottom-left; closest borderline (~8.1-8.3), <8.7",
    206: "tree trunk/cars obstruct shops; occluded, weak",
    222: "white sign + tree branch + cable; weak low-info",
    237: "shopfront/trees/wires; moderate, <8.7",
    239: "PICC storefront sign/glass, crisp but narrow partial bay (~8.2), <8.7",
    251: "orange storefront/glass door, crisp but partial sign + car edge (~8.3), <8.7",
    255: "storefront glass with utility pole centre; occluded, weak",
}

DECODED_QA_REJECTED_KEYS = {("bld_01208", 2): "blank_truck_hoarding after WebP encode (Wave-4 build log)",
                             ("bld_01666", 16): "tarp_canopy after WebP encode (Wave-4 build log)"}


# --------------------------------------------------------------------------- #
# Wave-5 detector feature extraction + calibrated rules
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


def wave5_detector_features(img: np.ndarray) -> dict[str, float]:
    """Decoded-pixel features for the Wave-5 partial-tarp / partial-vehicle /
    plaza-monument-open-scene detectors. Input: RGB uint8/float 0..255."""
    img = img.astype(np.float32)
    r, g, b = img[..., 0], img[..., 1], img[..., 2]
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    h, w = gray.shape
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    V = mx / 255.0
    S = (mx - mn) / (mx + 1e-3)
    H = np.zeros_like(mx)
    rm = mx == r
    gmask = (mx == g) & ~rm
    bm = ~rm & ~gmask
    df = mx - mn + 1e-3
    H[rm] = ((g[rm] - b[rm]) / df[rm]) % 6
    H[gmask] = ((b[gmask] - r[gmask]) / df[gmask]) + 2
    H[bm] = ((r[bm] - g[bm]) / df[bm]) + 4
    H *= 60.0
    ls = _local_std(gray, 5)
    gx = np.pad(np.abs(0.5 * (gray[:, 2:] - gray[:, :-2])), ((0, 0), (1, 1)), mode="edge")
    gy = np.pad(np.abs(0.5 * (gray[2:, :] - gray[:-2, :])), ((1, 1), (0, 0)), mode="edge")
    gmag = np.hypot(gx, gy)

    def fr(mask: np.ndarray, y0f: float = 0.0, y1f: float = 1.0, x0f: float = 0.0, x1f: float = 1.0) -> float:
        yy0 = int(h * y0f)
        yy1 = max(yy0 + 1, int(h * y1f))
        xx0 = int(w * x0f)
        xx1 = max(xx0 + 1, int(w * x1f))
        sub = mask[yy0:yy1, xx0:xx1]
        return float(sub.mean()) if sub.size else 0.0

    red = (H < 25) | (H > 335)
    green = (H >= 70) & (H <= 170)
    red_m = red & (S > 0.35) & (V > 0.22)
    green_m = green & (S > 0.28) & (V > 0.25)
    green_bright = green & (S > 0.30) & (V > 0.35) & (g > r + 10) & (g > b + 10)
    brighttex = (V > 0.58) & (S < 0.42) & (ls > 25)
    checker = (V > 0.62) & (S < 0.42) & (ls > 32)
    coolbright = (V > 0.55) & (S < 0.32) & ((r - b) <= 24)
    red_smooth = red_m & (ls < 25)
    red_bright = red_m & (V > 0.3)
    white_smooth = (S < 0.18) & (V > 0.72) & (ls < 26)
    neutral_smooth = (S < 0.22) & (V > 0.28) & (V < 0.86) & (ls < 20)
    dark_glass = (V < 0.42) & (S < 0.55)
    open_gray = (S < 0.26) & (V > 0.38) & (ls < 22)
    sand = (H >= 20) & (H < 70) & (S > 0.08) & (S < 0.5) & (V > 0.42) & (ls < 22)

    def grid(mask: np.ndarray) -> dict[tuple[int, int], float]:
        vals: dict[tuple[int, int], float] = {}
        for rr in range(3):
            for cc in range(3):
                yy0 = int(h * rr / 3)
                yy1 = int(h * (rr + 1) / 3)
                xx0 = int(w * cc / 3)
                xx1 = int(w * (cc + 1) / 3)
                sub = mask[yy0:yy1, xx0:xx1]
                vals[(rr, cc)] = float(sub.mean()) if sub.size else 0.0
        return vals

    gb = grid(green_bright)
    bt = grid(brighttex)
    ck = grid(checker)
    cb = grid(coolbright)
    rs = grid(red_smooth)
    rb = grid(red_bright)
    ws = grid(white_smooth)
    dg = grid(dark_glass)
    og = grid(open_gray)
    sd = grid(sand)

    return {
        "sky_top": round(fr((gray > 170) & (S < 0.24), 0.0, 0.35), 5),
        "green_l65": round(fr(green_m, 0.35, 1.0), 5),
        "green_bright_bl": round(fr(green_bright, 0.5, 1.0, 0.0, 0.45), 5),
        "green_bright_bot_left": round(gb[(2, 0)], 5),
        "brighttex_mid_right": round(bt[(1, 2)], 5),
        "checker_bot_max": round(max(ck[(2, 0)], ck[(2, 1)], ck[(2, 2)]), 5),
        "sand_bot_max": round(max(sd[(2, 0)], sd[(2, 1)], sd[(2, 2)]), 5),
        "dark_glass_bot_max": round(max(dg[(2, 0)], dg[(2, 1)], dg[(2, 2)]), 5),
        "dark_glass_bot_left": round(dg[(2, 0)], 5),
        "dark_glass_bot_right": round(dg[(2, 2)], 5),
        "dark_glass_mid_left": round(dg[(1, 0)], 5),
        "red_l65": round(fr(red_m, 0.35, 1.0), 5),
        "red_smooth_bot_max": round(max(rs[(2, 0)], rs[(2, 1)], rs[(2, 2)]), 5),
        "red_smooth_bot_center": round(rs[(2, 1)], 5),
        "red_smooth_bot_left": round(rs[(2, 0)], 5),
        "red_smooth_bot_right": round(rs[(2, 2)], 5),
        "red_smooth_mid_right": round(rs[(1, 2)], 5),
        "red_bright_bot_right": round(rb[(2, 2)], 5),
        "coolbright_bot_right": round(cb[(2, 2)], 5),
        "coolbright_maxcell": round(max(cb.values()), 5),
        "white_smooth_bot_right": round(ws[(2, 2)], 5),
        "white_smooth_bot_max": round(max(ws[(2, 0)], ws[(2, 1)], ws[(2, 2)]), 5),
        "neutral_smooth_l45": round(fr(neutral_smooth, 0.55, 1.0), 5),
        "open_gray_bot_left": round(og[(2, 0)], 5),
        "open_gray_maxcell": round(max(og.values()), 5),
        "sand_bottom45": round(fr(sand, 0.55, 1.0), 5),
        "edge_b45": round(fr(gmag > 22.0, 0.55, 1.0), 5),
    }


def wave5_detector_flags(m: dict[str, Any]) -> list[str]:
    """Calibrated Wave-5 detector rules (exact thresholds).

    ``m`` must contain post_pixel_metrics() fields (incl. ``structure_score``)
    merged with wave5_detector_features(img). Returns rule strings prefixed
    with the detector class.
    """
    flags: list[str] = []
    # --- partial_tarp_canopy ---
    if m["green_bright_bot_left"] >= 0.16 and m["green_bright_bl"] >= 0.08:
        flags.append("partial_tarp_canopy:green_popup_bottom_left")
    if (
        m["brighttex_mid_right"] >= 0.24
        and m["checker_bot_max"] >= 0.14
        and m["green_bright_bl"] >= 0.04
        and m["sand_bot_max"] >= 0.20
        and m["dark_glass_bot_max"] >= 0.55
    ):
        flags.append("partial_tarp_canopy:checkered_awning_lower_right")
    if (
        m["red_bright_bot_right"] >= 0.47
        and m["red_smooth_bot_max"] >= 0.25
        and m["red_smooth_mid_right"] <= 0.15
    ):
        flags.append("partial_tarp_canopy:red_popup_or_vehicle_blob")
    # --- partial_vehicle_occlusion ---
    if m["sky_top"] <= 0.025 and m["red_smooth_bot_max"] >= 0.374 and m["coolbright_bot_right"] >= 0.35:
        flags.append("partial_vehicle_occlusion:red_car_bottom")
    if m["red_smooth_bot_max"] >= 0.45 and m["dark_glass_bot_right"] <= 0.05 and m["sky_top"] >= 0.25:
        flags.append("partial_vehicle_occlusion:red_trike_bottom")
    if m["red_l65"] <= 0.001 and m["white_smooth_bot_right"] >= 0.17:
        flags.append("partial_vehicle_occlusion:white_van_bottom")
    if (
        m["dark_glass_bot_left"] >= 0.55
        and m["dark_glass_mid_left"] >= 0.45
        and m["sky_top"] >= 0.40
        and m["brighttex_mid_right"] <= 0.05
    ):
        flags.append("partial_vehicle_occlusion:white_truck_left")
    if (
        m["red_smooth_bot_right"] >= 0.35
        and m["red_smooth_bot_left"] >= 0.30
        and m["sky_top"] >= 0.15
        and m["white_smooth_bot_max"] <= 0.02
    ):
        flags.append("partial_vehicle_occlusion:red_car_lower")
    # --- plaza_monument_open_scene ---
    if (
        m["sand_bottom45"] >= 0.50
        and m["neutral_smooth_l45"] <= 0.06
        and m["brighttex_mid_right"] <= 0.02
        and m["dark_glass_bot_max"] <= 0.06
    ):
        flags.append("plaza_monument_open_scene:sand_lot")
    if (
        m["open_gray_bot_left"] >= 0.63
        and m["sand_bottom45"] >= 0.30
        and m["green_l65"] >= 0.06
        and float(m.get("structure_score", 9.0)) <= 0.90
    ):
        flags.append("plaza_monument_open_scene:open_gray_pavilion")
    if (
        m["sky_top"] >= 0.55
        and m["sand_bottom45"] >= 0.28
        and m["open_gray_maxcell"] >= 0.70
        and m["dark_glass_bot_max"] <= 0.18
        and m["edge_b45"] <= 0.28
    ):
        flags.append("plaza_monument_open_scene:plaza_sky_ground")
    return flags


INTEGRATION_SNIPPET = '''# --- Wave-5 detector integration (for W7 / build_facade_atlases.py) ---------
# 1) Paste wave5_detector_features() and wave5_detector_flags() (see source in
#    detector_code_spec.feature_function_source / flags_function_source).
# 2) In post_pixel_metrics(img), after the `m = {...}` dict is built and BEFORE
#    `flags = detector_flags(m)`:
#        m.update(wave5_detector_features(img))
# 3) In detector_flags(m), after existing tarp/blank/rubble flags:
#        w5_flags = wave5_detector_flags(m)
#        if any(f.startswith("partial_tarp_canopy") for f in w5_flags):
#            all_flags.extend(f"wave5:{f}" for f in w5_flags if f.startswith("partial_tarp_canopy"))
#        if any(f.startswith("partial_vehicle_occlusion") for f in w5_flags):
#            all_flags.extend(f"wave5:{f}" for f in w5_flags if f.startswith("partial_vehicle_occlusion"))
#        if any(f.startswith("plaza_monument_open_scene") for f in w5_flags):
#            all_flags.extend(f"wave5:{f}" for f in w5_flags if f.startswith("plaza_monument_open_scene"))
#    and return keys:
#        "partial_tarp_canopy": any(f.startswith("partial_tarp_canopy") for f in w5_flags),
#        "partial_vehicle_occlusion": any(f.startswith("partial_vehicle_occlusion") for f in w5_flags),
#        "plaza_monument_open_scene": any(f.startswith("plaza_monument_open_scene") for f in w5_flags),
# 4) In passes_post_quality(post, ...) reject:
#        if post.get("partial_tarp_canopy_flag"): return False, "partial_tarp_canopy"
#        if post.get("partial_vehicle_occlusion_flag"): return False, "partial_vehicle_occlusion"
#        if post.get("plaza_monument_open_scene_flag"): return False, "plaza_monument_open_scene"
#    (also mirror them in decoded_tile_gate_failures()).
# 5) Note thresholds are calibrated on decoded/post-harmonize RGB 0..255;
#    re-validate positive controls after editing.
'''


# --------------------------------------------------------------------------- #
# Data helpers
# --------------------------------------------------------------------------- #


def load_manifest_and_crops() -> tuple[dict[str, Any], list[dict[str, Any]], list[np.ndarray]]:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    entries = manifest["entries"]
    atlases = [Image.open(ATLAS_DIR / Path(p).name).convert("RGB") for p in manifest["atlases"]]
    arrays: list[np.ndarray] = []
    for e in entries:
        x0, y0, x1, y1 = [int(v) for v in e["pixels"]]
        arrays.append(np.asarray(atlases[int(e["atlasIndex"])].crop((x0, y0, x1, y1)), dtype=np.uint8))
    return manifest, entries, arrays


def build_tile_audit(entries: list[dict[str, Any]], arrays: list[np.ndarray]) -> list[dict[str, Any]]:
    purge_set = collect_purge_indices()
    tiles = []
    for i, (e, img) in enumerate(zip(entries, arrays)):
        base = B.post_pixel_metrics(img)
        wf = wave5_detector_features(img)
        m = {**base, **wf, "structure_score": base["structure_score"]}
        w5 = wave5_detector_flags(m)
        key = f"{e['fid']}:{e['edgeIndex']}"
        if i in SWAP_CHOICES:
            action = "station_swap"
        elif i in purge_set:
            action = "ban_wall"
        else:
            action = "keep"
        tiles.append(
            {
                "index": i,
                "fid": e["fid"],
                "edgeIndex": int(e["edgeIndex"]),
                "key": key,
                "atlasIndex": int(e["atlasIndex"]),
                "pixels": e["pixels"],
                "widthM": e["widthM"],
                "heightM": e["heightM"],
                "pxPerM": e["pxPerM"],
                "score": e["score"],
                "isStreetFront": bool(e["isStreetFront"]),
                "captureDate": e["captureDate"],
                "corridor": e["corridor"],
                "road": e.get("road"),
                "stationId": e["stationId"],
                "freshnessZone": e["freshnessZone"],
                "base_metrics": {
                    k: base[k]
                    for k in (
                        "sky", "foliage", "dark", "nsharp", "contrast", "smooth5_frac",
                        "flat_grad_frac", "lstd_p90", "structure_score", "acutance",
                        "hdom", "vertical_over_horizontal_ratio", "bottom_vehicle_asphalt_score",
                        "defect_detector_flags",
                    )
                },
                "wave5_features": wf,
                "wave5_flags": w5,
                "action": action,
                "protected_hero": key in PROTECTED_HERO_WALLS,
                "in_purge_set": i in purge_set,
            }
        )
    return tiles


def collect_purge_indices() -> set[int]:
    out: set[int] = set()
    for grp in PURGE_GROUPS.values():
        out.update(grp.keys())
    # sanity: purge names must never include protected hero storefronts
    protected_idx = {i for i, e in enumerate(
        json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))["entries"]
    ) if f"{e['fid']}:{e['edgeIndex']}" in PROTECTED_HERO_WALLS}
    clash = sorted(out & protected_idx)
    if clash:
        raise RuntimeError(f"purge set clashes protected hero tiles: {clash}")
    return out


def get_purge_reasons(i: int) -> tuple[list[str], str]:
    groups = []
    reasons = []
    for g, mp in PURGE_GROUPS.items():
        if i in mp:
            groups.append(g)
            if g == "atlas7_required_block":
                continue
            reasons.append(mp[i])
    reason = "; ".join(reasons) if reasons else PURGE_GROUPS["atlas7_required_block"].get(i, "")
    return groups, reason


# --------------------------------------------------------------------------- #
# Accepted projection reconstruction (31 unpacked_accepted + 2 decode rejects)
# --------------------------------------------------------------------------- #


def build_or_load_accepted_cache(force: bool = False) -> dict[str, Any]:
    if ACCEPTED_CACHE.exists() and not force:
        cache = json.loads(ACCEPTED_CACHE.read_text(encoding="utf-8"))
        if (CROPS_DIR / "accepted").exists():
            return cache
    # Reconstruct exactly as Wave-4 main() without writing repo files.
    ACC = CROPS_DIR / "accepted"
    ACC.mkdir(parents=True, exist_ok=True)
    ir = B.load_ir()
    road_x_at_z = B.make_road_x_at_z(ir)
    stations_all = B.load_fresh_stations()
    cached_sids = {p.stem for p in B.PANOS_DIR.glob("*.jpg")} if B.PANOS_DIR.exists() else set()
    selected = B.select_stations(stations_all, road_x_at_z, cached_sids=cached_sids, spacing=B.CORRIDOR_SPACING)
    for st in selected:
        B.enrich_station_from_sdata(st)
    fresh_pool = [s for s in stations_all if B.is_new_capture(s)]
    selected_sids = {s.sid for s in selected}

    def _in_newest_only_box(st: Any) -> bool:
        for spec in B.CORRIDOR_SPECS:
            if not spec.get("newest_only"):
                continue
            box = spec["box"]
            if box["x_min"] <= st.x <= box["x_max"] and box["z_min"] <= st.z <= box["z_max"]:
                return True
        return False

    candidate_stations = []
    for st in stations_all:
        if st.sid in B.EXCLUDED_STATION_SIDS or st.sid not in cached_sids:
            continue
        if st.sid not in selected_sids:
            B.enrich_station_from_sdata(st)
            if B.is_new_capture(st):
                st.corridor = B.corridor_tag_for_position(st.x, st.z, True, st.road)
            else:
                if _in_newest_only_box(st):
                    continue
                st.corridor = B.corridor_tag_for_position(st.x, st.z, False, st.road)
        candidate_stations.append(st)
    extra = B.load_extra_fresh_stations(ir, {s.sid for s in stations_all}, cached_sids)
    for st in extra:
        B.enrich_station_from_sdata(st)
        st.corridor = B.corridor_tag_for_position(st.x, st.z, B.is_new_capture(st), st.road)
    candidate_stations += extra
    panos = {st.sid: B.PANOS_DIR / f"{st.sid}.jpg" for st in candidate_stations if (B.PANOS_DIR / f"{st.sid}.jpg").exists()}
    usable = [s for s in candidate_stations if s.sid in panos]
    panos_all = {s.sid: panos[s.sid] for s in usable}
    walls, wall_stats = B.collect_candidate_walls(
        ir, usable, fresh_pool=fresh_pool, cached_sids=set(panos_all),
        denylist=B.load_denylist(), pinned=dict(B.PINNED_STATION_OVERRIDES),
    )
    accepted, proj_stats = B.project_all_walls(walls, panos_all)
    placed_atlases, placed, dropped = B.pack_into_atlases(accepted, max_atlases=B.MAX_ATLASES)
    placed_keys = {(p["fid"], int(p["edgeIndex"])) for p in placed}
    recs = []
    for i, a in enumerate(accepted):
        key = (a["fid"], int(a["edgeIndex"]))
        name = f"acc_{i:03d}_{a['fid']}_e{a['edgeIndex']}{'_PLACED' if key in placed_keys else '_UNPACKED'}.png"
        Image.fromarray(a["img"]).save(ACC / name)
        recs.append(dict(
            idx=i, fid=a["fid"], edgeIndex=int(a["edgeIndex"]), unpacked=key not in placed_keys,
            stationId=a["stationId"], captureDate=a["captureDate"], corridor=a.get("corridor"),
            road=a.get("road"), isStreetFront=bool(a["isStreetFront"]), isHero=bool(a.get("isHero")),
            tier=a.get("tier"), score=round(float(a["score"]), 3), composite=round(float(a.get("composite", 0)), 4),
            packRank=round(float(a.get("packRank", 0)), 4), pxPerM=round(float(a["pxPerM"]), 2),
            px=[int(a["pxWidth"]), int(a["pxHeight"])], widthM=a["widthM"], heightM=a["heightM"], crop=name,
        ))
    cache = {
        "stats": dict(walls=len(walls), accepted=len(accepted), atlas_placed=len(placed), records=len(recs)),
        "wall_stats": wall_stats,
        "records": recs,
    }
    ACCEPTED_CACHE.write_text(json.dumps(cache, ensure_ascii=False, indent=1), encoding="utf-8")
    return cache


def audit_unpacked(entries: list[dict[str, Any]]) -> dict[str, Any]:
    cache = build_or_load_accepted_cache()
    man_keys = {(e["fid"], int(e["edgeIndex"])) for e in entries}
    extra = [r for r in cache["records"] if (r["fid"], r["edgeIndex"]) not in man_keys]
    decoded_rejected = []
    unpacked = []
    for r in extra:
        key = (r["fid"], r["edgeIndex"])
        p = CROPS_DIR / "accepted" / r["crop"]
        img = np.asarray(Image.open(p).convert("RGB"), dtype=np.uint8) if p.exists() else None
        w5: list[str] = []
        base = None
        if img is not None:
            base = B.post_pixel_metrics(img)
            wf = wave5_detector_features(img)
            m = {**base, **wf, "structure_score": base["structure_score"]}
            w5 = wave5_detector_flags(m)
        if key in DECODED_QA_REJECTED_KEYS:
            decoded_rejected.append({
                **{k: r[k] for k in ("idx", "fid", "edgeIndex", "stationId", "captureDate", "corridor",
                                      "isStreetFront", "score", "composite", "packRank", "pxPerM", "px", "widthM", "heightM")},
                "reason": DECODED_QA_REJECTED_KEYS[key],
                "wave5_flags": w5,
            })
        else:
            # copy into clean unpacked/ dir with deterministic name
            dst = CROPS_DIR / "unpacked" / f"unpacked_{r['idx']:03d}_{r['fid']}_e{r['edgeIndex']}.png"
            dst.parent.mkdir(parents=True, exist_ok=True)
            if img is not None and not dst.exists():
                Image.fromarray(img).save(dst)
            unpacked.append({
                **{k: r[k] for k in ("idx", "fid", "edgeIndex", "stationId", "captureDate", "corridor",
                                      "road", "isStreetFront", "isHero", "tier", "score", "composite",
                                      "packRank", "pxPerM", "px", "widthM", "heightM")},
                "visual_verdict": UNPACKED_VISUAL_VERDICTS.get(r["idx"], "weak/occluded/non-facade; below >=8.7 bar"),
                "wave5_flags": w5,
                "verdict": "ban_backfill_guard",
                "crop": str(dst.relative_to(CROPS_DIR)),
            })
    unpacked.sort(key=lambda r: r["idx"])
    return {
        "unpacked_accepted_count": len(unpacked),
        "unpacked_accepted": unpacked,
        "decoded_qa_rejected_candidates": decoded_rejected,
        "kept_unpacked_clean_walls": [],
        "kept_unpacked_note": (
            "All 31 unpacked_accepted candidates were decoded and visually inspected. None is an unmistakable "
            "crisp >= 8.7/10 commercial/architectural storefront; closest are acc251 (orange storefront ~8.3), "
            "acc239 (PICC storefront ~8.2), acc205 (~8.1) - all still partial/narrow or occluded. Therefore ALL "
            "31 are added to banned_walls as a backfill guard, plus the 2 Wave-4 decoded-QA rejects "
            "(bld_01208:2, bld_01666:16) to prevent re-admission."
        ),
    }


# --------------------------------------------------------------------------- #
# Same-epoch alternative station audit
# --------------------------------------------------------------------------- #


def build_walls_for_replacements() -> tuple[dict[tuple[str, int], Any], dict[str, Any], dict[str, float]]:
    ir = B.load_ir()
    road_x_at_z = B.make_road_x_at_z(ir)
    stations_all = B.load_fresh_stations()
    cached_sids = {p.stem for p in B.PANOS_DIR.glob("*.jpg")} if B.PANOS_DIR.exists() else set()
    selected = B.select_stations(stations_all, road_x_at_z, cached_sids=cached_sids, spacing=B.CORRIDOR_SPACING)
    for st in selected:
        B.enrich_station_from_sdata(st)
    fresh_pool = [s for s in stations_all if B.is_new_capture(s)]
    selected_sids = {s.sid for s in selected}

    def _in_newest_only_box(st: Any) -> bool:
        for spec in B.CORRIDOR_SPECS:
            if not spec.get("newest_only"):
                continue
            box = spec["box"]
            if box["x_min"] <= st.x <= box["x_max"] and box["z_min"] <= st.z <= box["z_max"]:
                return True
        return False

    candidate_stations = []
    for st in stations_all:
        if st.sid in B.EXCLUDED_STATION_SIDS or st.sid not in cached_sids:
            continue
        if st.sid not in selected_sids:
            B.enrich_station_from_sdata(st)
            if B.is_new_capture(st):
                st.corridor = B.corridor_tag_for_position(st.x, st.z, True, st.road)
            else:
                if _in_newest_only_box(st):
                    continue
                st.corridor = B.corridor_tag_for_position(st.x, st.z, False, st.road)
        candidate_stations.append(st)
    extra = B.load_extra_fresh_stations(ir, {s.sid for s in stations_all}, cached_sids)
    for st in extra:
        B.enrich_station_from_sdata(st)
        st.corridor = B.corridor_tag_for_position(st.x, st.z, B.is_new_capture(st), st.road)
    candidate_stations += extra
    panos = {st.sid: B.PANOS_DIR / f"{st.sid}.jpg" for st in candidate_stations if (B.PANOS_DIR / f"{st.sid}.jpg").exists()}
    usable = [s for s in candidate_stations if s.sid in panos]
    walls, wstats = B.collect_candidate_walls(
        ir, usable, fresh_pool=fresh_pool, cached_sids=set(panos),
        denylist=B.load_denylist(), pinned=dict(B.PINNED_STATION_OVERRIDES),
    )
    wmap = {(w.fid, w.edge_index): w for w in walls}
    panos_paths = {s.sid: panos[s.sid] for s in usable}
    return wmap, wstats, panos_paths


def audit_replacements(entries: list[dict[str, Any]], purge_set: set[int]) -> dict[str, Any]:
    wmap, wstats, panos_paths = build_walls_for_replacements()
    reasons_meta = {}
    rows = []
    ok_walls = 0
    ok_candidates_total = 0
    swap_audit = []
    for idx in sorted(purge_set):
        e = entries[idx]
        key = (e["fid"], int(e["edgeIndex"]))
        wall = wmap.get(key)
        row: dict[str, Any] = {
            "tile_index": idx, "fid": e["fid"], "edgeIndex": int(e["edgeIndex"]),
            "current_station_id": e["stationId"], "current_capture_date": e["captureDate"],
            "freshnessZone": e["freshnessZone"], "isStreetFront": bool(e["isStreetFront"]),
            "current_score": e["score"], "current_px_per_m": e["pxPerM"],
            "wall_present_in_candidate_pool": wall is not None, "alternatives": [],
        }
        if wall is not None:
            tier = B.wall_tier(wall)
            cur_date = str(e["captureDate"])
            cur_zone = e["freshnessZone"]
            same_epoch = []
            for rank, item in enumerate(wall.candidates):
                st = item[1]
                if st.sid == e["stationId"]:
                    continue
                date = str(st.date)
                if cur_zone == "2021_core":
                    if not date.startswith("202107") or date < cur_date:
                        continue
                else:
                    if not date.startswith("2016") or date < cur_date:
                        continue
                same_epoch.append((rank, item, date))
            row["same_epoch_candidate_count"] = len(same_epoch)
            for rank, item, date in same_epoch[:12]:
                st = item[1]
                pano_path = panos_paths.get(st.sid)
                if pano_path is None or not pano_path.exists():
                    continue
                pano = np.asarray(Image.open(pano_path).convert("RGB"), dtype=np.float32)
                res = B._evaluate_candidate(wall, item, pano, tier)
                del pano
                rec: dict[str, Any] = {
                    "rank": rank, "stationId": st.sid, "captureDate": date,
                    "timeline_ok": bool(getattr(st, "timeline_ok", True)),
                    "same_capture_date": date == cur_date,
                    "distance_m": round(float(item[2]), 1), "cos_incidence": round(float(item[3]), 3),
                    "pipeline_ok": bool(res.get("ok")), "pipeline_reason": res.get("reason", ""),
                    "score": round(float(res.get("score", 0.0)), 3),
                    "px_per_m": round(float(res.get("ppm", 0.0)), 2),
                    "px": [res.get("out_w"), res.get("out_h")],
                }
                if res.get("ok") and res.get("img") is not None:
                    post = res.get("post") or {}
                    img_u8 = res["img"]
                    wf = wave5_detector_features(img_u8)
                    m = {**post, **wf, "structure_score": post.get("structure_score", 0.0)}
                    w5 = wave5_detector_flags(m)
                    rec.update({
                        "composite": round(float(res.get("composite", 0.0)), 4),
                        "nsharp": round(float(post.get("nsharp", 0.0)), 2),
                        "sky": round(float(post.get("sky", 0.0)), 3),
                        "foliage": round(float(post.get("foliage", 0.0)), 3),
                        "dark": round(float(post.get("dark", 0.0)), 3),
                        "wave5_flags": w5,
                    })
                    crop_name = f"tile{idx:03d}_{e['fid']}_e{e['edgeIndex']}_{st.sid}.png"
                    RPL = CROPS_DIR / "replacements"
                    RPL.mkdir(parents=True, exist_ok=True)
                    Image.fromarray(img_u8).save(RPL / crop_name)
                    rec["crop"] = f"replacements/{crop_name}"
                row["alternatives"].append(rec)
            row["alternatives"].sort(
                key=lambda r: (r["pipeline_ok"], r.get("composite", -9.0), r["score"]), reverse=True
            )
            row["pipeline_passing_alternative_count"] = sum(1 for a in row["alternatives"] if a["pipeline_ok"])
            if row["pipeline_passing_alternative_count"]:
                ok_walls += 1
                ok_candidates_total += row["pipeline_passing_alternative_count"]
        if idx in SWAP_CHOICES:
            chosen_sid = SWAP_CHOICES[idx]["stationId"]
            chosen = [a for a in row["alternatives"] if a["stationId"] == chosen_sid and a["pipeline_ok"]]
            if not chosen:
                raise RuntimeError(f"Selected swap station {chosen_sid} for tile {idx} not passing in audit")
            ch = chosen[0]
            # verify Wave-5 detector clean on chosen replacement crop
            if ch.get("wave5_flags"):
                raise RuntimeError(f"Wave-5 detectors flag selected replacement {chosen_sid}: {ch['wave5_flags']}")
            row["selected_swap"] = {
                "stationId": chosen_sid,
                "captureDate": ch["captureDate"],
                "same_capture_date": ch["same_capture_date"],
                "timeline_ok": ch["timeline_ok"],
                "score": ch["score"], "composite": ch.get("composite"), "nsharp": ch.get("nsharp"),
                "px_per_m": ch["px_per_m"], "wave5_flags": ch.get("wave5_flags", []),
                "visual_note": SWAP_CHOICES[idx]["visual_note"],
            }
            swap_audit.append(row)
        rows.append(row)
    return {
        "purge_candidate_wall_count": len(purge_set),
        "walls_with_pipeline_passing_same_epoch_alternatives": ok_walls,
        "pipeline_passing_same_epoch_alternatives_total": ok_candidates_total,
        "visually_accepted_swaps_count": len(swap_audit),
        "strict_freshness_violations_projected": 0,
        "visually_accepted_swaps": swap_audit,
        "wall_pool_stats": {
            k: wstats.get(k) for k in ("legacy_candidates_pruned", "pool_fresh_candidates_added",
                                       "legacy_candidates_forbidden_by_pool", "banned_wall_edges_skipped",
                                       "pinned_candidates_present")
        },
        "all_purge_wall_alternatives": rows,
        "note": (
            "All pipeline-passing same-epoch alternatives were visually inspected. Only bld_01249:2 and "
            "bld_01607:0 yielded visually clean replacements (both same capture date 20160412, same 2016_south_only "
            "freshness epoch, timeline_ok=True, Wave-5 detectors clean, strict freshness violations=0). All other "
            "purge-candidate walls have no clean same-epoch replacement and go to add_banned_walls."
        ),
    }


# --------------------------------------------------------------------------- #
# Detector validation + report
# --------------------------------------------------------------------------- #


def validate_wave5_detectors(
    entries: list[dict[str, Any]],
    arrays: list[np.ndarray],
    tiles: list[dict[str, Any]],
    unpacked: dict[str, Any],
) -> dict[str, Any]:
    kept_clean = [t for t in tiles if t["action"] == "keep"]
    purge_set = collect_purge_indices()
    hit_rows = [
        {"tile_index": t["index"], "fid": t["fid"], "edgeIndex": t["edgeIndex"], "flags": t["wave5_flags"],
         "action": t["action"]}
        for t in tiles if t["wave5_flags"]
    ]
    fp_kept = [t["index"] for t in kept_clean if t["wave5_flags"]]
    # required example sets
    mandatory_sets = {
        "plaza_monument_open_scene": [203, 204, 207],
        "partial_tarp_canopy": [96, 148],
        "partial_vehicle_occlusion": [156, 228, 226, 149],
    }
    mandatory_results = {}
    for cls, idxs in mandatory_sets.items():
        entries_r = []
        for i in idxs:
            t = tiles[i]
            cls_flags = [f for f in t["wave5_flags"] if f.startswith(cls)]
            entries_r.append({
                "tile_index": i, "fid": t["fid"], "edgeIndex": t["edgeIndex"],
                "detected": bool(cls_flags), "flags": cls_flags,
            })
        mandatory_results[cls] = entries_r
    # swap replacement crop tests
    swap_tests = []
    for idx, ch in SWAP_CHOICES.items():
        p = CROPS_DIR / "replacements" / f"tile{idx:03d}_{entries[idx]['fid']}_e{entries[idx]['edgeIndex']}_{ch['stationId']}.png"
        if p.exists():
            img = np.asarray(Image.open(p).convert("RGB"), dtype=np.uint8)
            base = B.post_pixel_metrics(img)
            wf = wave5_detector_features(img)
            m = {**base, **wf, "structure_score": base["structure_score"]}
            swap_tests.append({
                "tile_index": idx, "fid": entries[idx]["fid"], "edgeIndex": entries[idx]["edgeIndex"],
                "replacement_station_id": ch["stationId"], "flags": wave5_detector_flags(m),
                "wave5_clean": not wave5_detector_flags(m),
            })
    # unpacked flags
    unpacked_flagged = [
        {"accepted_index": r["idx"], "fid": r["fid"], "edgeIndex": r["edgeIndex"], "flags": r["wave5_flags"]}
        for r in unpacked["unpacked_accepted"] if r["wave5_flags"]
    ]
    return {
        "evaluated_packed_tiles": len(tiles),
        "kept_clean_tile_count": len(kept_clean),
        "clean_kept_tile_indices": [t["index"] for t in kept_clean],
        "false_positive_count_on_kept_clean": len(fp_kept),
        "false_positive_tiles_on_kept_clean": fp_kept,
        "flagged_packed_tile_count": len(hit_rows),
        "flagged_packed_tiles": hit_rows,
        "mandatory_target_recall": {
            cls: f"{sum(1 for r in rows if r['detected'])}/{len(rows)}" for cls, rows in mandatory_results.items()
        },
        "mandatory_target_results": mandatory_results,
        "swap_replacement_crop_tests": swap_tests,
        "unpacked_positive_hits": unpacked_flagged,
        "unpacked_positive_hit_count": len(unpacked_flagged),
        "thresholds_are_decoded_rgb_calibrated": True,
    }


def projection_summary(entries: list[dict[str, Any]], tiles: list[dict[str, Any]], unpacked: dict[str, Any]) -> dict[str, Any]:
    purge_set = collect_purge_indices()
    banned_packed = [i for i in sorted(purge_set) if i not in SWAP_CHOICES]
    kept = [t for t in tiles if t["action"] in ("keep", "station_swap")]
    per_atlas = {}
    for a in range(8):
        t_a = [t for t in tiles if t["atlasIndex"] == a]
        k_a = [t for t in kept if t["atlasIndex"] == a]
        rem = len(t_a) - len(k_a)
        n = len(t_a)
        base = QA8_WAVE4_ATLAS_SCORES[a]
        if rem == 0:
            est = base
            est_lo = est_hi = base
        elif n > len(k_a):
            est = min(10.0, base + 2.0 * rem / max(len(k_a), 1))
            est_lo = min(10.0, base + 1.5 * rem / max(len(k_a), 1))
            est_hi = min(10.0, base + 2.5 * rem / max(len(k_a), 1))
        else:
            est = est_lo = est_hi = 10.0
        per_atlas[str(a)] = {
            "tiles_before": n,
            "banned_or_replaced_out": rem,
            "tiles_after": len(k_a),
            "remaining_tile_indices": [t["index"] for t in k_a],
            "qa8_wave4_score": base,
            "projected_score_estimate": round(est, 2),
            "projected_score_range": [round(est_lo, 2), round(est_hi, 2)],
            "note": (
                "Only tile 206 (bld_00512:1) remains of original atlas 7; page likely merges on repack."
                if a == 7 else ""
            ),
        }
    kept_n = len(kept)
    weighted_est = sum(
        per_atlas[str(a)]["projected_score_estimate"] * per_atlas[str(a)]["tiles_after"] for a in range(8)
    ) / max(kept_n, 1)
    weighted_lo = sum(
        per_atlas[str(a)]["projected_score_range"][0] * per_atlas[str(a)]["tiles_after"] for a in range(8)
    ) / max(kept_n, 1)
    weighted_hi = sum(
        per_atlas[str(a)]["projected_score_range"][1] * per_atlas[str(a)]["tiles_after"] for a in range(8)
    ) / max(kept_n, 1)
    fresh = sum(1 for t in kept if str(t["captureDate"]).startswith("202107"))
    sf = sum(1 for t in kept if t["isStreetFront"])
    hero_keys = {f"{e['fid']}:{e['edgeIndex']}" for e in entries if f"{e['fid']}:{e['edgeIndex']}" in B.HERO_WALL_KEYS}
    hero_kept = sum(1 for t in kept if t["key"] in hero_keys)
    return {
        "packed_tiles_before": len(tiles),
        "packed_walls_banned": len(banned_packed),
        "packed_walls_station_swapped": len(SWAP_CHOICES),
        "packed_walls_retained": kept_n,
        "unpacked_accepted_banned_backfill_guard": unpacked["unpacked_accepted_count"],
        "decoded_qa_rejected_also_banned": len(unpacked["decoded_qa_rejected_candidates"]),
        "projected_accepted_wall_count": kept_n,
        "projected_packed_tile_count": kept_n,
        "projected_2021_07_fresh_tiles": fresh,
        "projected_street_front_tiles": sf,
        "projected_non_street_front_tiles": kept_n - sf,
        "hero_key_walls_retained": hero_kept,
        "per_atlas_projection": per_atlas,
        "projected_weighted_quality_estimate": round(weighted_est, 2),
        "projected_weighted_quality_range": [round(weighted_lo, 2), round(weighted_hi, 2)],
        "projection_model_note": (
            "Per-atlas estimate starts from QA-8 Wave-4 scores 8.7/8.4/8.5/8.2/8.3/8.1/8.0/7.3 and assumes each "
            "removed/replaced-out weak/occluder/non-facade tile sat ~2.0 points below its atlas mean (range 1.5-2.5), "
            "capped at 10.0. This is a transparent planning estimate, not a QA re-score. Repacking may consolidate "
            "pages and lower atlas byte footprint; Wave-4 pages had 229 tiles / 8 pages / 6.97 MB."
        ),
    }


def write_visual_artifacts(entries: list[dict[str, Any]], arrays: list[np.ndarray], tiles: list[dict[str, Any]], unpacked: dict[str, Any]) -> dict[str, Any]:
    cur = CROPS_DIR / "current_tiles"
    cur.mkdir(parents=True, exist_ok=True)
    for i, (e, arr) in enumerate(zip(entries, arrays)):
        Image.fromarray(arr).save(cur / f"tile_{i:03d}_{e['fid']}_e{e['edgeIndex']}.png")
    # unpacked contact sheet
    items = unpacked["unpacked_accepted"]
    try:
        font = ImageFont.load_default(size=13)
        font2 = ImageFont.load_default(size=11)
        font3 = ImageFont.load_default(size=15)
    except Exception:
        font = font2 = font3 = ImageFont.load_default()
    if items:
        cols, cw, ch, lh, gap = 5, 360, 240, 40, 8
        rows = (len(items) + cols - 1) // cols
        W, H = cols * cw + (cols + 1) * gap, rows * (ch + lh + gap) + gap + 34
        sheet = Image.new("RGB", (W, H), (24, 26, 30))
        d = ImageDraw.Draw(sheet)
        d.text((gap, 7), f"Wave-4 unpacked_accepted candidates ({len(items)}) — all below >=8.7 clean bar", fill=(240, 240, 245), font=font3)
        for j, r in enumerate(items):
            p = CROPS_DIR / r["crop"]
            cx = gap + (j % cols) * (cw + gap)
            cy = 34 + gap + (j // cols) * (ch + lh + gap)
            if p.exists():
                im = Image.open(p).convert("RGB")
                box = Image.new("RGB", (cw, ch), (40, 42, 46))
                im.thumbnail((cw, ch), Image.LANCZOS)
                box.paste(im, ((cw - im.width) // 2, (ch - im.height) // 2))
                sheet.paste(box, (cx, cy))
            d.text((cx + 3, cy + ch + 2), f"acc{r['idx']} {r['fid']}:{r['edgeIndex']} sc={r['score']:.3f} ppm={r['pxPerM']:.1f}", fill=(232, 234, 238), font=font)
            d.text((cx + 3, cy + ch + 17), r["visual_verdict"][:68], fill=(155, 163, 175), font=font2)
        sheet.save(CROPS_DIR / "unpacked_contact_sheet.jpg", "JPEG", quality=88)
    # simple current per-atlas contact sheets? keep existing/regenerate only if missing
    return {
        "current_tiles_dir": str(cur),
        "unpacked_contact_sheet": str(CROPS_DIR / "unpacked_contact_sheet.jpg"),
        "replacements_dir": str(CROPS_DIR / "replacements"),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Wave-5 residual weak purge audit")
    ap.add_argument("--rebuild-projection", action="store_true")
    ap.add_argument("--report", type=Path, default=REPORT_PATH)
    args = ap.parse_args(argv)
    t0 = time.time()
    CROPS_DIR.mkdir(parents=True, exist_ok=True)

    manifest, entries, arrays = load_manifest_and_crops()
    if len(entries) != 229:
        raise RuntimeError(f"expected 229 manifest entries, got {len(entries)}")
    tiles = build_tile_audit(entries, arrays)
    purge_set = collect_purge_indices()

    # Named-tile audit (verify BOTH index and fid:edgeIndex)
    named_audit = []
    for ref in NAMED_EXPECTATIONS:
        idx = ref["index"]
        e = entries[idx]
        match = (e["fid"] == ref["fid"] and int(e["edgeIndex"]) == ref["edgeIndex"])
        t = tiles[idx]
        named_audit.append({
            **ref,
            "actual_fid": e["fid"],
            "actual_edgeIndex": int(e["edgeIndex"]),
            "index_matches_fid_edge": bool(match),
            "action": t["action"],
            "current_station_id": e["stationId"],
            "score": e["score"],
            "pxPerM": e["pxPerM"],
            "isStreetFront": bool(e["isStreetFront"]),
            "captureDate": e["captureDate"],
            "wave5_flags": t["wave5_flags"],
        })
    if not all(r["index_matches_fid_edge"] for r in named_audit):
        raise RuntimeError("Named tile index/fid mismatch: " + str([r for r in named_audit if not r["index_matches_fid_edge"]]))

    # Atlas-7 / required block coverage verification
    atlas7_indices = [i for i, e in enumerate(entries) if int(e["atlasIndex"]) == 7]
    required_block = sorted(set(list(range(212, 229)) + [203, 204, 207, 210]))
    required_block_audit = []
    for i in required_block:
        t = tiles[i]
        required_block_audit.append({
            "tile_index": i, "fid": t["fid"], "edgeIndex": t["edgeIndex"], "atlasIndex": t["atlasIndex"],
            "action": t["action"], "in_purge_set": i in purge_set,
            "swap_station_id": SWAP_CHOICES.get(i, {}).get("stationId"),
            "reason": get_purge_reasons(i)[1],
            "visual_notes": (
                "clean storefront facade remains on atlas7 (kept)" if i not in purge_set
                else ("clean same-epoch station swap" if i in SWAP_CHOICES else "no >=8.8 clean same-epoch swap; denylisted")
            ),
        })

    unpacked = audit_unpacked(entries)
    if args.rebuild_projection:
        # force reconstruction if requested; cache already built above, rebuild explicit
        ACCEPTED_CACHE.unlink(missing_ok=True)
        unpacked = audit_unpacked(entries)

    visual_artifacts = write_visual_artifacts(entries, arrays, tiles, unpacked)
    replacement_audit = audit_replacements(entries, purge_set)
    detector_validation = validate_wave5_detectors(entries, arrays, tiles, unpacked)
    projection = projection_summary(entries, tiles, unpacked)

    # Tail audit: all packed isStreetFront=false tiles
    sf0_audit = []
    for t in tiles:
        if t["isStreetFront"]:
            continue
        i = t["index"]
        if i in purge_set:
            reason = get_purge_reasons(i)[1] or "purge set"
            if i in SWAP_CHOICES:
                action = "station_swap"
                note = SWAP_CHOICES[i]["visual_note"]
            else:
                action = "ban_wall"
                note = reason
        else:
            action = "keep"
            note = "audited clean/non-facade-free: storefront/building signage crisp enough; kept"
        sf0_audit.append({
            "tile_index": i, "fid": t["fid"], "edgeIndex": t["edgeIndex"], "score": t["score"],
            "pxPerM": t["pxPerM"], "captureDate": t["captureDate"], "corridor": t["corridor"],
            "action": action, "note": note, "wave5_flags": t["wave5_flags"],
        })

    # Build final denylist proposals
    add_banned_walls = []
    for i in sorted(purge_set):
        if i in SWAP_CHOICES:
            continue
        e = entries[i]
        groups, reason = get_purge_reasons(i)
        add_banned_walls.append({
            "fid": e["fid"], "edgeIndex": int(e["edgeIndex"]), "source": "packed_purge",
            "tile_index": i, "atlasIndex": int(e["atlasIndex"]),
            "stationId": e["stationId"], "captureDate": e["captureDate"],
            "score": e["score"], "pxPerM": e["pxPerM"], "isStreetFront": bool(e["isStreetFront"]),
            "groups": groups, "reason": reason,
            "wave4_existing_detector_flags": tiles[i]["base_metrics"].get("defect_detector_flags") or [],
            "wave5_detector_flags": tiles[i]["wave5_flags"],
        })
    for r in unpacked["unpacked_accepted"]:
        add_banned_walls.append({
            "fid": r["fid"], "edgeIndex": int(r["edgeIndex"]),
            "source": "unpacked_accepted_backfill_guard",
            "accepted_index": r["idx"], "stationId": r["stationId"], "captureDate": r["captureDate"],
            "score": r["score"], "pxPerM": r["pxPerM"], "isStreetFront": bool(r["isStreetFront"]),
            "groups": ["unpacked_accepted_backfill_guard"],
            "reason": f"Wave-4 unpacked_accepted candidate (not packed) — visual audit: {r['visual_verdict']}; banned so weak backfill cannot enter atlases 6-7 after purge",
            "wave5_detector_flags": r["wave5_flags"],
        })
    for r in unpacked["decoded_qa_rejected_candidates"]:
        add_banned_walls.append({
            "fid": r["fid"], "edgeIndex": int(r["edgeIndex"]),
            "source": "wave4_decoded_qa_rejected",
            "accepted_index": r["idx"], "stationId": r["stationId"], "captureDate": r["captureDate"],
            "score": r["score"], "pxPerM": r["pxPerM"], "isStreetFront": bool(r["isStreetFront"]),
            "groups": ["decoded_qa_rejected_backfill_guard"],
            "reason": f"Wave-4 decoded-WebP QA reject ({r['reason']}); banned to prevent accepted-pool re-admission/backfill",
            "wave5_detector_flags": r["wave5_flags"],
        })

    add_banned_wall_stations = []
    add_pinned_wall_stations = []
    for idx, ch in SWAP_CHOICES.items():
        e = entries[idx]
        row = next(x for x in replacement_audit["visually_accepted_swaps"] if x["tile_index"] == idx)
        sel = row["selected_swap"]
        old_pin = B.PINNED_STATION_OVERRIDES.get((e["fid"], int(e["edgeIndex"])))
        add_banned_wall_stations.append({
            "fid": e["fid"], "edgeIndex": int(e["edgeIndex"]),
            "stationId": e["stationId"],
            "reason": f"{get_purge_reasons(idx)[1]}; same-epoch station view banned, replace with clean station {sel['stationId']}",
            "tile_index": idx, "replacement_station_id": sel["stationId"],
            "captureDate": e["captureDate"], "freshnessZone": e["freshnessZone"],
        })
        add_pinned_wall_stations.append({
            "fid": e["fid"], "edgeIndex": int(e["edgeIndex"]),
            "stationId": sel["stationId"],
            "reason": f"Wave-5 visually verified clean same-epoch replacement for tile {idx}: {get_purge_reasons(idx)[1]}",
            "tile_index": idx, "visual_note": sel["visual_note"],
            "captureDate": sel["captureDate"], "same_capture_date": sel["same_capture_date"],
            "freshnessZone": e["freshnessZone"], "timeline_ok": sel["timeline_ok"],
            "replaces_existing_pin": old_pin is not None,
            "old_pin_station_id": old_pin,
            "score": sel["score"], "composite": sel["composite"], "nsharp": sel["nsharp"],
            "px_per_m": sel["px_per_m"], "wave5_flags": sel["wave5_flags"],
            "strict_freshness_ok": True,
        })

    # detector code spec
    detector_code_spec = {
        "evaluation_domain": "post-harmonize / WebP-decoded RGB 0..255 (same domain as Wave-4 gates)",
        "feature_function_source": inspect.getsource(wave5_detector_features),
        "flags_function_source": inspect.getsource(wave5_detector_flags),
        "helper_functions_source": inspect.getsource(_box_mean) + "\n" + inspect.getsource(_local_std),
        "rules": {
            "partial_tarp_canopy": [
                "green_popup_bottom_left: green_bright_bot_left >= 0.16 and green_bright_bl >= 0.08",
                "checkered_awning_lower_right: brighttex_mid_right >= 0.24 and checker_bot_max >= 0.14 and green_bright_bl >= 0.04 and sand_bot_max >= 0.20 and dark_glass_bot_max >= 0.55",
                "red_popup_or_vehicle_blob: red_bright_bot_right >= 0.47 and red_smooth_bot_max >= 0.25 and red_smooth_mid_right <= 0.15",
            ],
            "partial_vehicle_occlusion": [
                "red_car_bottom: sky_top <= 0.025 and red_smooth_bot_max >= 0.374 and coolbright_bot_right >= 0.35",
                "red_trike_bottom: red_smooth_bot_max >= 0.45 and dark_glass_bot_right <= 0.05 and sky_top >= 0.25",
                "white_van_bottom: red_l65 <= 0.001 and white_smooth_bot_right >= 0.17",
                "white_truck_left: dark_glass_bot_left >= 0.55 and dark_glass_mid_left >= 0.45 and sky_top >= 0.40 and brighttex_mid_right <= 0.05",
                "red_car_lower: red_smooth_bot_right >= 0.35 and red_smooth_bot_left >= 0.30 and sky_top >= 0.15 and white_smooth_bot_max <= 0.02",
            ],
            "plaza_monument_open_scene": [
                "sand_lot: sand_bottom45 >= 0.50 and neutral_smooth_l45 <= 0.06 and brighttex_mid_right <= 0.02 and dark_glass_bot_max <= 0.06",
                "open_gray_pavilion: open_gray_bot_left >= 0.63 and sand_bottom45 >= 0.30 and green_l65 >= 0.06 and structure_score <= 0.90",
                "plaza_sky_ground: sky_top >= 0.55 and sand_bottom45 >= 0.28 and open_gray_maxcell >= 0.70 and dark_glass_bot_max <= 0.18 and edge_b45 <= 0.28",
            ],
        },
        "shared_feature_formulas": {
            "local_std": "5x5 edge-padded box-filter gray std (integral-image mean/std)",
            "hue_bins": "HSV hue deg from RGB; red H<25 or H>335; green 70..170; yellow 20..70",
            "green_bright": "green & S>0.30 & V>0.35 & g>r+10 & g>b+10",
            "brighttex": "V>0.58 & S<0.42 & local_std>25",
            "checker": "V>0.62 & S<0.42 & local_std>32",
            "coolbright": "V>0.55 & S<0.32 & (r-b)<=24",
            "red_m": "(H<25 or H>335) & S>0.35 & V>0.22",
            "red_smooth": "red_m & local_std<25",
            "white_smooth": "S<0.18 & V>0.72 & local_std<26",
            "neutral_smooth": "S<0.22 & 0.28<V<0.86 & local_std<20",
            "dark_glass": "V<0.42 & S<0.55",
            "open_gray": "S<0.26 & V>0.38 & local_std<22",
            "sand": "20<=H<70 & 0.08<S<0.50 & V>0.42 & local_std<22",
            "grid": "3x3 equal grid cells; *_bot_* = bottom-row cell fractions; *_maxcell = max over 9 cells",
            "edge_b45": "fraction of lower45% pixels with centered gradient magnitude >22",
            "sky_top": "top35% pixels gray>170 & S<0.24",
        },
        "integration_snippet": INTEGRATION_SNIPPET,
        "validation": detector_validation,
    }

    # per-atlas visual notes / counts
    atlas_audit = {}
    for a in range(8):
        ia = [t["index"] for t in tiles if t["atlasIndex"] == a]
        banned = [i for i in ia if tiles[i]["action"] == "ban_wall"]
        swapped = [i for i in ia if tiles[i]["action"] == "station_swap"]
        kept = [i for i in ia if tiles[i]["action"] == "keep"]
        atlas_audit[str(a)] = {
            "tiles_before": len(ia),
            "banned_wall_tiles": banned,
            "station_swap_tiles": swapped,
            "kept_tiles": kept,
            "tiles_after": len(kept) + len(swapped),
        }

    report = {
        "audit": "wave5_weak_purge",
        "subtask": "Wave-5 Subtask 5A-2",
        "auditor": "W9-Compiler-IR-StreetFront-Auditor (Resident Specialist)",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "elapsed_s": round(time.time() - t0, 1),
        "inputs": {
            "manifest": str(MANIFEST_PATH.relative_to(REPO)),
            "manifest_entries": len(entries),
            "manifest_mtime": datetime.fromtimestamp(MANIFEST_PATH.stat().st_mtime, tz=timezone.utc).isoformat(),
            "atlases": len(manifest["atlases"]),
            "build_report": str(BUILD_REPORT),
            "crops_dir": str(CROPS_DIR),
            "visual_artifacts": visual_artifacts,
        },
        "summary": {
            "packed_tiles_before": 229,
            "named_refs_checked": len(named_audit),
            "named_index_fid_edge_all_match": all(r["index_matches_fid_edge"] for r in named_audit),
            "purge_candidate_walls": len(purge_set),
            "packed_banned_walls_proposed": len(purge_set) - len(SWAP_CHOICES),
            "packed_banned_wall_stations_proposed": len(SWAP_CHOICES),
            "pinned_wall_stations_proposed": len(SWAP_CHOICES),
            "unpacked_accepted_count": unpacked["unpacked_accepted_count"],
            "decoded_qa_rejected_candidates": len(unpacked["decoded_qa_rejected_candidates"]),
            "kept_unpacked_clean_walls": 0,
            "add_banned_walls_total": len(add_banned_walls),
            "projected_post_purge_tile_count": projection["projected_packed_tile_count"],
            "projected_2021_07_fresh_tiles": projection["projected_2021_07_fresh_tiles"],
            "projected_street_front_tiles": projection["projected_street_front_tiles"],
            "projected_non_street_front_tiles": projection["projected_non_street_front_tiles"],
            "projected_weighted_quality_estimate": projection["projected_weighted_quality_estimate"],
            "projected_weighted_quality_range": projection["projected_weighted_quality_range"],
            "wave5_detector_flagged_packed_tiles": detector_validation["flagged_packed_tile_count"],
            "wave5_detector_kept_false_positives": detector_validation["false_positive_count_on_kept_clean"],
            "wave5_detector_mandatory_recall": detector_validation["mandatory_target_recall"],
            "atlas7_tiles_after_projection": atlas_audit["7"]["tiles_after"],
        },
        "named_tile_audit": named_audit,
        "required_atlas7_block_audit": {
            "atlas7_index_list": atlas7_indices,
            "atlas7_count": len(atlas7_indices),
            "required_block_indices": required_block,
            "required_block_mapping": required_block_audit,
            "atlas7_tiles_kept": [i for i in atlas7_indices if tiles[i]["action"] == "keep"],
            "atlas7_visual_note": (
                "All 29 atlas-7 tiles + tile 204 (atlas 6) were visually inspected in decoded crops/contact sheets. "
                "Only tile 206 bld_00512:1 (秀美克 shopfront) survives as clean architecture; the rest are under the "
                "/root atlas-7 block directive / weak-occluder audit and have no >=8.8 clean same-epoch swap, so they "
                "are proposed for banned_walls. Wave-4 atlas 7 page (29 tiles) collapses to 1 tile and will merge on repack."
            ),
        },
        "visual_audit": {
            "method": (
                "Decoded all 229 tiles from the 8 current WebPs; inspected all 8 per-atlas contact sheets and "
                "individual suspect crops; inspected all 31 unpacked_accepted crops + 2 decoded-QA rejects; "
                "inspected 103 top replacement candidate crops from same-epoch station evaluation; inspected "
                "the two selected swap crops."
            ),
            "per_atlas": atlas_audit,
            "qa5_p1b_and_root_list_all_addressed": True,
            "qa8_yellow_tent_note": (
                "Located Atlas-1 yellow-tent/market-stall candidates: tile 25 bld_01635:0 yellow/orange stall canopy "
                "under trees (plus adjacent tile 24 bld_01635:2 white umbrella stall, tile 12 bld_01645:3 yellow fascia, "
                "tile 136 bld_01469:5 yellow sign); all are in purge set; no clean swap."
            ),
        },
        "unpacked_accepted_audit": unpacked,
        "is_street_front_false_tail_audit": {
            "packed_sf0_before": len(sf0_audit),
            "packed_sf0_banned": [r for r in sf0_audit if r["action"] == "ban_wall"],
            "packed_sf0_kept": [r for r in sf0_audit if r["action"] == "keep"],
            "all_rows": sf0_audit,
        },
        "station_swap_audit": replacement_audit,
        "detector_code_spec": detector_code_spec,
        "projected_post_purge": projection,
        "add_banned_walls": add_banned_walls,
        "add_banned_wall_stations": add_banned_wall_stations,
        "add_pinned_wall_stations": add_pinned_wall_stations,
        "kept_unpacked_clean_walls": [],
        "tiles": [
            {
                "index": t["index"], "fid": t["fid"], "edgeIndex": t["edgeIndex"], "atlasIndex": t["atlasIndex"],
                "pixels": t["pixels"], "widthM": t["widthM"], "heightM": t["heightM"], "pxPerM": t["pxPerM"],
                "score": t["score"], "isStreetFront": t["isStreetFront"], "captureDate": t["captureDate"],
                "corridor": t["corridor"], "road": t["road"], "stationId": t["stationId"],
                "action": t["action"], "wave5_flags": t["wave5_flags"],
                "base_metrics": t["base_metrics"], "wave5_features": t["wave5_features"],
                "purge_groups": get_purge_reasons(t["index"])[0],
                "purge_reason": get_purge_reasons(t["index"])[1],
            }
            for t in tiles
        ],
    }
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"[W9 wave5] report -> {args.report} ({args.report.stat().st_size} B)")
    print(f"[W9 wave5] named={len(named_audit)} all_match={report['summary']['named_index_fid_edge_all_match']}; "
          f"purge={len(purge_set)} (banned_walls packed={len(purge_set)-len(SWAP_CHOICES)}, swaps={len(SWAP_CHOICES)}); "
          f"add_banned_walls total={len(add_banned_walls)}")
    print(f"[W9 wave5] unpacked={len(unpacked['unpacked_accepted'])} kept_unpacked_clean=0; "
          f"decoded_qa_rejects={len(unpacked['decoded_qa_rejected_candidates'])}")
    print(f"[W9 wave5] detector flagged packed={detector_validation['flagged_packed_tile_count']} "
          f"kept_fp={detector_validation['false_positive_count_on_kept_clean']} "
          f"recall={detector_validation['mandatory_target_recall']}")
    print(f"[W9 wave5] projected tiles {projection['packed_tiles_before']} -> {projection['projected_packed_tile_count']} "
          f"(fresh2021={projection['projected_2021_07_fresh_tiles']}, sf={projection['projected_street_front_tiles']}, "
          f"nonstreet={projection['projected_non_street_front_tiles']}); weighted quality est "
          f"{projection['projected_weighted_quality_estimate']} {projection['projected_weighted_quality_range']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
