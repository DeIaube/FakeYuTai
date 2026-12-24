#!/usr/bin/env python3
"""Wave-4 full 302-tile visual audit + decoded-pixel defect detector calibration.

Worker W9 (Streetview & Geo-Calibration Division, Wave-4 Batch 1).

What this script does (read-only; writes only the Wave-4 lock paths)
-------------------------------------------------------------------
1.  Decodes all **302** Wave-3 atlas tiles from ``public/assets/facades/
    facade-atlas-0..7.webp`` via the pixel rects in ``facade-manifest.json``,
    exports every crop + labelled per-atlas grid contact sheets into
    ``/tmp/yutai-sv-cache/wave4_tile_crops/`` and computes QA-8's decoded
    pixel metrics (sky, foliage, dark, nsharp Laplacian std, black-border,
    vehicle/asphalt heuristic, vertical/horizontal gradient ratio, aspect).
2.  Maps every QA-8/QA-5 flagged tile + extra visual-audit suspects to its
    exact manifest tuple and records the visual-audit findings.
3.  Calibrates **decoded-pixel tarp/canopy, rubble/debris, and blank-wall /
    box-truck detectors** on the post-harmonize / WebP-decoded RGB pixels:
      * 100% recall on the five mandatory targets:
        tile 199 ``bld_01591 e2``, tile 149 ``bld_01617 e5``,
        tile 170 ``bld_01587 e0``, tile 101 ``bld_01625 e1``,
        tile 238 ``bld_01784 e2``;
      * 0% false positives on the verified crisp storefront reference set
        (bld_01591 e3, bld_01610 e0, bld_01397 e5, bld_01605 e0,
        bld_01607 e0, HUAWEI bld_01586 e4/e5, clean 2021-07 storefronts, ...).
4.  Evaluates the QA-8 P2-1/P2-5/P2-7 resolution gates
    (``min_px_per_m >= 16.0`` overall; ``>= 20.0`` for non-street-front):
    exact tile / 2021-07 / street-front counts and per-atlas score impact.
5.  Reconstructs the cached candidate station pool (read-only, offline from
    ``/tmp/yutai-sv-freshness`` + ``/tmp/yutai-sv-cache/panos``) and, for every
    flagged wall, evaluates same-max-TimeLine-epoch alternative stations to
    propose either a ``banned_wall_stations`` + clean station replacement or
    a ``banned_wall`` (procedural fallback).
6.  Writes the full report to ``/tmp/yutai-sv-cache/wave4_tile_audit.json``.

Usage
-----
    .venv/bin/python tools/streetview-pipeline/audit_wave4_all_tiles.py
    .venv/bin/python tools/streetview-pipeline/audit_wave4_all_tiles.py --skip-station-audit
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
REPO_ROOT = HERE.parents[1]
for _p in (str(HERE), str(REPO_ROOT / "tools" / "map-compiler")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import build_facade_atlases as B  # noqa: E402

MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
REPORT_PATH = Path("/tmp/yutai-sv-cache/wave4_tile_audit.json")
CROPS_DIR = Path("/tmp/yutai-sv-cache/wave4_tile_crops")

# --------------------------------------------------------------------------- #
# QA-8 / QA-5 flagged cohorts (manifest entry indices, 0-based)
# --------------------------------------------------------------------------- #

QA_DEFECT_TILES: dict[int, str] = {
    # QA-8 P1-1 tarp/tent escapees + QA-5 P1-B / P2-o named walls
    199: "QA-8 P1-1 tarp/tent escapee (bld_01591 e2, beige tent + red/white/blue striped tarp)",
    149: "QA-8 P1-1 striped tarp + white tarp roof lower ~45% (bld_01617 e5)",
    170: "QA-5 P1-B striped market tarp + grey umbrella (bld_01587 e0)",
    101: "QA-5 P2-o / QA-8 P1-2 white box-truck / blank 37 m wall (bld_01625 e1)",
    # QA-8 P1-2 weak / rubble / blank / blurry / occluded cohort
    238: "QA-8 P1-2 rubble/demolition debris + tree (bld_01784 e2)",
    257: "QA-8 P1-2 blank concrete wall + graffiti (bld_01091 e3)",
    280: "QA-8 P1-2 blank concrete wall + roofline (bld_01036 e3)",
    237: "QA-8 P1-2 shed wall + canopy (bld_01009 e1)",
    110: "QA-8 P1-2 pillar/wall close-up, score 0.67 (bld_01009 e4)",
    109: "QA-8 P1-2 concrete wall + old roof (bld_01009 e9)",
    95: "QA-8 P1-2 bare tree + poles + teal van, no storefront (bld_01595 e1)",
    291: "QA-8 P1-2 blurry car/tree facade (bld_00310 e2)",
    293: "QA-8 P1-2 blurry vertical-sign close-up (bld_01191 e0)",
    223: "QA-8 P1-2 blurred signs + bare tree (bld_01567 e3)",
    224: "QA-8 P1-2 motion-blurred traffic (bld_01567 e1)",
    256: "QA-8 P1-2 tree trunk centre + van, score 0.67 (bld_00512 e0)",
    136: "QA-8 P1-2 soft, nsharp 19.9 (bld_00788 e7)",
    80: "QA-8 P1-2 soft, nsharp 19.8 (bld_01666 e6)",
    184: "QA-8 P1-2 soft (bld_00203 e2)",
    208: "QA-8 P1-2 soft (bld_01141 e0)",
    142: "QA-8 P1-2 parasol + soft street (bld_00286 e6)",
    183: "QA-8 P1-2 32% foliage / soft (bld_00511 e1)",
    266: "QA-8 P1-2 yellow kiosk + soft trees (bld_00628 e1)",
    115: "QA-8 P1-2 mall gate/truss (bld_00515 e5)",
    # QA-8 atlas-1 notes
    21: "QA-8 atlas-1 row-2-left yellow market tent (bld_01687 e1)",
    121: "QA-8 atlas-1 bottom-right low-info brick wall (bld_01096 e1)",
}

# Additional visual-audit suspects discovered during the full 302-tile sweep.
EXTRA_VISUAL_DEFECT_TILES: dict[int, str] = {
    50: "extra visual: blank concrete wall with wires (bld_01093 e2)",
    108: "extra visual: street market stalls + green umbrellas/tarps (bld_01009 e8)",
    111: "extra visual: wooden market shack with blue tarp roof (bld_01009 e3)",
    112: "extra visual: dense hedge/foliage blocks facade (bld_01671 e0)",
    130: "extra visual: colorful market umbrellas/awnings scene (bld_01626 e0)",
    135: "extra visual: graffiti wall + small green sign (bld_01049 e1)",
    138: "extra visual: sky/trees + low-info building side (bld_00204 e3)",
    144: "extra visual: blurry storefront (bld_01901 e3)",
    147: "extra visual: blank concrete wall + red car (bld_01617 e7)",
    156: "extra visual: blank concrete wall + white vehicle (bld_01684 e1)",
    179: "extra visual: red/white striped tarp + tree + debris (bld_01500 e2)",
    190: "extra visual: old roof + firewood/rubble pile (bld_00974 e2)",
    191: "extra visual: white car centred / soft shop (bld_01861 e0)",
    201: "extra visual: red door/wall close-up, low facade info (bld_01045 e1)",
    204: "extra visual: blurry street cars/trees (bld_01856 e1)",
    214: "extra visual: tree trunk occludes shop (bld_01673 e3)",
    226: "extra visual: old roof/wall only, low info (bld_01028 e4)",
    230: "extra visual: blank blue warehouse wall + white vans (bld_00495 e2)",
    232: "extra visual: outdoor street/market scene (bld_00566 e2)",
    233: "extra visual: rubble/dirt pile, no facade (bld_01680 e1)",
    235: "extra visual: hoarding billboard + trees (bld_00534 e3)",
    248: "extra visual: billboard/hoarding 'Chinese Dream' towers (bld_00194 e0)",
    249: "extra visual: park path/kiosk/trees, soft (bld_00947 e0)",
    261: "extra visual: archway banner + tree + car, weak (bld_00653 e0)",
    272: "extra visual: white canopy tent over market stall (bld_01546 e0)",
    290: "extra visual: rubble/dirt pile in front of old houses (bld_01807 e0)",
}

# QA-5 shot-visible occlusion walls (crisp, but baked occluders; keep separate).
SHOT_OCCLUSION_TILES: dict[int, str] = {
    2: "QA-5 P1-D: baked tree trunk/base clutter on 炸鸡王 wall (bld_01616 e3)",
    189: "QA-5 P1-B/N-11: baked tree trunk/lantern/car on bld_01607 e0",
    169: "QA-5 P2-h: baked utility pole + black band on bld_01587 e1",
}

# Visual verification override (inspected all saved same-epoch alternative crops).
# Only genuinely clean, crisp-architecture same-epoch replacements are accepted;
# every other heuristic-clean candidate was inspected and rejected visually.
GENUINE_CLEAN_REPLACEMENTS: dict[int, dict[str, str]] = {
    149: {
        "stationId": "09016300011604121254013295H",
        "visual_note": (
            "Two-storey house facade + street crisply readable; much cleaner than tarp-dominated current crop. "
            "Residual striped stall remains at lower-left margin (~15%), but architecture is dominant."
        ),
    },
    115: {
        "stationId": "0901630012210705135517261HM",
        "visual_note": (
            "Crisp apartment-block facade (balconies/windows/AC units) fills the frame, far more architectural "
            "than the current gate-post/truss close-up; a horizontal truss band remains across the middle."
        ),
    },
    121: {
        "stationId": "09016300011604121304008125H",
        "visual_note": "Clean glass storefront with stone lintel, red-cross decals and legible signage; no blank brick wall.",
    },
    130: {
        "stationId": "09016300011604121220060375H",
        "visual_note": "Clean red/white storefront with stone lion, signboard and legible shopfront; tree branches touch upper margin only.",
    },
    144: {
        "stationId": "09016300011603291120297275H",
        "visual_note": "Crisp blue/red shop sign and glass storefront entrance, no vehicle/pole blocking; sharper than blurred current crop.",
    },
    191: {
        "stationId": "09016300011603291236320905H",
        "visual_note": "Sharp storefront signage and facade (正宗风味...) replacing blurred/sign-blurred current crop; car intrudes only at lower-left edge.",
    },
}

# Shot-occlusion visual assessment (not forced into defect denylists).
SHOT_OCCLUSION_VISUAL_NOTES: dict[int, dict[str, Any]] = {
    2: {
        "recommended_station_id": None,
        "visual_note": "Alternative 20257355H has heavy foliage covering the upper facade; current crop remains preferable; QA-5 fix should stay crop-internal or hero swap.",
    },
    189: {
        "recommended_station_id": "09016300011604121220224925H",
        "visual_note": "Alternative 220224925H shows a crisp red storefront (signs, glass front, blue awning) without the alley clutter/baked tree trunk of current station; optional hero-quality station swap.",
    },
    169: {
        "recommended_station_id": None,
        "visual_note": "No genuinely clean same-epoch replacement found; keep current crisp crop (or re-crop to avoid pole/black band).",
    },
}

# Verified crisp storefront reference set (must have 0 detector false positives).
CLEAN_REFERENCE_TILES = [
    175, 174, 159, 3, 189, 18, 26, 2, 0, 23, 25, 27, 46, 88, 92, 113, 150,
    158, 173, 185,
]

# QA-8 Wave-3 per-atlas scores (used only for projected impact estimation).
QA8_WAVE3_ATLAS_SCORES = {0: 8.3, 1: 8.3, 2: 8.0, 3: 7.9, 4: 7.8, 5: 8.3, 6: 7.6, 7: 7.4}

# --------------------------------------------------------------------------- #
# Decoded-pixel metrics + Wave-4 detector calibration thresholds
# --------------------------------------------------------------------------- #

# Tarp / canopy / awning rules (any rule fires -> tarp_canopy_flag).
TARP_RULES = {
    "T1_tent_stripe": "hdom >= 0.60 and vh_ratio >= 2.30 and acutance <= 0.65 and smooth5_frac >= 0.25",
    "T2_tarp_roof": "hdom_lower >= 0.60 and lowvar_lower >= 0.60 and acutance <= 0.65 and vh_ratio >= 2.00",
    "T3_tarp_umbrella": "hdom >= 0.52 and sat_hi_frac >= 0.65 and acutance <= 0.75 and smooth5_frac >= 0.28",
    "T4_market_stalls": "hdom >= 0.45 and vh_ratio >= 2.00 and acutance <= 0.45 and smooth5_frac >= 0.45",
    "T5_stall_shack": "hdom >= 0.48 and sat_hi_frac >= 0.58 and acutance <= 0.55 and smooth5_frac >= 0.42 and vh_ratio <= 1.50 and row_mean_gray_std >= 25",
    "T6_white_canopy": "hdom >= 0.46 and sat_hi_frac >= 0.45 and acutance <= 0.85 and smooth5_frac >= 0.25 and row_mean_gray_std >= 45",
    "T7_color_awning": "diag_frac >= 0.45 and axis_frac <= 0.29 and sat_hi_frac >= 0.55 and smooth5_frac <= 0.20 and acutance <= 0.90 and hdom >= 0.42",
}
# Blank wall / white box-truck / hoarding rule.
BLANK_TRUCK_RULE = "smooth5_frac >= 0.53 and flat_grad_frac >= 0.54 and structure_score <= 0.95"
# Rubble / demolition debris rule.
RUBBLE_RULE = "structure_score <= 0.93 and lstd_p90 >= 40.0 and diag_frac >= 0.43 and axis_frac <= 0.34 and gray_std >= 45.0 and acutance <= 0.78"

DEV_FLOOR_M = 112.0  # Wave-3 manifest floor

ATLAS_VISUAL_AUDIT_NOTES: dict[int, str] = {
    0: "Cleanest atlas after visual sweep: hero fresh storefronts crisp; only QA-5 shot-occlusion wall #2 (baked tree branches/base clutter) flagged. Two low-px/m tiles removed by >=16 gate.",
    1: "Mostly clean; three weak tiles: #21 yellow market tent + tree, #115 apartment/mall gate-truss close-up, #121 low-info blank brick wall with sign/wires. #115/#121 accept clean station swaps; #21 no clean same-epoch alt.",
    2: "Three defect tiles (#50 blank concrete wall+wires, #80 soft nsharp 19.8, #108 market stalls/umbrellas); also concentrated low-px strip causing 10-11 tiles removed by resolution gates (largest atlas-size reduction).",
    3: "Seven defect tiles: #101 white box-truck/blank 37 m wall (mandatory), #95 tree/poles/teal van, #109/#110 concrete wall/old roof/pillar close-up, #111 wooden market shack + blue tarp, #112 dense hedge, #136 soft nsharp 19.9.",
    4: "Eight defect tiles: #149 striped tarp+white tarp roof (mandatory; clean-ish house-street alt), #170 striped tarp+grey umbrella (mandatory; alt still tarp -> ban wall), #130 market umbrellas, #144 blurry storefront, #135 graffiti wall, #138 sky/trees low-info, #147 blank wall+red car, #142 parasol/soft street.",
    5: "Six defect tiles: #156 blank wall+white truck, #169 utility pole/black band (shot-occlusion), #179 red/white striped tarp+tree+debris, #183 foliage/soft, #184 soft, #189 baked trunk/lantern/car hero (optional clean alt 220224925H).",
    6: "Thirteen defect tiles: #199 tarp/tent mandatory (no clean same-epoch alt), #257 blank concrete+graffiti, #256 tree trunk+van, #223/#224 blurred signs/traffic, #204/#208/#226/#230/#214/#201/#190/#191 low-info/blur/blank/billboard; #191 accepts clean storefront swap.",
    7: "Worst atlas (14 of 56 tiles flagged, QA-8 score 7.4): heavy cluster of rubble/billboard/blank/market-stall/low-info walls (#232,#233,#235,#237,#238,#248,#249,#261,#266,#272,#280,#290,#291,#293); 13-15 tiles also fail low-px gates.",
}


# --------------------------------------------------------------------------- #
# Metric computation
# --------------------------------------------------------------------------- #


def compute_metrics(img: np.ndarray) -> dict[str, Any]:
    """Compute decoded-pixel metrics + Wave-4 detector features on RGB 0..255."""
    img = img.astype(np.float32)
    r, g, b = img[..., 0], img[..., 1], img[..., 2]
    h, w = r.shape
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)

    sky = (gray > 170.0) & (sat < 0.24) & (b >= r * 0.97)
    foliage = (g > r * 1.03) & (g > b * 1.05) & (gray < 155.0) & (gray > 20.0)
    green = (g >= r * 0.97) & (g > b * 1.03) & ((g - np.minimum(r, b)) > 8.0)
    dark = gray < 55.0
    dark36 = gray < 36.0
    lap = 4.0 * gray[1:-1, 1:-1] - gray[:-2, 1:-1] - gray[2:, 1:-1] - gray[1:-1, :-2] - gray[1:-1, 2:]
    nsharp = float(lap.std())
    gstd = float(gray.std())
    acutance = nsharp / max(gstd, 1e-6)

    # Gradients / orientation.
    gy_mean = float(np.abs(np.diff(gray, axis=0)).mean())
    gx_mean = float(np.abs(np.diff(gray, axis=1)).mean())
    vh_ratio = gy_mean / max(gx_mean, 1e-6)
    ax = np.abs(np.diff(gray, axis=1))[:-1, :]
    ay = np.abs(np.diff(gray, axis=0))[:, :-1]
    hdom = float((ay > ax * 1.5).mean())
    half_h = max(0, (h - 2) // 2)
    hdom_lower = float((ay[half_h:] > ax[half_h:] * 1.5).mean())
    sat_hi_frac = float((sat > 0.32).mean())

    gxi = 0.5 * (gray[1:-1, 2:] - gray[1:-1, :-2])
    gyi = 0.5 * (gray[2:, 1:-1] - gray[:-2, 1:-1])
    gm = np.hypot(gxi, gyi)
    flat_grad_frac = float((gm < 6.0).mean())
    flat_low_sat_frac = float(((gm < 6.0) & (sat[1:-1, 1:-1] < 0.20)).mean())
    ang = np.degrees(np.arctan2(gyi, gxi)) % 180.0
    emask = gm > 10.0
    if emask.any():
        diag_frac = float((((ang > 20.0) & (ang < 70.0)) | ((ang > 110.0) & (ang < 160.0)))[emask].mean())
        axis_frac = float((((ang < 10.0) | (ang > 170.0)) | ((ang > 80.0) & (ang < 100.0)))[emask].mean())
    else:
        diag_frac = axis_frac = 0.0

    # Black-border column/row fraction.
    col_mean = gray.mean(axis=0)
    row_mean = gray.mean(axis=1)
    black_border_col = float((col_mean < 18.0).mean())
    black_border_row = float((row_mean < 18.0).mean())
    black_border = max(black_border_col, black_border_row)

    # Bottom-half vehicle/asphalt smooth-grey/white-glare heuristic (W9 Wave-3).
    interior = gray[1:-1, 1:-1]
    sat_i = sat[1:-1, 1:-1]
    start = max(0, (h - 2) // 2)
    if start >= interior.shape[0]:
        start = 0
    ls = float(((sat_i[start:] < 0.18) & (gm[start:] < 6.0)).mean())
    wg = float(((interior[start:] > 170.0) & (sat_i[start:] < 0.22)).mean())
    bottom_vehicle = ls + 0.5 * wg

    # Smooth 5x5 local-std fraction + p90.
    if h >= 5 and w >= 5:
        lstd = sliding_window_view(gray, (5, 5))[::2, ::2].std(axis=(-1, -2))
        smooth5 = float((lstd < 8.0).mean())
        lstd_p90 = float(np.percentile(lstd, 90))
    else:
        smooth5 = 0.0
        lstd_p90 = 0.0

    # Row-level features.
    row_std_x = gray.std(axis=1)
    lowvar_lower = float((row_std_x[h // 2:] < 35.0).mean())
    row_mean_gray_std = float(gray.mean(axis=1).std())

    # Longest straight H/V edge runs -> linear structure score.
    gx2 = np.abs(gray[:, 2:] - gray[:, :-2])
    gy2 = np.abs(gray[2:, :] - gray[:-2, :])

    def _longest_runs(mask: np.ndarray, axis: int) -> float:
        tot = 0
        cnt = 0
        if axis == 0:
            for x in range(mask.shape[1]):
                col = mask[:, x].astype(int)
                if col.any():
                    z = np.concatenate(([0], col, [0]))
                    d = np.diff(z)
                    st = np.where(d == 1)[0]
                    en = np.where(d == -1)[0]
                    tot += int((en - st).max())
                    cnt += 1
        else:
            for y in range(mask.shape[0]):
                row = mask[y].astype(int)
                if row.any():
                    z = np.concatenate(([0], row, [0]))
                    d = np.diff(z)
                    st = np.where(d == 1)[0]
                    en = np.where(d == -1)[0]
                    tot += int((en - st).max())
                    cnt += 1
        return float(tot / cnt) if cnt else 0.0

    vrun_mean = _longest_runs(gx2 > 18.0, 0)
    hrun_mean = _longest_runs(gy2 > 18.0, 1)
    structure_score = max(vrun_mean / 17.0, hrun_mean / 28.0)

    m: dict[str, Any] = {
        "sky": round(float(sky.mean()), 4),
        "foliage": round(float(foliage.mean()), 4),
        "green": round(float(green.mean()), 4),
        "dark": round(float(dark.mean()), 4),
        "dark36": round(float(dark36.mean()), 4),
        "nsharp": round(nsharp, 3),
        "contrast": round(gstd, 3),
        "lum_mean": round(float(gray.mean() / 255.0), 4),
        "black_border_frac": round(black_border, 4),
        "black_border_col_frac": round(black_border_col, 4),
        "black_border_row_frac": round(black_border_row, 4),
        "vertical_over_horizontal_ratio": round(vh_ratio, 3),
        "acutance": round(acutance, 4),
        "sat_hi_frac": round(sat_hi_frac, 4),
        "hdom": round(hdom, 4),
        "hdom_lower": round(hdom_lower, 4),
        "smooth5_frac": round(smooth5, 4),
        "flat_grad_frac": round(flat_grad_frac, 4),
        "flat_low_sat_frac": round(flat_low_sat_frac, 4),
        "lstd_p90": round(lstd_p90, 3),
        "diag_frac": round(diag_frac, 4),
        "axis_frac": round(axis_frac, 4),
        "lowvar_lower": round(lowvar_lower, 4),
        "row_mean_gray_std": round(row_mean_gray_std, 3),
        "vrun_mean": round(vrun_mean, 3),
        "hrun_mean": round(hrun_mean, 3),
        "structure_score": round(structure_score, 4),
        "bottom_low_sat_smooth_frac": round(ls, 4),
        "bottom_white_glare_frac": round(wg, 4),
        "bottom_vehicle_asphalt_score": round(bottom_vehicle, 4),
    }
    flags = detector_flags(m)
    m["tarp_canopy_flag"] = flags["tarp_canopy"]
    m["blank_truck_hoarding_flag"] = flags["blank_truck_hoarding"]
    m["rubble_debris_flag"] = flags["rubble_debris"]
    m["defect_detector_flags"] = flags["all"]
    return m


def detector_flags(m: dict[str, Any]) -> dict[str, Any]:
    """Wave-4 decoded-pixel detectors (exact thresholds, see report recommended_detectors)."""
    tarp_rules: list[str] = []
    if m["hdom"] >= 0.60 and m["vertical_over_horizontal_ratio"] >= 2.30 and m["acutance"] <= 0.65 and m["smooth5_frac"] >= 0.25:
        tarp_rules.append("T1_tent_stripe")
    if m["hdom_lower"] >= 0.60 and m["lowvar_lower"] >= 0.60 and m["acutance"] <= 0.65 and m["vertical_over_horizontal_ratio"] >= 2.00:
        tarp_rules.append("T2_tarp_roof")
    if m["hdom"] >= 0.52 and m["sat_hi_frac"] >= 0.65 and m["acutance"] <= 0.75 and m["smooth5_frac"] >= 0.28:
        tarp_rules.append("T3_tarp_umbrella")
    if m["hdom"] >= 0.45 and m["vertical_over_horizontal_ratio"] >= 2.00 and m["acutance"] <= 0.45 and m["smooth5_frac"] >= 0.45:
        tarp_rules.append("T4_market_stalls")
    if (
        m["hdom"] >= 0.48
        and m["sat_hi_frac"] >= 0.58
        and m["acutance"] <= 0.55
        and m["smooth5_frac"] >= 0.42
        and m["vertical_over_horizontal_ratio"] <= 1.50
        and m["row_mean_gray_std"] >= 25.0
    ):
        tarp_rules.append("T5_stall_shack")
    if m["hdom"] >= 0.46 and m["sat_hi_frac"] >= 0.45 and m["acutance"] <= 0.85 and m["smooth5_frac"] >= 0.25 and m["row_mean_gray_std"] >= 45.0:
        tarp_rules.append("T6_white_canopy")
    if (
        m["diag_frac"] >= 0.45
        and m["axis_frac"] <= 0.29
        and m["sat_hi_frac"] >= 0.55
        and m["smooth5_frac"] <= 0.20
        and m["acutance"] <= 0.90
        and m["hdom"] >= 0.42
    ):
        tarp_rules.append("T7_color_awning")
    tarp = bool(tarp_rules)
    blank = bool(m["smooth5_frac"] >= 0.53 and m["flat_grad_frac"] >= 0.54 and m["structure_score"] <= 0.95)
    rubble = bool(
        m["structure_score"] <= 0.93
        and m["lstd_p90"] >= 40.0
        and m["diag_frac"] >= 0.43
        and m["axis_frac"] <= 0.34
        and m["contrast"] >= 45.0
        and m["acutance"] <= 0.78
    )
    all_flags: list[str] = []
    if tarp:
        all_flags.extend(f"tarp:{r}" for r in tarp_rules)
    if blank:
        all_flags.append("blank_truck_hoarding")
    if rubble:
        all_flags.append("rubble_debris")
    return {
        "tarp_canopy": tarp,
        "tarp_rules": tarp_rules,
        "blank_truck_hoarding": blank,
        "rubble_debris": rubble,
        "all": all_flags,
    }


# --------------------------------------------------------------------------- #
# Tile loading / crops / contact sheets
# --------------------------------------------------------------------------- #


def load_tiles() -> tuple[dict[str, Any], list[dict[str, Any]], list[Image.Image]]:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    entries = manifest["entries"]
    atlases = [
        Image.open(ATLAS_DIR / Path(rel).name).convert("RGB")
        for rel in manifest["atlases"]
    ]
    tiles: list[dict[str, Any]] = []
    for idx, e in enumerate(entries):
        x0, y0, x1, y1 = [int(v) for v in e["pixels"]]
        crop = atlases[int(e["atlasIndex"])].crop((x0, y0, x1, y1))
        arr = np.asarray(crop, dtype=np.float32)
        metrics = compute_metrics(arr)
        px_w, px_h = x1 - x0, y1 - y0
        ppm_x = px_w / float(e["widthM"])
        ppm_y = px_h / float(e["heightM"])
        aspect_error = max(ppm_x, ppm_y) / max(min(ppm_x, ppm_y), 1e-9) - 1.0
        tiles.append(
            {
                "index": idx,
                "entry": e,
                "crop": crop,
                "metrics": metrics,
                "pxWidth": px_w,
                "pxHeight": px_h,
                "min_px": min(px_w, px_h),
                "px_per_m_manifest": float(e.get("pxPerM") or 0.0),
                "px_per_m_computed": round(min(ppm_x, ppm_y), 3),
                "aspect_error": round(aspect_error, 4),
                "detector_flags": [f for f in metrics.get("defect_detector_flags") or []],
                "gate_pass_new_detectors": not bool(metrics.get("defect_detector_flags")),
            }
        )
    return manifest, tiles, atlases


def export_crops_and_contact_sheets(tiles: list[dict[str, Any]]) -> dict[str, Any]:
    CROPS_DIR.mkdir(parents=True, exist_ok=True)
    flagged_set = set(QA_DEFECT_TILES) | set(EXTRA_VISUAL_DEFECT_TILES) | set(SHOT_OCCLUSION_TILES)
    by_atlas: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for t in tiles:
        e = t["entry"]
        idx = t["index"]
        name = f"tile_{idx:03d}_{e['fid']}_e{e['edgeIndex']}"
        if idx in flagged_set:
            t["crop"].save(CROPS_DIR / f"{name}.png")
        else:
            t["crop"].save(CROPS_DIR / f"{name}.jpg", quality=90)
        by_atlas[int(e["atlasIndex"])].append(t)

    try:
        font = ImageFont.load_default(size=13)
        font2 = ImageFont.load_default(size=11)
        font3 = ImageFont.load_default(size=14)
    except Exception:  # pragma: no cover
        font = font2 = font3 = ImageFont.load_default()

    # Per-atlas contact sheets (all 302 tiles, labelled).
    contact_sheets: list[str] = []
    cols, cell_w, img_h, label_h, gap = 6, 300, 220, 34, 8
    for aidx in range(8):
        items = by_atlas.get(aidx, [])
        if not items:
            continue
        rows = (len(items) + cols - 1) // cols
        W = cols * cell_w + (cols + 1) * gap
        H = rows * (img_h + label_h + gap) + gap + 30
        sheet = Image.new("RGB", (W, H), (24, 26, 30))
        draw = ImageDraw.Draw(sheet)
        draw.text(
            (gap, 6),
            f"Wave-3 Atlas {aidx} — {len(items)} tiles (manifest index #; raw atlas stored viewer-reversed)",
            fill=(235, 235, 240), font=font,
        )
        for j, t in enumerate(items):
            e = t["entry"]
            cx = gap + (j % cols) * (cell_w + gap)
            cy = 30 + gap + (j // cols) * (img_h + label_h + gap)
            tile_img = Image.new("RGB", (cell_w, img_h), (42, 44, 48))
            im = t["crop"].copy()
            im.thumbnail((cell_w, img_h), Image.LANCZOS)
            tile_img.paste(im, ((cell_w - im.width) // 2, (img_h - im.height) // 2))
            sheet.paste(tile_img, (cx, cy))
            flags = t["detector_flags"]
            mark = " *DEFECT*" if flags else ""
            l1 = f"#{t['index']} {e['fid']} e{e['edgeIndex']}  {t['pxWidth']}x{t['pxHeight']}  {e['widthM']:.1f}x{e['heightM']:.1f}m{mark}"
            l2 = f"px/m {e.get('pxPerM', 0):.1f}  s={e['score']:.2f}  sf={int(e['isStreetFront'])}  {e['captureDate']}"
            draw.text((cx + 3, cy + img_h + 2), l1, fill=(230, 232, 236), font=font2)
            draw.text((cx + 3, cy + img_h + 17), l2, fill=(150, 158, 170), font=font2)
        out_p = CROPS_DIR / f"atlas_{aidx}_contact_sheet.jpg"
        sheet.save(out_p, "JPEG", quality=85)
        contact_sheets.append(str(out_p))

    # Suspicious / reference zoom sheets.
    def _make_zoom_sheet(name: str, indices: list[int], cols2: int = 4, cw: int = 360, ch: int = 300) -> str:
        rows = (len(indices) + cols2 - 1) // cols2
        W = cols2 * cw + (cols2 + 1) * gap
        H = rows * (ch + 36 + gap) + gap + 30
        sheet = Image.new("RGB", (W, H), (24, 26, 30))
        draw = ImageDraw.Draw(sheet)
        draw.text((gap, 6), name, fill=(235, 235, 240), font=font3)
        for j, idx in enumerate(indices):
            t = tiles[idx]
            e = t["entry"]
            cx = gap + (j % cols2) * (cw + gap)
            cy = 30 + gap + (j // cols2) * (ch + 36 + gap)
            tile_img = Image.new("RGB", (cw, ch), (40, 42, 46))
            im = t["crop"].copy()
            im.thumbnail((cw, ch), Image.LANCZOS)
            tile_img.paste(im, ((cw - im.width) // 2, (ch - im.height) // 2))
            sheet.paste(tile_img, (cx, cy))
            draw.text(
                (cx + 3, cy + ch + 2),
                f"#{idx} {e['fid']} e{e['edgeIndex']}  {e['widthM']:.1f}x{e['heightM']:.1f}m  px/m {e['pxPerM']:.1f}",
                fill=(230, 232, 236), font=font2,
            )
            draw.text(
                (cx + 3, cy + ch + 18),
                f"s={e['score']:.2f} sf={int(e['isStreetFront'])} {e['corridor']} {e['captureDate']}  {t['detector_flags']}",
                fill=(150, 158, 170), font=font2,
            )
        out_p = CROPS_DIR / f"{name.replace(' ', '_')}.jpg"
        sheet.save(out_p, "JPEG", quality=88)
        return str(out_p)

    suspicious = (
        list(QA_DEFECT_TILES)
        + [i for i in EXTRA_VISUAL_DEFECT_TILES if i not in QA_DEFECT_TILES]
    )
    extra_suspects = [50, 138, 248, 201, 226, 112, 232, 147, 135, 141, 24, 230, 263, 197, 167, 249, 11, 200, 144, 117, 261, 44, 267, 100, 189, 169, 187]
    sheets = {
        "atlas_contact_sheets": contact_sheets,
        "suspicious_zoom_sheet": _make_zoom_sheet("suspicious_zoom_sheet_map", suspicious),
        "reference_good_sheet": _make_zoom_sheet("reference_good_sheet_map", CLEAN_REFERENCE_TILES),
        "extra_suspect_sheet": _make_zoom_sheet("extra_suspect_sheet", extra_suspects),
    }
    return sheets


# --------------------------------------------------------------------------- #
# Detector validation
# --------------------------------------------------------------------------- #


def validate_detectors(tiles: list[dict[str, Any]]) -> dict[str, Any]:
    by_idx = {t["index"]: t for t in tiles}
    mandatory = [199, 149, 170, 101, 238]
    truth = set(QA_DEFECT_TILES) | set(EXTRA_VISUAL_DEFECT_TILES)
    clean_refs = [i for i in CLEAN_REFERENCE_TILES if i in by_idx]
    clean_2021 = [
        t["index"]
        for t in tiles
        if str(t["entry"].get("captureDate", "")).startswith("202107")
        and bool(t["entry"].get("isStreetFront"))
        and t["index"] not in truth
        and t["index"] not in SHOT_OCCLUSION_TILES
    ]
    clean_all = sorted(set(clean_refs) | set(clean_2021))

    def flag_set(indices: list[int], key: str) -> list[int]:
        return [i for i in indices if key in (by_idx[i]["metrics"].get("defect_detector_flags") or [])]

    mandatory_rows = []
    for i in mandatory:
        t = by_idx[i]
        mandatory_rows.append(
            {
                "tile_index": i,
                "fid": t["entry"]["fid"],
                "edgeIndex": t["entry"]["edgeIndex"],
                "detected": not t["gate_pass_new_detectors"],
                "flags": t["detector_flags"],
            }
        )

    detectors = ["tarp", "blank_truck_hoarding", "rubble_debris"]
    confusion: dict[str, Any] = {}
    for det in detectors:
        tp = fp = fn = tn = 0
        fp_list: list[int] = []
        fn_list: list[int] = []
        for t in tiles:
            i = t["index"]
            fl = t["detector_flags"]
            if det == "tarp":
                pred = any(str(f).startswith("tarp:") for f in fl)
            else:
                pred = det in fl
            actual = i in truth
            if pred and actual:
                tp += 1
            elif pred and not actual:
                fp += 1
                fp_list.append(i)
            elif not pred and actual:
                fn += 1
                fn_list.append(i)
            else:
                tn += 1
        confusion[det] = {
            "tp": tp, "fp": fp, "fn": fn, "tn": tn,
            "precision": round(tp / max(tp + fp, 1), 3),
            "recall_on_visual_defect_set": round(tp / max(tp + fn, 1), 3),
            "false_positive_tiles": fp_list,
            "missed_visual_defect_tiles": fn_list,
        }
    # Combined detector: any flag.
    tp = fp = fn = tn = 0
    fp_list = []
    fn_list = []
    for t in tiles:
        i = t["index"]
        pred = bool(t["detector_flags"])
        actual = i in truth
        if pred and actual:
            tp += 1
        elif pred and not actual:
            fp += 1
            fp_list.append(i)
        elif not pred and actual:
            fn += 1
            fn_list.append(i)
        else:
            tn += 1
    confusion["combined_any_defect"] = {
        "tp": tp, "fp": fp, "fn": fn, "tn": tn,
        "precision": round(tp / max(tp + fp, 1), 3),
        "recall_on_visual_defect_set": round(tp / max(tp + fn, 1), 3),
        "false_positive_tiles": fp_list,
        "missed_visual_defect_tiles": fn_list,
    }

    # All detector-flagged tiles (with metadata).
    flagged_rows = []
    for t in tiles:
        if t["detector_flags"]:
            e = t["entry"]
            flagged_rows.append(
                {
                    "tile_index": t["index"],
                    "fid": e["fid"],
                    "edgeIndex": e["edgeIndex"],
                    "flags": t["detector_flags"],
                    "visual_truth": t["index"] in truth,
                    "qa_reason": QA_DEFECT_TILES.get(t["index"]) or EXTRA_VISUAL_DEFECT_TILES.get(t["index"]),
                    "score": e["score"],
                    "isStreetFront": e["isStreetFront"],
                    "corridor": e["corridor"],
                    "captureDate": e["captureDate"],
                }
            )

    return {
        "mandatory_targets": mandatory_rows,
        "mandatory_recall": f"{sum(1 for r in mandatory_rows if r['detected'])}/{len(mandatory_rows)}",
        "clean_reference_tiles": clean_refs,
        "clean_2021_07_storefront_tiles": clean_2021,
        "clean_reference_false_positives": flag_set(clean_refs, "all"),
        "clean_2021_false_positives": flag_set(clean_2021, "all"),
        "confusion_matrices": confusion,
        "all_detector_flagged_tiles": flagged_rows,
        "detector_flagged_tile_indices": [t["index"] for t in tiles if t["detector_flags"]],
        "detector_definition": {
            "evaluation_domain": "post-harmonize / WebP-decoded RGB atlas crop (float 0..255)",
            "tarp_rules": TARP_RULES,
            "blank_truck_rule": BLANK_TRUCK_RULE,
            "rubble_rule": RUBBLE_RULE,
            "shared_feature_formulas": {
                "gray": "0.299*r + 0.587*g + 0.114*b",
                "sat": "(max(r,g,b) - min(r,g,b)) / (max(r,g,b) + 1e-3)",
                "hdom": "mean(|diff(gray,axis=0)| > 1.5 * |diff(gray,axis=1)|) on interior",
                "hdom_lower": "same over lower half of interior rows",
                "vh_ratio": "mean(|diff(gray,axis=0)|) / mean(|diff(gray,axis=1)|)",
                "acutance": "nsharp / max(std(gray), 1e-6); nsharp = std(4*L[i,j]-L[i±1,j]-L[i,j±1])",
                "sat_hi_frac": "mean(sat > 0.32)",
                "smooth5_frac": "mean(local 5x5 gray std sampled stride 2 < 8.0)",
                "lstd_p90": "90th percentile of local 5x5 gray std (stride 2)",
                "flat_grad_frac": "mean(hypot(0.5*dgray_dx, 0.5*dgray_dy) < 6.0)",
                "diag_frac/axis_frac": "gradient-magnitude>10 orientation fractions: diag 20-70 or 110-160 deg; axis <10/>170 or 80-100 deg",
                "lowvar_lower": "mean(lower-half row gray std across x < 35.0)",
                "row_mean_gray_std": "std(gray.mean(axis=1))",
                "structure_score": "max(vrun_mean/17.0, hrun_mean/28.0); longest consecutive edge run (|diff|>18) mean over columns/rows",
            },
            "reference_code_python": (
                "import numpy as np\n"
                "from numpy.lib.stride_tricks import sliding_window_view\n\n"
                + inspect.getsource(compute_metrics)
                + "\n"
                + inspect.getsource(detector_flags)
            ),
        },
    }


# --------------------------------------------------------------------------- #
# Low px/m resolution-gate impact
# --------------------------------------------------------------------------- #


def evaluate_low_px_gates(tiles: list[dict[str, Any]]) -> dict[str, Any]:
    def _brief(t: dict[str, Any]) -> dict[str, Any]:
        e = t["entry"]
        return {
            "tile_index": t["index"],
            "fid": e["fid"],
            "edgeIndex": e["edgeIndex"],
            "atlasIndex": e["atlasIndex"],
            "stationId": e["stationId"],
            "captureDate": e["captureDate"],
            "isStreetFront": e["isStreetFront"],
            "corridor": e["corridor"],
            "widthM": e["widthM"],
            "heightM": e["heightM"],
            "pxWidth": t["pxWidth"],
            "pxHeight": t["pxHeight"],
            "pxPerM": round(float(e.get("pxPerM") or 0.0), 2),
            "pxPerM_computed": t["px_per_m_computed"],
            "score": e["score"],
        }

    def summarize(name: str, keep_fn) -> dict[str, Any]:
        kept = [t for t in tiles if keep_fn(t)]
        removed = [t for t in tiles if not keep_fn(t)]
        per_atlas = {}
        for aidx in range(8):
            all_a = [t for t in tiles if int(t["entry"]["atlasIndex"]) == aidx]
            kept_a = [t for t in kept if int(t["entry"]["atlasIndex"]) == aidx]
            rem_a = [t for t in removed if int(t["entry"]["atlasIndex"]) == aidx]
            n = len(all_a)
            k = len(rem_a)
            base = QA8_WAVE3_ATLAS_SCORES.get(aidx)
            # Documented estimate: removed low-res tiles were ~2.0 points below
            # atlas mean, while kept tiles average to the QA-8 baseline score.
            est = base + (2.0 * k / max(n - k, 1)) if (base is not None and k > 0 and n > k) else base
            est_lo = base + (1.5 * k / max(n - k, 1)) if (base is not None and k > 0 and n > k) else base
            est_hi = base + (2.5 * k / max(n - k, 1)) if (base is not None and k > 0 and n > k) else base
            per_atlas[str(aidx)] = {
                "tiles_before": n,
                "tiles_after": len(kept_a),
                "removed": k,
                "removed_tile_indices": [t["index"] for t in rem_a],
                "qa8_wave3_baseline_score": base,
                "projected_score_estimate": round(min(est, 10.0), 2) if est is not None else None,
                "projected_score_estimate_range": [round(min(est_lo, 10.0), 2), round(min(est_hi, 10.0), 2)] if est is not None else None,
                "mean_px_per_m_before": round(float(np.mean([t["entry"]["pxPerM"] for t in all_a])) if all_a else 0.0, 2),
                "mean_px_per_m_after": round(float(np.mean([t["entry"]["pxPerM"] for t in kept_a])) if kept_a else 0.0, 2),
                "mean_nsharp_before": round(float(np.mean([t["metrics"]["nsharp"] for t in all_a])) if all_a else 0.0, 2),
                "mean_nsharp_after": round(float(np.mean([t["metrics"]["nsharp"] for t in kept_a])) if kept_a else 0.0, 2),
                "mean_score_before": round(float(np.mean([t["entry"]["score"] for t in all_a])) if all_a else 0.0, 3),
                "mean_score_after": round(float(np.mean([t["entry"]["score"] for t in kept_a])) if kept_a else 0.0, 3),
            }
        return {
            "name": name,
            "tiles_before": len(tiles),
            "tiles_after": len(kept),
            "removed_count": len(removed),
            "removed_tile_indices": [t["index"] for t in removed],
            "removed_tiles": [_brief(t) for t in removed],
            "removed_2021_07_tiles": [
                {"tile_index": t["index"], "fid": t["entry"]["fid"], "edgeIndex": t["entry"]["edgeIndex"]}
                for t in removed
                if str(t["entry"]["captureDate"]).startswith("202107")
            ],
            "removed_street_front_tiles": [
                {"tile_index": t["index"], "fid": t["entry"]["fid"], "edgeIndex": t["entry"]["edgeIndex"]}
                for t in removed
                if t["entry"]["isStreetFront"]
            ],
            "removed_non_street_front_tiles": [
                {"tile_index": t["index"], "fid": t["entry"]["fid"], "edgeIndex": t["entry"]["edgeIndex"]}
                for t in removed
                if not t["entry"]["isStreetFront"]
            ],
            "fresh_2021_07_before": sum(1 for t in tiles if str(t["entry"]["captureDate"]).startswith("202107")),
            "fresh_2021_07_after": sum(1 for t in kept if str(t["entry"]["captureDate"]).startswith("202107")),
            "fresh_2021_07_removed": sum(1 for t in removed if str(t["entry"]["captureDate"]).startswith("202107")),
            "street_front_before": sum(1 for t in tiles if t["entry"]["isStreetFront"]),
            "street_front_after": sum(1 for t in kept if t["entry"]["isStreetFront"]),
            "street_front_removed": sum(1 for t in removed if t["entry"]["isStreetFront"]),
            "non_street_front_before": sum(1 for t in tiles if not t["entry"]["isStreetFront"]),
            "non_street_front_after": sum(1 for t in kept if not t["entry"]["isStreetFront"]),
            "non_street_front_removed": sum(1 for t in removed if not t["entry"]["isStreetFront"]),
            "removed_px_per_m_min_max": (
                [min(t["entry"]["pxPerM"] for t in removed), max(t["entry"]["pxPerM"] for t in removed)]
                if removed else None
            ),
            "per_atlas": per_atlas,
            "projected_overall_weighted_score": round(
                sum(QA8_WAVE3_ATLAS_SCORES[int(a)] * len([t for t in kept if int(t["entry"]["atlasIndex"]) == int(a)]) for a in per_atlas)
                / max(len(kept), 1),
                2,
            ) if kept else None,
            "projected_overall_weighted_score_from_estimates": round(
                sum((per_atlas[str(a)]["projected_score_estimate"] or 0.0) * per_atlas[str(a)]["tiles_after"] for a in range(8))
                / max(len(kept), 1),
                2,
            ) if kept else None,
        }

    gate_overall_16 = summarize(
        "min_px_per_m >= 16.0 overall",
        lambda t: float(t["entry"].get("pxPerM") or 0.0) >= 16.0,
    )
    gate_combined = summarize(
        "min_px_per_m >= 16.0 overall AND >= 20.0 for isStreetFront == False",
        lambda t: float(t["entry"].get("pxPerM") or 0.0) >= 16.0
        and (bool(t["entry"]["isStreetFront"]) or float(t["entry"].get("pxPerM") or 0.0) >= 20.0),
    )
    return {
        "qa8_wave3_atlas_scores": QA8_WAVE3_ATLAS_SCORES,
        "score_estimate_note": (
            "Projected per-atlas score estimate assumes each removed low-resolution tile sat 2.0 points "
            "below the QA-8 baseline atlas mean (range 1.5-2.5 points); kept tiles inherit the baseline mean. "
            "This is a transparent estimate, not an official QA re-score."
        ),
        "qa8_p2_1_cited_low_px_indices": sorted(
            [102, 59, 60, 104, 105, 106, 107, 51, 53, 54, 162, 195, 227, 247, 250, 251, 252, 253, 254, 262]
            + list(range(295, 302))
        ),
        "threshold_notes": [
            "Gate thresholds are applied to the authoritative manifest 'pxPerM' field (min(widthM,heightM) pixel scale).",
            "Exact manifest gating differs slightly from QA-8's cited P2-1 shorthand: tiles 252 (pxPerM 19.05) and 254 (28.04) are ABOVE both 16 and 20; tiles 41,225,241,242,245,246,264,278,285,286 are below 16 px/m and are added by exact gating; non-street tiles 103,221,258,259,260 are in the 16-20 px/m band removed only by the combined non-street >=20 gate.",
        ],
        "gate_overall_min16": gate_overall_16,
        "gate_combined_nonstreet_min20": gate_combined,
    }


# --------------------------------------------------------------------------- #
# Candidate station audit (same max TimeLine epoch, offline cache only)
# --------------------------------------------------------------------------- #


def build_candidate_walls_offline() -> tuple[dict[tuple[str, int], Any], dict[str, Any]]:
    """Reconstruct the pipeline's cached candidate-station/wall pool read-only."""
    ir = B.load_ir()
    stations_all = B.load_fresh_stations() or []
    cached_sids = {p.stem for p in B.PANOS_DIR.glob("*.jpg")}

    def _in_newest_only_box(st) -> bool:
        for spec in B.CORRIDOR_SPECS:
            if not spec.get("newest_only"):
                continue
            box = spec["box"]
            if box["x_min"] <= st.x <= box["x_max"] and box["z_min"] <= st.z <= box["z_max"]:
                return True
        return False

    fresh_pool = [s for s in stations_all if B.is_new_capture(s)]
    candidate_stations = []
    for st in stations_all:
        if st.sid in B.EXCLUDED_STATION_SIDS or st.sid not in cached_sids:
            continue
        B.enrich_station_from_sdata(st)
        if not B.is_new_capture(st) and _in_newest_only_box(st):
            continue
        candidate_stations.append(st)
    extra = B.load_extra_fresh_stations(ir, {s.sid for s in stations_all}, cached_sids)
    for st in extra:
        B.enrich_station_from_sdata(st)
    candidate_stations += extra
    panos = {
        st.sid: B.PANOS_DIR / f"{st.sid}.jpg"
        for st in candidate_stations
        if (B.PANOS_DIR / f"{st.sid}.jpg").exists()
    }
    usable = [s for s in candidate_stations if s.sid in panos]
    denylist = B.load_denylist()
    walls, stats = B.collect_candidate_walls(
        ir,
        usable,
        fresh_pool=fresh_pool,
        cached_sids=set(panos),
        denylist=denylist,
        pinned=dict(B.PINNED_STATION_OVERRIDES),
    )
    wmap = {(w.fid, w.edge_index): w for w in walls}
    info = {
        "stations_all": len(stations_all),
        "cached_panos": len(cached_sids),
        "usable_stations": len(usable),
        "fresh_pool": len(fresh_pool),
        "walls_final": len(walls),
        "wall_stats": {
            k: v for k, v in stats.items()
            if k in (
                "edges_total", "walls_final", "legacy_candidates_pruned",
                "pool_fresh_candidates_added", "legacy_candidates_forbidden_by_pool",
                "banned_wall_edges_skipped", "dims_rejected",
            )
        },
    }
    return wmap, info


def audit_flagged_wall_candidates(
    tiles: list[dict[str, Any]],
    wmap: dict[tuple[str, int], Any],
    max_candidates_per_wall: int = 8,
    min_replacement_nsharp: float = 24.0,
) -> dict[str, Any]:
    by_idx = {t["index"]: t for t in tiles}
    replacement_dir = CROPS_DIR / "replacements"
    replacement_dir.mkdir(parents=True, exist_ok=True)

    flagged_indices = list(QA_DEFECT_TILES) + [i for i in EXTRA_VISUAL_DEFECT_TILES if i not in QA_DEFECT_TILES]
    wall_rows: list[dict[str, Any]] = []
    proposed_banned_walls: list[dict[str, Any]] = []
    proposed_banned_wall_stations: list[dict[str, Any]] = []
    clean_station_replacements: list[dict[str, Any]] = []
    shot_occlusion_audit: list[dict[str, Any]] = []

    def evaluate_wall(t: dict[str, Any], category: str, reason: str, allow_wall_ban: bool = True) -> dict[str, Any]:
        e = t["entry"]
        key = (str(e["fid"]), int(e["edgeIndex"]))
        idx = t["index"]
        current_station = str(e["stationId"])
        current_epoch = str(e["captureDate"])[:6]
        wall = wmap.get(key)
        accepted = GENUINE_CLEAN_REPLACEMENTS.get(idx) if category != "shot_occlusion" else None
        accepted_sid = accepted.get("stationId") if accepted else None
        row: dict[str, Any] = {
            "tile_index": idx,
            "fid": key[0],
            "edgeIndex": key[1],
            "category": category,
            "reason": reason,
            "current_station_id": current_station,
            "current_capture_date": e["captureDate"],
            "current_epoch": current_epoch,
            "current_px_per_m": e.get("pxPerM"),
            "current_score": e.get("score"),
            "current_is_street_front": e["isStreetFront"],
            "current_detector_flags": t["detector_flags"],
            "current_decode_metrics": {
                k: t["metrics"][k]
                for k in ("nsharp", "sky", "foliage", "dark", "smooth5_frac", "structure_score", "hdom", "acutance")
            },
            "wall_present_in_candidate_pool": wall is not None,
        }
        clean_replacements: list[dict[str, Any]] = []
        other_candidates: list[dict[str, Any]] = []
        if wall is not None:
            tier = B.wall_tier(wall)
            evaluated = 0
            for rank, item in enumerate(wall.candidates):
                st = item[1]
                if st.sid == current_station:
                    continue
                if str(st.date)[:6] != current_epoch:
                    continue
                if evaluated >= max_candidates_per_wall:
                    break
                evaluated += 1
                pano_path = B.PANOS_DIR / f"{st.sid}.jpg"
                if not pano_path.exists():
                    continue
                pano = np.asarray(Image.open(pano_path).convert("RGB"), dtype=np.float32)
                res = B._evaluate_candidate(wall, item, pano, tier)
                del pano
                post = res.get("post") or {}
                rec: dict[str, Any] = {
                    "rank": rank,
                    "stationId": st.sid,
                    "captureDate": st.date,
                    "distance_m": round(float(item[2]), 1),
                    "cos_incidence": round(float(item[3]), 3),
                    "pipeline_ok": bool(res.get("ok")),
                    "pipeline_reason": res.get("reason") or "",
                    "score": round(float(res.get("score", 0.0)), 3),
                    "px_per_m": round(float(res.get("ppm", 0.0)), 2),
                    "px": [res.get("out_w"), res.get("out_h")],
                    "nsharp": round(float(post.get("nsharp", 0.0)), 2),
                    "sky": round(float(post.get("sky", 0.0)), 3),
                    "foliage": round(float(post.get("foliage", 0.0)), 3),
                    "dark": round(float(post.get("dark", 0.0)), 3),
                    "detector_flags": [],
                }
                if res.get("ok") and res.get("img") is not None:
                    cm = compute_metrics(res["img"])
                    rec["nsharp"] = round(float(cm["nsharp"]), 2)
                    rec["sky"] = round(float(cm["sky"]), 3)
                    rec["foliage"] = round(float(cm["foliage"]), 3)
                    rec["dark"] = round(float(cm["dark"]), 3)
                    rec["detector_flags"] = cm.get("defect_detector_flags") or []
                    rec["smooth5_frac"] = round(float(cm["smooth5_frac"]), 3)
                    rec["structure_score"] = round(float(cm["structure_score"]), 3)
                    rec["hdom"] = round(float(cm["hdom"]), 3)
                    rec["acutance"] = round(float(cm["acutance"]), 3)
                    rec["crisp"] = float(cm["nsharp"]) >= min_replacement_nsharp
                    rec["clean"] = (not rec["detector_flags"]) and rec["crisp"]
                    if rec["clean"]:
                        clean_replacements.append(rec)
                        if len(clean_replacements) <= 3 or (accepted_sid and st.sid == accepted_sid):
                            try:
                                Image.fromarray(res["img"]).save(
                                    replacement_dir / f"tile{idx:03d}_{key[0]}_e{key[1]}_alt_{st.sid}.png"
                                )
                            except Exception:
                                pass
                other_candidates.append(rec)
            clean_replacements.sort(
                key=lambda r: (r.get("score", 0.0), r.get("nsharp", 0.0)),
                reverse=True,
            )
        heuristic_clean_rejected: list[dict[str, Any]] = []
        if category != "shot_occlusion":
            # Apply visual verification override: heuristic-clean candidates that
            # were inspected and found still cluttered/blank/tarp/occluded are rejected.
            if accepted_sid:
                chosen = [r for r in clean_replacements if r["stationId"] == accepted_sid]
                if not chosen:
                    chosen = [
                        r for r in other_candidates
                        if r["stationId"] == accepted_sid and r.get("clean")
                    ]
                if chosen:
                    chosen[0]["visual_note"] = accepted.get("visual_note", "")
                heuristic_clean_rejected = [
                    r for r in clean_replacements if r["stationId"] != accepted_sid
                ]
                clean_replacements = chosen
            else:
                heuristic_clean_rejected = list(clean_replacements)
                clean_replacements = []
        row["heuristic_clean_candidates_rejected_visual"] = heuristic_clean_rejected[:5]
        row["clean_station_replacements"] = clean_replacements[:5]
        row["candidate_evaluations"] = other_candidates[:12]
        row["has_clean_alternative_same_epoch"] = bool(clean_replacements)
        row["visual_replacement_note"] = accepted.get("visual_note") if accepted else None

        if category == "shot_occlusion":
            row["visual_assessment"] = SHOT_OCCLUSION_VISUAL_NOTES.get(idx)
            shot_occlusion_audit.append(row)
            return row

        if clean_replacements:
            top = clean_replacements[0]
            proposed_banned_wall_stations.append(
                {
                    "fid": key[0],
                    "edgeIndex": key[1],
                    "stationId": current_station,
                    "reason": (
                        f"{reason}; current station view defective; use clean same-epoch replacement "
                        f"{top['stationId']} (score {top['score']}, nsharp {top['nsharp']}, px/m {top['px_per_m']})"
                    ),
                    "tile_index": idx,
                    "replacement_station_id": top["stationId"],
                    "alternatives": [
                        {"stationId": r["stationId"], "score": r["score"], "nsharp": r["nsharp"], "px_per_m": r["px_per_m"]}
                        for r in clean_replacements[:4]
                    ],
                }
            )
            clean_station_replacements.append(
                {
                    "fid": key[0],
                    "edgeIndex": key[1],
                    "tile_index": idx,
                    "reason": reason,
                    "current_station_id": current_station,
                    "current_epoch": current_epoch,
                    "replacements": clean_replacements[:4],
                }
            )
        elif allow_wall_ban:
            rejected_note = (
                "heuristic-clean candidate(s) inspected and rejected visually as still non-facade/cluttered: "
                + ", ".join(r["stationId"] for r in heuristic_clean_rejected[:4])
                if heuristic_clean_rejected
                else "no pipeline-passing same-epoch alternative in cached pool"
            )
            proposed_banned_walls.append(
                {
                    "fid": key[0],
                    "edgeIndex": key[1],
                    "tile_index": idx,
                    "stationId": current_station,
                    "reason": f"{reason}; {rejected_note} -> procedural fallback",
                    "detector_flags": t["detector_flags"],
                    "rejected_heuristic_clean_candidates": [
                        {
                            "stationId": r["stationId"],
                            "score": r["score"],
                            "nsharp": r["nsharp"],
                            "px_per_m": r["px_per_m"],
                        }
                        for r in heuristic_clean_rejected[:5]
                    ],
                }
            )
        return row

    for idx in flagged_indices:
        t = by_idx[idx]
        reason = QA_DEFECT_TILES.get(idx) or EXTRA_VISUAL_DEFECT_TILES.get(idx) or ""
        category = "qa_defect" if idx in QA_DEFECT_TILES else "extra_visual_defect"
        wall_rows.append(evaluate_wall(t, category, reason))
    for idx, reason in SHOT_OCCLUSION_TILES.items():
        if idx in by_idx:
            evaluate_wall(by_idx[idx], "shot_occlusion", reason, allow_wall_ban=False)

    # Also record non-defect positive walls as sanity anchors (no candidate eval).
    return {
        "flagged_wall_count": len(wall_rows),
        "wall_audits": wall_rows,
        "proposed_banned_walls": proposed_banned_walls,
        "proposed_banned_wall_stations": proposed_banned_wall_stations,
        "clean_station_replacements": clean_station_replacements,
        "shot_occlusion_audit": shot_occlusion_audit,
        "replacement_crops_dir": str(replacement_dir),
    }


# --------------------------------------------------------------------------- #
# Reporting
# --------------------------------------------------------------------------- #


def export_replacement_contact_sheet(station_audit: dict[str, Any]) -> str | None:
    """Contact sheet of the visually verified clean replacement candidates."""
    items: list[tuple[dict[str, Any], dict[str, Any], Path]] = []
    rdir = CROPS_DIR / "replacements"
    for row in station_audit.get("wall_audits", []):
        reps = row.get("clean_station_replacements") or []
        if reps:
            top = reps[0]
            p = rdir / f"tile{row['tile_index']:03d}_{row['fid']}_e{row['edgeIndex']}_alt_{top['stationId']}.png"
            if p.exists():
                items.append((row, top, p))
    for row in station_audit.get("shot_occlusion_audit", []):
        va = row.get("visual_assessment") or {}
        sid = va.get("recommended_station_id")
        if not sid:
            continue
        match = [r for r in row.get("clean_station_replacements", []) if r["stationId"] == sid]
        if match:
            p = rdir / f"tile{row['tile_index']:03d}_{row['fid']}_e{row['edgeIndex']}_alt_{sid}.png"
            if p.exists():
                items.append((row, match[0], p))
    if not items:
        return None
    try:
        font = ImageFont.load_default(size=12)
        font_h = ImageFont.load_default(size=14)
    except Exception:  # pragma: no cover
        font = font_h = ImageFont.load_default()
    cols, cw, ch, gap = 3, 360, 280, 8
    rows = (len(items) + cols - 1) // cols
    W = cols * cw + (cols + 1) * gap
    H = rows * (ch + 48 + gap) + gap + 34
    sheet = Image.new("RGB", (W, H), (24, 26, 30))
    draw = ImageDraw.Draw(sheet)
    draw.text((gap, 6), "Wave-4 visually verified clean same-epoch replacements (proposed station swaps)", fill=(235, 235, 240), font=font_h)
    for j, (row, top, p) in enumerate(items):
        cx = gap + (j % cols) * (cw + gap)
        cy = 34 + gap + (j // cols) * (ch + 48 + gap)
        box = Image.new("RGB", (cw, ch), (40, 42, 46))
        im = Image.open(p).convert("RGB")
        im.thumbnail((cw, ch), Image.LANCZOS)
        box.paste(im, ((cw - im.width) // 2, (ch - im.height) // 2))
        sheet.paste(box, (cx, cy))
        draw.text(
            (cx + 3, cy + ch + 2),
            f"tile {row['tile_index']} {row['fid']} e{row['edgeIndex']}  ->  {top['stationId'][-10:]}",
            fill=(230, 232, 236), font=font,
        )
        draw.text(
            (cx + 3, cy + ch + 17),
            f"score={top['score']}  nsharp={top['nsharp']}  px/m={top['px_per_m']}  flags={row['current_detector_flags']}",
            fill=(150, 158, 170), font=font,
        )
        draw.text(
            (cx + 3, cy + ch + 31),
            (row.get("visual_replacement_note") or (row.get("visual_assessment") or {}).get("visual_note") or "")[:95],
            fill=(170, 178, 190), font=font,
        )
    out_p = CROPS_DIR / "replacements_contact_sheet.jpg"
    sheet.save(out_p, "JPEG", quality=88)
    return str(out_p)


# --------------------------------------------------------------------------- #
# Legacy reporting helpers (continued below)
# --------------------------------------------------------------------------- #


def run(
    report_path: Path = REPORT_PATH,
    skip_station_audit: bool = False,
) -> dict[str, Any]:
    t0 = time.time()
    manifest, tiles, atlases = load_tiles()
    by_idx = {t["index"]: t for t in tiles}
    sheets = export_crops_and_contact_sheets(tiles)

    detector_validation = validate_detectors(tiles)
    low_px_impact = evaluate_low_px_gates(tiles)

    # Flagged tile mapping (QA + extra + shot occlusion).
    mapping: dict[str, Any] = {}
    for group_name, group in (
        ("qa_defect", QA_DEFECT_TILES),
        ("extra_visual_defect", EXTRA_VISUAL_DEFECT_TILES),
        ("shot_occlusion", SHOT_OCCLUSION_TILES),
    ):
        for idx, reason in group.items():
            t = by_idx[idx]
            e = t["entry"]
            mapping[str(idx)] = {
                "tile_index": idx,
                "group": group_name,
                "reason": reason,
                "tuple": {
                    "fid": e["fid"],
                    "edgeIndex": e["edgeIndex"],
                    "stationId": e["stationId"],
                    "captureDate": e["captureDate"],
                    "corridor": e["corridor"],
                    "isStreetFront": e["isStreetFront"],
                    "widthM": e["widthM"],
                    "heightM": e["heightM"],
                    "pxWidth": t["pxWidth"],
                    "pxHeight": t["pxHeight"],
                },
                "atlasIndex": e["atlasIndex"],
                "pixels": e["pixels"],
                "score": e["score"],
                "pxPerM": e["pxPerM"],
                "road": e.get("road"),
                "detector_flags": t["detector_flags"],
                "metrics": t["metrics"],
            }

    # All-tile compact metric table.
    tile_rows = []
    for t in tiles:
        e = t["entry"]
        tile_rows.append(
            {
                "index": t["index"],
                "fid": e["fid"],
                "edgeIndex": e["edgeIndex"],
                "atlasIndex": e["atlasIndex"],
                "stationId": e["stationId"],
                "captureDate": e["captureDate"],
                "corridor": e["corridor"],
                "isStreetFront": e["isStreetFront"],
                "widthM": e["widthM"],
                "heightM": e["heightM"],
                "pxWidth": t["pxWidth"],
                "pxHeight": t["pxHeight"],
                "pxPerM": e.get("pxPerM"),
                "score": e["score"],
                "metrics": t["metrics"],
                "detector_flags": t["detector_flags"],
            }
        )

    station_audit: dict[str, Any]
    wall_pool_info: dict[str, Any]
    if skip_station_audit:
        station_audit = {"skipped": True}
        wall_pool_info = {}
    else:
        t1 = time.time()
        wmap, wall_pool_info = build_candidate_walls_offline()
        station_audit = audit_flagged_wall_candidates(tiles, wmap)
        station_audit["elapsed_s"] = round(time.time() - t1, 1)
        repl_sheet = export_replacement_contact_sheet(station_audit)
        if repl_sheet:
            sheets["replacements_contact_sheet"] = repl_sheet

    report = {
        "audit": "wave4_tile_audit",
        "auditor": "W9-Compiler-IR-StreetFront-Auditor (Wave-4 Batch 1, Ordinal 3)",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "elapsed_s": round(time.time() - t0, 1),
        "inputs": {
            "manifest": {
                "path": str(MANIFEST_PATH.relative_to(REPO_ROOT)),
                "mtime": datetime.fromtimestamp(MANIFEST_PATH.stat().st_mtime, tz=timezone.utc).isoformat(),
                "size_bytes": MANIFEST_PATH.stat().st_size,
                "tiles": len(tiles),
                "atlases": len(manifest["atlases"]),
            },
            "atlases_dir": str(ATLAS_DIR),
            "crops_dir": str(CROPS_DIR),
            "contact_sheets": sheets,
        },
        "summary": {
            "tiles_decoded": len(tiles),
            "atlas_count": len(manifest["atlases"]),
            "unique_fids": len({t["entry"]["fid"] for t in tiles}),
            "unique_stations": len({t["entry"]["stationId"] for t in tiles}),
            "fresh_2021_07_tiles": sum(1 for t in tiles if str(t["entry"]["captureDate"]).startswith("202107")),
            "street_front_tiles": sum(1 for t in tiles if t["entry"]["isStreetFront"]),
            "non_street_front_tiles": sum(1 for t in tiles if not t["entry"]["isStreetFront"]),
            "qa_defect_tiles": len(QA_DEFECT_TILES),
            "extra_visual_defect_tiles": len(EXTRA_VISUAL_DEFECT_TILES),
            "shot_occlusion_tiles": len(SHOT_OCCLUSION_TILES),
            "decoded_nsharp_min": min(t["metrics"]["nsharp"] for t in tiles),
            "decoded_nsharp_median": round(float(np.median([t["metrics"]["nsharp"] for t in tiles])), 2),
            "decoded_max_dark": max(t["metrics"]["dark"] for t in tiles),
            "decoded_max_sky": max(t["metrics"]["sky"] for t in tiles),
            "decoded_max_foliage": max(t["metrics"]["foliage"] for t in tiles),
            "decoded_max_black_border": max(t["metrics"]["black_border_frac"] for t in tiles),
            "detector_mandatory_recall": detector_validation["mandatory_recall"],
            "detector_clean_reference_false_positives": detector_validation["clean_reference_false_positives"],
            "detector_clean_2021_false_positives": detector_validation["clean_2021_false_positives"],
            "detector_flagged_tile_count": len(detector_validation["detector_flagged_tile_indices"]),
            "detector_flagged_tile_indices": detector_validation["detector_flagged_tile_indices"],
            "low_res_gate_overall16_removes": low_px_impact["gate_overall_min16"]["removed_count"],
            "low_res_gate_combined_removes": low_px_impact["gate_combined_nonstreet_min20"]["removed_count"],
            "proposed_banned_walls": len(station_audit.get("proposed_banned_walls", [])),
            "proposed_banned_wall_stations": len(station_audit.get("proposed_banned_wall_stations", [])),
            "clean_station_replacements": len(station_audit.get("clean_station_replacements", [])),
        },
        "visual_audit_findings": {
            "method": (
                "Decoded all 302 atlas tiles, exported 302 labelled crops + 8 per-atlas labelled contact sheets "
                "(atlas_0..7_contact_sheet.jpg), plus suspicious_zoom_sheet, reference_good_sheet and extra_suspect_sheet; "
                "all were opened and inspected visually. Every flagged tile was cross-checked against QA-8/QA-5 reports."
            ),
            "contact_sheets_inspected": True,
            "per_atlas": {
                str(a): {
                    "tiles": sum(1 for t in tiles if int(t["entry"]["atlasIndex"]) == a),
                    "qa_defect_tiles": sorted(i for i in QA_DEFECT_TILES if int(by_idx[i]["entry"]["atlasIndex"]) == a),
                    "extra_visual_defect_tiles": sorted(i for i in EXTRA_VISUAL_DEFECT_TILES if int(by_idx[i]["entry"]["atlasIndex"]) == a),
                    "shot_occlusion_tiles": sorted(i for i in SHOT_OCCLUSION_TILES if int(by_idx[i]["entry"]["atlasIndex"]) == a),
                    "visual_notes": ATLAS_VISUAL_AUDIT_NOTES.get(a, ""),
                }
                for a in range(8)
            },
            "qa5_shot_occlusion_assessment": SHOT_OCCLUSION_VISUAL_NOTES,
            "genuine_clean_station_replacements": GENUINE_CLEAN_REPLACEMENTS,
        },
        "detector_validation": detector_validation,
        "flagged_tile_map": mapping,
        "low_px_resolution_gate_impact": low_px_impact,
        "station_replacement_audit": station_audit,
        "candidate_wall_pool": wall_pool_info,
        "tiles": tile_rows,
    }
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return report


def _print_summary(report: dict[str, Any]) -> None:
    s = report["summary"]
    print(
        f"[W9 wave4] decoded {s['tiles_decoded']} tiles / {s['atlas_count']} atlases; "
        f"QA defects mapped={s['qa_defect_tiles']}, extra visual={s['extra_visual_defect_tiles']}, "
        f"shot-occlusion={s['shot_occlusion_tiles']}"
    )
    print(
        f"[W9 wave4] decoded metrics: nsharp min={s['decoded_nsharp_min']} median={s['decoded_nsharp_median']}; "
        f"max dark={s['decoded_max_dark']} sky={s['decoded_max_sky']} foliage={s['decoded_max_foliage']} "
        f"black_border={s['decoded_max_black_border']}"
    )
    dv = report["detector_validation"]
    print(f"[W9 wave4] detector mandatory recall={dv['mandatory_recall']}; "
          f"clean-ref FP={dv['clean_reference_false_positives']}; clean-2021 FP={dv['clean_2021_false_positives']}")
    for r in dv["mandatory_targets"]:
        print(f"   mandatory tile {r['tile_index']:3d} {r['fid']} e{r['edgeIndex']}: detected={r['detected']} {r['flags']}")
    for k, cm in dv["confusion_matrices"].items():
        print(f"   confusion[{k}] TP={cm['tp']} FP={cm['fp']} FN={cm['fn']} TN={cm['tn']} "
              f"precision={cm['precision']} recall={cm['recall_on_visual_defect_set']}")
    lp = report["low_px_resolution_gate_impact"]
    for k, g in (("overall>=16", lp["gate_overall_min16"]), ("combined", lp["gate_combined_nonstreet_min20"])):
        print(f"[W9 wave4] low-px gate {k}: removes {g['removed_count']} tiles "
              f"(2021-07 -{g['fresh_2021_07_removed']}, street-front -{g['street_front_removed']}, non-street -{g['non_street_front_removed']}); "
              f"keeps {g['tiles_after']} tiles; projected weighted score {g['projected_overall_weighted_score']}")
    sa = report["station_replacement_audit"]
    if not sa.get("skipped"):
        print(f"[W9 wave4] station audit: {sa['flagged_wall_count']} walls; "
              f"proposed banned_walls={len(sa['proposed_banned_walls'])}, "
              f"banned_wall_stations={len(sa['proposed_banned_wall_stations'])}, "
              f"clean_station_replacements={len(sa['clean_station_replacements'])}")
        for w in sa["proposed_banned_walls"]:
            print(f"   BAN_WALL {w['fid']} e{w['edgeIndex']} (tile {w['tile_index']}): {w['reason'][:120]}")
        for w in sa["proposed_banned_wall_stations"]:
            print(f"   BAN_STATION {w['fid']} e{w['edgeIndex']} {w['stationId']} -> {w['replacement_station_id']} (tile {w['tile_index']})")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Wave-4 full 302-tile audit & decoded-pixel defect detectors")
    ap.add_argument("--report", type=Path, default=REPORT_PATH)
    ap.add_argument("--skip-station-audit", action="store_true")
    args = ap.parse_args(argv)
    report = run(report_path=args.report, skip_station_audit=args.skip_station_audit)
    _print_summary(report)
    print(f"[W9 wave4] report -> {args.report}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
