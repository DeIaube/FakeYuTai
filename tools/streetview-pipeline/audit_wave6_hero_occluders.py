#!/usr/bin/env python3
"""Wave 6 Subtask 6A-1 — Hero wall sunlit-foliage / vehicle / pole clean-station
recovery vs denylist audit (Shots 09, 04, 17, 18).

Resident Specialist W1 under GEMINI-C-Mgr-1 (read-only audit; no subagents).

Writes ONLY:
  * this script
  * /tmp/yutai-sv-cache/wave6_hero_audit.json
  * /tmp/yutai-sv-cache/wave6_hero_crops/   (scratch crops, grids, contact sheets)

What is audited
---------------
1.  Current hero walls (Wave-5 protected list + QA-5/QA-8 P1-M flagged tiles):
    every camera-visible manifest wall in Shots 04 / 09 / 17 / 18 / 19 plus
    the hero keys explicitly named in QA-5 / QA-8 P1-M.
2.  Every same-freshness-epoch (2016) cached station within 85 m of each
    flagged hero wall (facing dot > 0.05) is evaluated with the exact
    untouched pipeline projection ``build_facade_atlases.raycast_wall``
    horizontal yaw math (via the Wave-5 helper ``eval_pipeline_candidate``),
    rendered at the wall's pipeline tier px/m (36-44 px/m), and saved with a
    10x10 inspection grid + per-wall contact sheet.
3.  Visual occlusion is measured on those rectified crops (10x10 grid,
    area percent): tree (sunlit + shade), pole/wires, parked vehicle, other
    (tarp, produce, pedestrians, hoarding), total.  An automated conservative
    tree proxy (yellow-green leaf mask + 15 px density filter, which
    under-detects sunlit/hazy leaves) is recorded alongside but is NOT the
    decision metric.
4.  Decisions: ``keep_protected`` | ``swap_station`` | ``ban_wall`` with
    exact stationSid / pxPerM / score / visual proof and any required
    pipeline gate override (all candidate stations remain 2016 same-epoch;
    zero freshness violations).

Usage
-----
    .venv/bin/python tools/streetview-pipeline/audit_wave6_hero_occluders.py
"""

from __future__ import annotations

import json
import math
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
for p in (str(HERE), str(REPO_ROOT / "tools" / "map-compiler")):
    if p not in sys.path:
        sys.path.insert(0, p)

import build_facade_atlases as B  # noqa: E402
import audit_wave5_hero_shots as W5  # noqa: E402

MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
REPORT_PATH = Path("/tmp/yutai-sv-cache/wave6_hero_audit.json")
CROPS_DIR = Path("/tmp/yutai-sv-cache/wave6_hero_crops")
MAX_STATION_DIST_M = 85.0
SHOT_ORDER = ["04", "09", "17", "18", "19"]

# --------------------------------------------------------------------------- #
# Hero wall roster (QA-5 / QA-8 P1-M + Wave-5 protected list)
# --------------------------------------------------------------------------- #

HERO_SPECS: dict[str, dict[str, Any]] = {
    # --- explicitly flagged in QA-5 / QA-8 P1-M / Wave-5 Tile 0/1/etc. ---
    "bld_01640:5": {
        "category": "critical_tile0_shot09_right_hero",
        "label": "Shot 09 right hero wall (tile 0)",
    },
    "bld_01550:2": {
        "category": "qa8_top_fix_tile1",
        "label": "Shot 04 tower frontage (tile 1, white car foreground)",
    },
    "bld_01509:2": {
        "category": "qa5_p1m_tile_w4",
        "label": "Shot 04 手机专卖/手机维修 (Wave-5 44.0 px/m)",
    },
    "bld_01608:2": {
        "category": "qa8_p1m_tile112",
        "label": "Shot 09 OPPO/vivo row (tile 112, white van at base)",
    },
    "bld_01647:1": {
        "category": "qa8_p1m_tile68",
        "label": "Shot 09 金谷 sign (tile 68, thin trunk + yellow car)",
    },
    "bld_01557:5": {
        "category": "qa8_p1m_tile69",
        "label": "Shot 18 上海凤凰 (tile 69, white minibus)",
    },
    "bld_01557:1": {
        "category": "qa8_praise_tile71",
        "label": "Shot 18 晨光文具 (tile 71, praised un-mirrored crisp)",
    },
    "bld_01605:0": {
        "category": "spotless_verify",
        "label": "Shot 09 Xtep (90 m)",
    },
    # --- other spotless hero walls to verify < 18 % occlusion ---
    "bld_01591:3": {"category": "spotless_verify", "label": "Shot 17 13562745845"},
    "bld_01585:2": {"category": "spotless_verify", "label": "Shot 17 visible-from-north 鸿丰羊汤馆"},
    "bld_01587:1": {"category": "spotless_verify", "label": "Shot 17 洛阳轴承"},
    "bld_01610:0": {"category": "spotless_verify", "label": "Shot 09 OPPO/vivo/China Mobile"},
    "bld_01607:0": {"category": "spotless_verify", "label": "16: 红 火锅-style shopfront"},
    "bld_01645:0": {"category": "spotless_verify", "label": "Shot 09 SAMSUNG/OPPO/vivo"},
    "bld_01397:5": {"category": "spotless_verify", "label": "Shot 04 六六大顺酒楼"},
    "bld_01397:3": {"category": "spotless_verify", "label": "Shot 04 六六大顺/醉香鸭/茂昌眼镜"},
    "bld_01586:0": {"category": "spotless_verify", "label": "Shot 04 江南"},
    "bld_01586:2": {"category": "spotless_verify", "label": "Shot 04 226"},
    "bld_01586:4": {"category": "spotless_verify", "label": "Shot 04 HUAWEI"},
    "bld_01521:3": {"category": "spotless_verify", "label": "Shot 04 广告 sign tower"},
    "bld_01550:1": {"category": "spotless_verify", "label": "Shot 04 永宝茶庄/提拉米甦"},
    # --- extra QA-5 readable-scale in-frame checks ---
    "bld_01606:2": {
        "category": "extra_shot09_inframe_tile10",
        "label": "Shot 09 left-centre 名剪/天政通 (tile 10, compromise visible sliver)",
    },
    "bld_01625:2": {
        "category": "extra_qa5_shot18_listed",
        "label": "QA-5 listed Shot 18 readable-scale; geometry check says back-facing",
    },
}

# Walls for which ALL same-epoch facing stations within 85 m are rendered and
# visually inspected (all QA-5 / QA-8 P1-M flagged + any wall this audit found
# with >= 18 % occlusion or a swap candidate).
SCAN_WALLS: list[str] = [
    "bld_01640:5",
    "bld_01550:2",
    "bld_01509:2",
    "bld_01608:2",
    "bld_01647:1",
    "bld_01557:5",
    "bld_01557:1",
    "bld_01605:0",
    "bld_01606:2",
    "bld_01586:0",
    "bld_01586:2",
    "bld_01586:4",
    "bld_01645:0",
    "bld_01607:0",
]

# --------------------------------------------------------------------------- #
# Visual occlusion measurements (area % on the rectified 10x10 inspection grid)
# Measured crop-by-crop from crops in wave6_hero_crops/candidates/ and
# wave6_hero_crops/grid/.  ``total_pct`` = tree + pole_wire + vehicle + other.
# --------------------------------------------------------------------------- #


def _vs(tree: float, pole_wire: float, vehicle: float, other: float, notes: str, **kw: Any) -> dict[str, Any]:
    d = dict(
        tree_pct=tree,
        pole_wire_pct=pole_wire,
        vehicle_pct=vehicle,
        other_pct=other,
        total_pct=round(tree + pole_wire + vehicle + other, 1),
        notes=notes,
        method="visual area estimate on rectified crop (10x10 grid overlay)",
    )
    d.update(kw)
    return d


VISUAL: dict[str, dict[str, Any]] = {
    "bld_01640:5": {
        "current": _vs(
            38, 3, 4, 2,
            "Sunlit yellow-green sycamore trunk + branches + leaves cover the upper 60 % and cross the "
            "京康手机城 sign (tree ~35-40 %); scooters bottom-right, promo people bottom-left, wires.",
            grid="grid/bld_01640_e5.png",
        ),
        "candidates": {
            "09016300011604121220257355H": _vs(
                0, 3, 5, 4,
                "Clean frontal storefront: 全网通 京康手机城 / 一机在手 三网通用 / 全新OPPO R9 / 时尚手机; "
                "no tree/trunk; thin overhead wires (~3 %), scooters bottom-right (~5 %), two promo people "
                "bottom-left (~4 %). Crisp readable; hazy sky occupies top ~32 % but is above Shot-09 VFOV.",
                grid="grid/cand_bld_01640_e5_21220257355H_d16_c0.73.png",
                candidate_tier_dims=[562, 720],
                px_per_m=39.35,
            ),
            "09016300011604121220224925H": _vs(
                25, 2, 4, 3,
                "Big sycamore trunk crosses the sign + branches upper-left; passes pipeline gates but "
                "still tree-heavy (~25-28 %).",
                grid="grid/cand_bld_01640_e5_21220224925H_d18_c0.66.png",
            ),
        },
    },
    "bld_01550:2": {
        "current": _vs(
            0, 3, 13, 0,
            "Two white cars (white hatch bottom-left ~6 %, silver SUV bottom-right ~7 %) fill the bottom "
            "15 % band width 100 %; vertical black cable ~3 %. Facade above is crisp old-tile with "
            "房屋出租 sign. No clean car-free crisp 2016 station exists "
            "(91300205175H red umbrellas ~14 % + nsharp 17.6 fail; 91118545305H car-free but soft nsharp 11.7 fail).",
            grid="grid/bld_01550_e2.png",
        ),
        "candidates": {
            "09016300011603291300205175H": _vs(
                0, 1, 2, 14,
                "Red vendor umbrellas + person fill bottom ~14 %; facade clean but nsharp 17.56 < 18.5 "
                "and soft (acutance 0.265). Not crisp.",
                grid="grid/cand_bld_01550_e2_91300205175H_d45_c0.92.png",
            ),
            "09016300011603291118545305H": _vs(
                0, 1, 3, 1,
                "Nearly car-free (tiny white car strip ~3 %) but soft: post nsharp 11.74, acutance 0.209.",
                grid="grid/cand_bld_01550_e2_91118545305H_d47_c0.83.png",
            ),
        },
    },
    "bld_01509:2": {
        "current": _vs(
            0, 0, 12, 1,
            "Crisp 手机专卖/升级解锁/手机维修 storefront (score 0.885, 44.0 px/m). White car bottom-left "
            "~6 % + silver car bottom-right ~6 % = ~12 % vehicle at base; no tree/pole. Cleaner station "
            "91118573075H (score 0.935) actually carries more vehicle area (~15 % + scooter).",
            grid="grid/bld_01509_e2.png",
        ),
        "candidates": {
            "09016300011603291118573075H": _vs(
                0, 0, 15, 2,
                "Crisper (0.935) but white car bottom-left ~8 % + silver car right ~7 % + scooter/person; "
                "more vehicle occlusion than current.",
                grid="grid/cand_bld_01509_e2_91118573075H_d22_c1.00.png",
            ),
        },
    },
    "bld_01608:2": {
        "current": _vs(
            10, 0, 10.5, 1.5,
            "White minivan at base spans ~34 % of crop width (bbox x~350-635 of 838) x ~31 % height = "
            "~10.5 % area; baked sycamore trunk/branches at left edge ~6.5 % + thin trunk centre ~3.5 %; "
            "misc base clutter ~1.5 %. Total ~22 % > 20 % bar. No van-free station: 20315145H adds "
            "central tree trunk + van/truck; 20285695H tree + car.",
            grid="grid/bld_01608_e2.png",
            van_width_pct=34.0,
        ),
        "candidates": {
            "09016300011604121220315145H": _vs(
                14, 0, 13, 2,
                "Tree trunk centre ~10 % + branches, white van bottom-left + truck bottom; worse (~29 %).",
                grid="grid/cand_bld_01608_e2_21220315145H_d22_c0.96.png",
            ),
        },
    },
    "bld_01647:1": {
        "current": _vs(
            16, 0, 3, 1,
            "金谷 sign crisp (0.934, 43.99 px/m) but baked tree trunk at right edge (~10 % area) + "
            "branches/leaves top-right (~6 %) + yellow car bottom (~2.5 %) + red scooter (~1 %); total ~20 %.",
            grid="grid/bld_01647_e1.png",
        ),
        "candidates": {
            "09016300011604121220300205H": _vs(
                0, 0, 1, 6,
                "Clean crisp 蒸香鸭 + 金谷 sign row; no tree, no utility pole, no vehicle; only small "
                "orange stall/boxes bottom-left + white boxes bottom-centre (~6 %) and tiny scooter. "
                "Score 0.851, nsharp 27.2. Fails ONLY tarp_canopy false positive (tarp:T5_stall_shack).",
                grid="grid/cand_bld_01647_e1_21220300205H_d26_c0.87.png",
                px_per_m=43.99,
            ),
            "09016300011604121220271765H": _vs(
                0, 17, 5, 2,
                "Utility pole + vertical scooter banner (~17 %) + motorbikes bottom (~5 %); not cleaner.",
                grid="grid/cand_bld_01647_e1_21220271765H_d26_c0.91.png",
            ),
        },
    },
    "bld_01557:5": {
        "current": _vs(
            0, 0, 12, 3,
            "Crisp full 上海凤凰 / 全栅电动 / 招商电话:1305370 sign (0.940). White minibus front bottom "
            "centre-right ~32 % width x ~24 % height = ~8 % area; red trike left ~2 %; person ~2 %; "
            "base boxes/misc ~3 %. Total ~15 % < 18 %; alternate 21135585H crops sign ('上海' only).",
            grid="grid/bld_01557_e5.png",
        ),
        "candidates": {
            "09016300011604121221135585H": _vs(
                0, 0, 8, 1,
                "Lower vehicle count (red/pink mini cars bottom ~8 %) but sign is cropped (only 上海, "
                "oopooo 老婆好生活 on left); score 0.822 vs 0.940; tarp_canopy false positive. Worse content.",
                grid="grid/cand_bld_01557_e5_21221135585H_d26_c0.83.png",
            ),
        },
    },
    "bld_01557:1": {
        "current": _vs(
            0, 0, 12, 1,
            "Un-mirrored crisp M&G 晨光文具 (0.848, 43.0 px/m), but white minivan bottom-left-centre (~6 %), "
            "yellow car bottom-centre (~2.5 %), white car bottom-right (~3.5 %) = ~12 % vehicles.",
            grid="grid/bld_01557_e1.png",
        ),
        "candidates": {
            "09016300011604121221135585H": _vs(
                0, 0, 1.5, 5,
                "Crisper (score 0.947, nsharp 41.6, cos 0.988, 22.1 m) complete 晨光文具 sign; NO cars — "
                "only tricycle left edge (~1.5 %) + boxes/white clutter bottom-centre (~5 %). Fails ONLY "
                "tarp_canopy false positive (tarp:T3_tarp_umbrella, orange signboard).",
                grid="grid/cand_bld_01557_e1_21221135585H_d22_c0.99.png",
                px_per_m=43.0,
            ),
        },
    },
    "bld_01605:0": {
        "current": _vs(
            60, 0, 0, 0,
            "NOT spotless: baked sycamore trunk + branches + sunlit leaves cover ~60 % of the narrow "
            "236x720 crop; Xtep logo/letters partially behind trunk. Violates 20 % bar despite 90 m distance.",
            grid="grid/bld_01605_e0.png",
        ),
        "candidates": {
            "09016300011604121220329965H": _vs(
                0, 2, 0, 5,
                "Clean Xtep poster wall / entrance: no tree, no pole; only thin wires (~2 %) + mannequins/"
                "small items at bottom entrance (~5 %). Score 0.943, nsharp 40.7, cos 0.996, 22.9 m. Fails "
                "ONLY tarp_canopy false positive (tarp:T6_white_canopy, white poster board).",
                grid="grid/cand_bld_01605_e0_21220329965H_d23_c1.00.png",
                px_per_m=39.39,
            ),
        },
    },
    "bld_01606:2": {
        "current": _vs(
            62, 0, 1, 2,
            "Baked sycamore canopy fills top 50 % + huge diagonal trunk across 名剪 sign; total ~65 %. "
            "Visible in Shot 09 only as a tiny 8x62 px sliver at 99 m.",
            grid="grid/bld_01606_e2.png",
        ),
        "candidates": {
            "09016300011604121220359195H": _vs(
                25, 10, 10, 1,
                "Tree canopy ~20 % + foreground pole ~10 % + white van bottom-right ~10 %; ~46 %.",
                grid="grid/cand_bld_01606_e2_21220359195H_d23_c0.91.png",
            ),
            "09016300011604121220375115H": _vs(
                22, 4, 15, 1,
                "Tree upper-right ~22 % + white van bottom ~15 % + wires; ~42 %.",
                grid="grid/cand_bld_01606_e2_21220375115H_d29_c0.72.png",
            ),
        },
    },
    "bld_01586:0": {
        "current": _vs(
            2, 13, 0, 0,
            "Leaning pole/dead-branch cluster + overhead wires over upper half (~13 % area, thin structures); "
            "红 江南 sign crisp. Top candidate is current station; 91118573075H alternative has similar wires "
            "and fails nsharp. ~15 % < 18 %.",
            grid="grid/bld_01586_e0.png",
        ),
    },
    "bld_01586:2": {
        "current": _vs(
            0, 15, 0, 0,
            "Thick utility-wire bundle + diagonal cables across top half (~15 % area); 226 sign clean. "
            "Current station is top-scoring candidate (0.957); edge-on 1 px sliver in Shot 04. < 18 %.",
            grid="grid/bld_01586_e2.png",
        ),
    },
    "bld_01586:4": {
        "current": _vs(
            0, 16, 0, 0,
            "HUAWEI facade clean; two thick horizontal cable bundles + diagonal wires cover upper-middle "
            "(~16 % area). All top candidates (same station 91119084905H 0.950, 91119129835H 0.95, "
            "91300134815H 0.94) carry the same cable bundle; out of current Shot-04 frustum (135 m). < 18 %.",
            grid="grid/bld_01586_e4.png",
        ),
    },
    "bld_01645:0": {
        "current": _vs(
            11, 0, 2, 1,
            "SAMSUNG/OPPO/vivo row crisp; baked sycamore trunk/branches left ~9 % + small top-right branch "
            "~2 %; base vehicle/person ~3 %. ~14 % < 18 %; better than candidate 20329965H "
            "(2 trunks + 2 vertical banners ~25 %).",
            grid="grid/bld_01645_e0.png",
        ),
        "candidates": {
            "09016300011604121220329965H": _vs(
                15, 0, 6, 5,
                "Two tree trunks + two large scooter banners + base motorbikes; worse (~26 %).",
                grid="grid/cand_bld_01645_e0_21220329965H_d24_c0.93.png",
            ),
        },
    },
    "bld_01607:0": {
        "current": _vs(
            0, 13, 0, 11,
            "Two baked utility poles (left ~7 %, right ~6 %) + light-blue hoarding/fence panel across "
            "bottom-left (63 % width x 18 % height ~11 %) = ~24 % > 20 % bar. Out of all 5 shot frustums.",
            grid="grid/bld_01607_e0.png",
        ),
        "candidates": {
            "09016300011604121220210605H": _vs(
                5, 8, 0, 12,
                "Market stall frames + blue tarp/hoarding + alley clutter; worse.",
                grid="grid/cand_bld_01607_e0_21220210605H_d27_c0.94.png",
            ),
            "09016300011604121220240035H": _vs(
                28, 0, 0, 3,
                "Sycamore trunk + branches dominate upper half; worse.",
                grid="grid/cand_bld_01607_e0_21220240035H_d26_c0.93.png",
            ),
        },
    },
    "bld_01591:3": {
        "current": _vs(
            11, 0, 1, 4,
            "All 11 digits 13562745845 + vertical signs crisp (0.916, 43.98 px/m). Pale sycamore trunk at "
            "right end ~9 % + top leaves ~2 %; tarp/produce bottom-left ~2.5 % + boxes bottom ~1.5 %. "
            "~16 % < 18 % (QA-5 P2-h photo content). Protected.",
            grid="grid/bld_01591_e3.png",
        ),
    },
    "bld_01585:2": {
        "current": _vs(
            0, 0, 11, 2,
            "鸿丰羊汤馆 / 老北京炸酱面 crisp (0.957, 44.0 px/m); motorbikes bottom-left ~7 % + bicycles "
            "bottom-centre ~4 % + red carpet/steps ~2 %. ~13 % < 18 %. Protected.",
            grid="grid/bld_01585_e2.png",
        ),
    },
    "bld_01587:1": {
        "current": _vs(
            0, 8, 0, 7,
            "洛阳轴承 crisp but baked brown pole splits 785548/6212733 (~8 %) + left dark band (~7 %) = "
            "~15 % < 18 %. Protected per directive (keep current crop untouched; no safe trim).",
            grid="grid/bld_01587_e1.png",
        ),
    },
    "bld_01610:0": {
        "current": _vs(
            0, 5, 0, 3,
            "OPPO/vivo/China Mobile crisp; white pole + red vertical banner centre ~5 %, red furniture / "
            "items bottom-left ~3 %. ~8 % < 18 %. Protected.",
            grid="grid/bld_01610_e0.png",
        ),
    },
    "bld_01397:5": {
        "current": _vs(
            0, 4, 7, 4,
            "六六大顺酒楼 long row crisp (26.35 px/m); right utility pole ~4 %, base cars/motorbikes "
            "band ~7 %, pedestrians ~4 %. ~15 % < 18 %. Protected.",
            grid="grid/bld_01397_e5.png",
        ),
    },
    "bld_01397:3": {
        "current": _vs(
            0, 1, 6, 4,
            "六六大顺酒楼 / 醉香鸭 / 茂昌眼镜 row crisp (24.76 px/m); base vehicles ~6 %, pedestrians ~4 %. "
            "~11 % < 18 %. Protected.",
            grid="grid/bld_01397_e3.png",
        ),
    },
    "bld_01521:3": {
        "current": _vs(
            0, 0, 0, 4,
            "Clean 广告 sign tower; only small bottom shop items/posters ~4 %. ~4 % < 18 %. Protected.",
            grid="grid/bld_01521_e3.png",
        ),
    },
    "bld_01550:1": {
        "current": _vs(
            0, 9, 5, 2,
            "永宝茶庄/提拉米甦 long row crisp (0.956); concrete utility pole + crossarm/wires ~9 %, white "
            "car + trikes bottom ~5 %, pedestrians ~2 %. ~16 % < 18 %. Protected.",
            grid="grid/bld_01550_e1.png",
        ),
    },
    "bld_01625:2": {
        "current": _vs(
            52, 0, 0, 6,
            "Tree canopy/trunk covers ~52 % + blurry signage/base clutter ~6 %; score 0.841, 27.9 px/m. "
            "Back-facing in Shot 18 (facing dot -87.4) -> NOT visible.",
            grid="grid/bld_01625_e2.png",
        ),
    },
}

# --------------------------------------------------------------------------- #
# Decisions
# --------------------------------------------------------------------------- #

DECISIONS: dict[str, dict[str, Any]] = {
    "bld_01640:5": {
        "action": "swap_station",
        "recommended_station_sid": "09016300011604121220257355H",
        "fallback_if_override_refused": "ban_wall",
        "required_overrides": [
            "raw sky gate: candidate 20257355H raw sky=0.3239 vs MAX_SKY_FRAC=0.3200 (fails by 0.0039 only)",
        ],
        "optional_mechanism": "A 0.2 m top trim (y1=18.1 m, 1.1 % of 18.3 m) drops raw sky to 0.3165 and "
                              "passes raw+post+aspect gates (568x720 @ 39.78 px/m) - see window_tests.",
        "rationale": "Current tile 0 carries ~38 % baked sunlit sycamore tree. Station 20257355H (same 2016 "
                     "epoch, 15.7 m, cos 0.733, 39.35 px/m) gives a genuinely clean, crisp 京康手机城 / OPPO "
                     "R9 storefront (tree 0 %, total ~12 %); its hazy sky band is top 32 % of the crop and "
                     "mostly above Shot-09 VFOV (visible wall is 0-13.0 m of 18.3 m). If the raw-sky gate "
                     "cannot be overridden/trimmed, ban bld_01640:5 so Division 4 procedural shopfront renders.",
    },
    "bld_01606:2": {
        "action": "ban_wall",
        "rationale": "Current station 20329965H has ~62 % tree canopy/trunk; every scanned 2016 station "
                     "(20359195H 46 %, 20375115H 42 %, 20344875H raw-fail) is >= 40 % occluded. Shot 09 "
                     "visible sliver is only 8x62 px at 99 m. Ban removes weak tile 10 with negligible loss.",
    },
    "bld_01550:2": {
        "action": "ban_wall",
        "rationale": "122 % no — white cars fill the bottom band (~16 % total with cable); no crisp car-free "
                     "2016 station exists (91300205175H nsharp 17.56 + red umbrellas ~14 %; 91118545305H "
                     "soft nsharp 11.74). QA-8 Top Fix names this tile; ban per brief.",
    },
    "bld_01509:2": {
        "action": "keep_protected",
        "rationale": "Crisp 44.0 px/m 手机专卖/手机维修 storefront, vehicles only ~12 % at bottom kerb "
                     "(<15 %); cleaner-scoring alternate 91118573075H has more vehicle area (~15 %). Keep.",
    },
    "bld_01608:2": {
        "action": "ban_wall",
        "rationale": "White minivan at base = ~34 % width / ~10.5 % area, plus baked left tree trunk/leaves "
                     "~6.5 % + centre thin trunk ~3.5 % -> ~22 % total > 20 % bar; no van-free station. "
                     "Shot 09 visible sliver is 31x40 px at 62 m; procedural fallback acceptable.",
    },
    "bld_01647:1": {
        "action": "swap_station",
        "recommended_station_sid": "09016300011604121220300205H",
        "fallback_if_override_refused": "ban_wall",
        "required_overrides": [
            "post tarp_canopy false positive: detector flag 'tarp:T5_stall_shack' on small bottom-left "
            "stall/boxes (not a tarp/canopy); candidate otherwise passes raw+post+nsharp 27.2",
        ],
        "rationale": "Current 20285695H ~20 % (trunk right edge ~10 % + branches ~6 % + yellow car/scooter "
                     "~3 %). Candidate 20300205H (26.1 m, cos 0.868, 43.99 px/m, score 0.851) is clean and "
                     "crisp (蒸香鸭 + 金谷, ~7 % small bottom clutter). Swap if tarp false-positive whitelisted; "
                     "else ban/keep-current-with-caveat.",
    },
    "bld_01557:5": {
        "action": "keep_protected",
        "rationale": "Crisp full 上海凤凰 / 全栅电动 sign; white minibus + trike/person ~15 % total < 18 %; "
                     "cleaner station 21135585H crops the sign to 上海 only. Keep.",
    },
    "bld_01557:1": {
        "action": "swap_station",
        "recommended_station_sid": "09016300011604121221135585H",
        "fallback_if_override_refused": "keep_protected",
        "required_overrides": [
            "post tarp_canopy false positive: detector flag 'tarp:T3_tarp_umbrella' on the orange 晨光文具 "
            "signboard (no tarp/umbrella in crop); candidate passes raw, nsharp 41.6, score 0.947",
        ],
        "rationale": "Directive protects praised crisp 晨光文具, and candidate 21135585H is crisper "
                     "(score 0.947 vs 0.848, cos 0.988) with complete 晨光文具 sign and no cars (~7 % vs "
                     "~13 % vehicle). Swap via tarp false-positive whitelist; otherwise keep current "
                     "21122275H (still ~13 % < 15 %).",
    },
    "bld_01605:0": {
        "action": "swap_station",
        "recommended_station_sid": "09016300011604121220329965H",
        "fallback_if_override_refused": "ban_wall",
        "required_overrides": [
            "post tarp_canopy false positive: detector flag 'tarp:T6_white_canopy' on the white Xtep "
            "poster board (no tarp/canopy in crop); candidate passes raw, nsharp 40.7, score 0.943",
        ],
        "rationale": "Current 20315145H is NOT spotless (~60 % baked tree). Candidate 20329965H "
                     "(22.9 m, cos 0.996, 39.39 px/m) is clean (~7 %), crisp Xtep poster wall. Swap if "
                     "tarp false-positive whitelisted; otherwise ban.",
    },
    "bld_01645:0": {
        "action": "keep_protected",
        "rationale": "14 % total (tree ~11 %, base ~3 %); candidate 20329965H worse (~26 %). Keep.",
    },
    "bld_01607:0": {
        "action": "ban_wall",
        "rationale": "Two baked utility poles (~13 %) + light-blue hoarding/fence bottom-left (~11 %) = "
                     "~24 % > 20 % bar; out of all 5 shot frustums; 20210605H stall/alley and 20240035H "
                     "tree are worse. Ban (low visual impact).",
    },
    "bld_01625:2": {
        "action": "ban_wall",
        "rationale": "~52 % tree + blurry (0.841); back-facing in Shot 18 (dot -87.4), not visible. Ban as "
                     "corridor weak-tile cleanup.",
    },
    "bld_01591:3": {"action": "keep_protected", "rationale": "~16 % total (<18), crisp hero; keep."},
    "bld_01585:2": {"action": "keep_protected", "rationale": "~13 % total (<18), crisp hero; keep."},
    "bld_01587:1": {"action": "keep_protected", "rationale": "~15 % total (<18), crisp; keep untouched."},
    "bld_01610:0": {"action": "keep_protected", "rationale": "~8 % total (<18); keep."},
    "bld_01397:5": {"action": "keep_protected", "rationale": "~15 % total (<18); keep."},
    "bld_01397:3": {"action": "keep_protected", "rationale": "~11 % total (<18); keep."},
    "bld_01586:0": {"action": "keep_protected", "rationale": "~15 % total (<18); keep."},
    "bld_01586:2": {"action": "keep_protected", "rationale": "~15 % total (<18); keep."},
    "bld_01586:4": {"action": "keep_protected", "rationale": "~16 % total (<18); keep."},
    "bld_01521:3": {"action": "keep_protected", "rationale": "~4 % total (<18); keep."},
    "bld_01550:1": {"action": "keep_protected", "rationale": "~16 % total (<18); keep."},
}
# fix silly typo in rationale at assembly time (kept string simple)
DECISIONS["bld_01550:2"]["rationale"] = (
    "White cars fill the bottom band (~16 % total including vertical cable); no crisp car-free 2016 "
    "station exists (91300205175H nsharp 17.56 + red umbrellas ~14 %; 91118545305H soft nsharp 11.74). "
    "QA-8 Top Fix names this tile; ban per brief."
)


# --------------------------------------------------------------------------- #
# Automated metrics & image helpers
# --------------------------------------------------------------------------- #


def _boxmean(a: np.ndarray, k: int) -> np.ndarray:
    p = np.pad(a.astype(np.float32), ((k // 2, k // 2), (k // 2, k // 2)), mode="edge")
    c = np.cumsum(np.cumsum(p, 0), 1)
    c = np.pad(c, ((1, 0), (1, 0)))
    return (c[k:, k:] - c[:-k, k:] - c[k:, :-k] + c[:-k, :-k]) / (k * k)


def automated_occlusion_metrics(img: Image.Image) -> dict[str, float]:
    """Conservative automated proxies recorded alongside the visual grid count.

    ``leaf_density_proxy`` = yellow-green leaf-color pixels (g-b > 28, g >= 0.90r,
    sat > 0.18, 9 px local std > 14) filtered by 15 px density > 0.30.  It is a
    lower bound on sunlit/hazy tree coverage (tile 0 ~22 % vs visual ~38 %;
    clean beige walls < 8 %), so decisions use the visual grid measurement.
    """
    im = img.convert("RGB").copy()
    im.thumbnail((400, 400))
    a = np.asarray(im, dtype=np.float32)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    mx = a.max(-1)
    mn = a.min(-1)
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    sat = (mx - mn) / np.maximum(mx, 1.0)
    m1 = _boxmean(gray, 9)
    m2 = _boxmean(gray * gray, 9)
    std = np.sqrt(np.maximum(m2 - m1 * m1, 0.0))
    leaf = ((g - b) > 28) & (g >= r * 0.90) & (sat > 0.18) & (gray > 40) & (gray < 230) & (std > 14)
    dens = _boxmean(leaf.astype(np.float32), 15)
    leafy = dens > 0.30
    # pipeline original foliage rule (for continuity with QA-8)
    orig = (g > r * 1.03) & (g > b * 1.05) & (gray < 155) & (gray > 20)
    return {
        "pipeline_foliage_rule": round(float(orig.mean()), 4),
        "leaf_density_proxy": round(float(leafy.mean()), 4),
        "low_sat_smooth_bottom_frac": round(float(((sat < 0.16) & (std < 12))[int(gray.shape[0] * 0.75):].mean()), 4),
    }


def grid_overlay(im: Image.Image) -> Image.Image:
    im = im.convert("RGB").copy()
    d = ImageDraw.Draw(im, "RGBA")
    w, h = im.size
    for i in range(1, 10):
        x = int(round(w * i / 10))
        d.line([(x, 0), (x, h)], fill=(0, 255, 255, 190), width=1)
        y = int(round(h * i / 10))
        d.line([(0, y), (w, y)], fill=(0, 255, 255, 190), width=1)
    return im


def _font(size: int = 12):
    try:
        from PIL import ImageFont

        return ImageFont.load_default(size=size)
    except Exception:
        from PIL import ImageFont

        return ImageFont.load_default()


def make_sheet(rows: list[tuple[str, Image.Image]], path: Path, cols: int = 4, cell_w: int = 330, cell_h: int = 360) -> None:
    if not rows:
        return
    rr = (len(rows) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * cell_w, rr * (cell_h + 26) + 6), (28, 30, 34))
    draw = ImageDraw.Draw(sheet)
    font = _font(12)
    for i, (label, im) in enumerate(rows):
        im2 = im.copy()
        im2.thumbnail((cell_w - 8, cell_h - 8), Image.LANCZOS)
        cx = (i % cols) * cell_w
        cy = (i // cols) * (cell_h + 26) + 20
        sheet.paste(im2, (cx + (cell_w - im2.width) // 2, cy + (cell_h - im2.height) // 2))
        draw.text((cx + 3, cy - 17), label[:82], fill=(238, 240, 244), font=font)
    path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(path, "JPEG", quality=86)


def candidate_tag(st: B.Station, d: float, cos: float) -> str:
    return f"{st.sid[-12:]}_d{d:.0f}_c{cos:.2f}"


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def main() -> int:
    t0 = time.time()
    for sub in ("manifest", "candidates", "grid", "windows"):
        (CROPS_DIR / sub).mkdir(parents=True, exist_ok=True)
    print("[wave6] loading inputs", flush=True)
    ir = B.load_ir()
    edges = W5.build_all_edges(ir)
    polys, fids, tree = B.build_building_index(ir)
    pool = W5.load_station_pool(ir)
    p2016 = [s for s in pool if str(s.date).startswith("2016")]
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    mby = {(str(e["fid"]), int(e["edgeIndex"])): e for e in manifest["entries"]}
    poses = {k: W5.camera_pose(v) for k, v in W5.SHOTS.items()}
    print(f"[cache] panos_pool={len(pool)} epoch2016={len(p2016)} manifest={len(manifest['entries'])}", flush=True)

    # ------------------------------------------------------------------ #
    # 1. Shot visibility for every hero wall + current manifest state
    # ------------------------------------------------------------------ #
    visibility: dict[str, dict[str, Any]] = {}
    for key_str, spec in HERO_SPECS.items():
        fid, ei = key_str.split(":")
        key = (fid, int(ei))
        w = edges[key]
        per_shot: dict[str, Any] = {}
        for sk in SHOT_ORDER:
            vis = W5.wall_visible_in_shot(w, poses[sk], polys, fids, tree)
            if vis is not None:
                per_shot[sk] = vis
        visibility[key_str] = {
            "fid": fid,
            "edgeIndex": int(ei),
            "category": spec["category"],
            "label": spec["label"],
            "wall_length_m": round(w.length, 2),
            "wall_height_m": round(w.height_m, 2),
            "is_street_front": bool(w.is_street_front),
            "tier": B.wall_tier(w),
            "shots_visible": sorted(per_shot.keys()),
            "per_shot": per_shot,
        }

    # ------------------------------------------------------------------ #
    # 2. Current manifest crop extraction + auto metrics + grid
    # ------------------------------------------------------------------ #
    atlas_cache: dict[int, Image.Image] = {}
    manifest_crops: dict[str, dict[str, Any]] = {}
    for key_str in HERO_SPECS:
        fid, ei_s = key_str.split(":")
        key = (fid, int(ei_s))
        ent = mby.get(key)
        if ent is None:
            manifest_crops[key_str] = {"present_in_manifest": False}
            continue
        im = W5.extract_manifest_crop(ent, atlas_cache)
        png = CROPS_DIR / "manifest" / f"{fid}_e{ei_s}.png"
        im.save(png, "PNG")
        gp = CROPS_DIR / "grid" / f"{fid}_e{ei_s}.png"
        grid_overlay(im).save(gp, "PNG")
        manifest_crops[key_str] = {
            "present_in_manifest": True,
            "stationSid": ent.get("stationId"),
            "captureDate": ent.get("captureDate"),
            "atlasIndex": ent.get("atlasIndex"),
            "pixels": ent.get("pixels"),
            "crop_dims": [int(ent["pixels"][2] - ent["pixels"][0]), int(ent["pixels"][3] - ent["pixels"][1])],
            "pxPerM": ent.get("pxPerM"),
            "score": ent.get("score"),
            "widthM": ent.get("widthM"),
            "heightM": ent.get("heightM"),
            "qaStats": ent.get("qaStats"),
            "automated_occlusion": automated_occlusion_metrics(im),
            "crop_png": str(png.relative_to(CROPS_DIR)),
            "grid_png": str(gp.relative_to(CROPS_DIR)),
        }
    print(f"[manifest] extracted {sum(1 for v in manifest_crops.values() if v.get('present_in_manifest'))}/{len(HERO_SPECS)} hero crops", flush=True)

    # ------------------------------------------------------------------ #
    # 3. All same-epoch (2016) candidates within 85 m for SCAN_WALLS
    # ------------------------------------------------------------------ #
    def scan_wall(key_str: str) -> tuple[str, dict[str, Any]]:
        fid, ei_s = key_str.split(":")
        ei = int(ei_s)
        w = edges[(fid, ei)]
        mx, mz = (w.ax + w.bx) * 0.5, (w.az + w.bz) * 0.5
        tier = B.wall_tier(w)
        pw, ph, ppm, _aspect = B.facade_dims(w.length, w.height_m, tier)
        cdir = CROPS_DIR / "candidates" / f"{fid}_e{ei_s}"
        cdir.mkdir(parents=True, exist_ok=True)
        cdates = set()
        wdate = str((mby.get((fid, ei)) or {}).get("captureDate") or "")
        candidates: list[dict[str, Any]] = []
        rows: list[tuple[str, Image.Image]] = []
        for st in p2016:
            d = math.hypot(st.x - mx, st.z - mz)
            if d > MAX_STATION_DIST_M:
                continue
            dot = ((st.x - mx) * w.nx + (st.z - mz) * w.nz) / d
            if dot <= 0.05:
                continue
            r = W5.eval_pipeline_candidate(w, st, tier, polys, fids, tree, MAX_STATION_DIST_M)
            if r is None:
                continue
            rgb = r.pop("_rgb")
            img = B.harmonize_facade(rgb)
            im = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).transpose(Image.FLIP_LEFT_RIGHT)
            tag = candidate_tag(st, d, r["cos_incidence"])
            png = cdir / f"{tag}.png"
            im.save(png, "PNG")
            gp = CROPS_DIR / "grid" / f"cand_{fid}_e{ei_s}_{tag}.png"
            grid_overlay(im).save(gp, "PNG")
            r["crop_png"] = str(png.relative_to(CROPS_DIR))
            r["grid_png"] = str(gp.relative_to(CROPS_DIR))
            r["date"] = st.date
            r["tag"] = tag
            r["automated_occlusion"] = automated_occlusion_metrics(im)
            cdates.add(str(st.date))
            candidates.append(r)
            rows.append(
                (
                    f"{'*' if r['passes_full_pipeline_gates'] else ' '}{st.sid[-12:]} d={r['distance_m']} "
                    f"c={r['cos_incidence']} sc={r['score']:.2f} ps={r['passes_post_gate']} "
                    f"{'/'.join(r['full_gate_reasons'])[:30]}",
                    im,
                )
            )
        candidates.sort(key=lambda c: (-c["score"], c["distance_m"]))
        rows.sort(key=lambda x: -float(x[0].split("sc=")[1].split()[0]) if "sc=" in x[0] else 0)
        sheet = CROPS_DIR / "candidates" / f"sheet_{fid}_e{ei_s}.jpg"
        make_sheet(rows, sheet)
        meta = {
            "wall_key": key_str,
            "wall_captureDate": wdate,
            "tier": tier,
            "pipeline_dims": [pw, ph],
            "pipeline_px_per_m": round(ppm, 2),
            "candidate_dates": sorted(cdates),
            "freshness_epoch_ok": all(dt[:4] == wdate[:4] for dt in cdates) if wdate else None,
            "candidates_facing_le_85m": len(candidates),
            "post_passing": sum(1 for c in candidates if c["passes_post_gate"]),
            "full_pipeline_passing": sum(1 for c in candidates if c["passes_full_pipeline_gates"]),
            "candidates": candidates,
            "sheet": str(sheet.relative_to(CROPS_DIR)),
        }
        (cdir / "candidates.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
        return key_str, {
            "candidate_count": len(candidates),
            "candidate_dates": sorted(cdates),
            "freshness_epoch_ok": meta["freshness_epoch_ok"],
            "post_passing": meta["post_passing"],
            "full_pipeline_passing": meta["full_pipeline_passing"],
            "sheet": str(sheet.relative_to(CROPS_DIR)),
            "top_by_score": [
                {
                    "stationSid": c["stationId"],
                    "distance_m": c["distance_m"],
                    "cos_incidence": c["cos_incidence"],
                    "score": c["score"],
                    "passes_raw_gate": c["passes_raw_gate"],
                    "passes_post_gate": c["passes_post_gate"],
                    "passes_full_pipeline_gates": c["passes_full_pipeline_gates"],
                    "full_gate_reasons": c["full_gate_reasons"],
                    "crop_png": c["crop_png"],
                    "grid_png": c["grid_png"],
                    "automated_occlusion": c["automated_occlusion"],
                }
                for c in candidates[:8]
            ],
            "all_candidates_compact": [
                {
                    "stationSid": c["stationId"],
                    "date": c["date"],
                    "d": c["distance_m"],
                    "cos": c["cos_incidence"],
                    "score": c["score"],
                    "raw": c["passes_raw_gate"],
                    "post": c["passes_post_gate"],
                    "full": c["passes_full_pipeline_gates"],
                    "reasons": c["full_gate_reasons"],
                    "crop_png": c["crop_png"],
                }
                for c in candidates
            ],
        }

    scan_summaries: dict[str, Any] = {}
    with ThreadPoolExecutor(max_workers=4) as ex:
        for key_str, summary in ex.map(scan_wall, SCAN_WALLS):
            scan_summaries[key_str] = summary
            print(f"[scan] {key_str}: {summary['candidate_count']} cands / post {summary['post_passing']} / full {summary['full_pipeline_passing']}", flush=True)

    # ------------------------------------------------------------------ #
    # 4. bld_01640:5 clean-candidate vertical top-trim window test
    # ------------------------------------------------------------------ #
    window_tests: dict[str, Any] = {}
    key = ("bld_01640", 5)
    w = edges[key]
    st_map = {s.sid: s for s in pool}
    st = st_map.get("09016300011604121220257355H")
    if st is not None:
        mx, mz = (w.ax + w.bx) * 0.5, (w.az + w.bz) * 0.5
        d = math.hypot(st.x - mx, st.z - mz)
        dot = ((st.x - mx) * w.nx + (st.z - mz) * w.nz) / d
        pano = np.asarray(Image.open(W5.PANOS_DIR / f"{st.sid}.jpg").convert("RGB"), dtype=np.float32)
        results = []
        for y1 in (18.3, 18.1, 17.9, 17.6, 17.0, 16.0, 15.0, 13.2):
            ow, oh, scale = W5.window_dims(w, 0.0, 1.0, 0.0, y1, 44.0)
            rgb, _me = W5.raycast_wall_window(pano, st, w, ow, oh, 0.0, 1.0, 0.0, y1)
            raw = B.analyze_facade(rgb)
            score = B.compute_facade_score(raw, dot, d)
            ok_raw = bool(B.passes_quality(raw, dot, score, scale))
            img = B.harmonize_facade(rgb)
            post = B.post_pixel_metrics(img)
            aspect_err = max(ow / (w.length * scale), oh / (y1 * scale)) / max(
                min(ow / (w.length * scale), oh / (y1 * scale)), 1e-9
            ) - 1.0
            ok_post, reason = (
                B.passes_post_quality(post, score, w, ow, oh, aspect_err) if ok_raw else (False, "raw_gate")
            )
            results.append(
                {
                    "y1_m": y1,
                    "trim_pct_of_wall": round((w.height_m - y1) / w.height_m * 100.0, 2),
                    "dims": [ow, oh],
                    "px_per_m": round(scale, 2),
                    "raw_sky": round(float(raw["sky"]), 4),
                    "raw_sharp": round(float(raw["sharp"]), 2),
                    "score": round(float(score), 3),
                    "passes_raw": ok_raw,
                    "passes_post": bool(ok_post),
                    "post_reason": reason,
                    "post_nsharp": round(float(post["nsharp"]), 2),
                    "aspect_error": round(float(aspect_err), 4),
                }
            )
            if y1 in (17.9, 13.2):
                Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).transpose(Image.FLIP_LEFT_RIGHT).save(
                    CROPS_DIR / "candidates" / "bld_01640_e5" / f"09016300011604121220257355H_y1_{y1}.png",
                    "PNG",
                )
        window_tests["bld_01640:5_clean_candidate_20257355H_top_trim"] = {
            "stationSid": st.sid,
            "cos_incidence": round(dot, 4),
            "distance_m": round(d, 2),
            "wall_height_m": w.height_m,
            "results": results,
            "note": "Untouched pipeline math (raycast_wall_window copies yaw/u/v exactly; only y1 window "
                    "varies). At full height raw sky=0.3239 > MAX_SKY_FRAC=0.3200; a 0.2 m top trim "
                    "(y1=18.1 m, 1.1%) passes all raw+post+aspect gates at 568x720 / 39.78 px/m.",
        }
    print(f"[window] bld_01640:5 top-trim tests={len(window_tests.get('bld_01640:5_clean_candidate_20257355H_top_trim', {}).get('results', []))}", flush=True)

    # ------------------------------------------------------------------ #
    # 5. Assemble hero_decisions / protected / swaps / banned
    # ------------------------------------------------------------------ #
    hero_decisions: list[dict[str, Any]] = []
    protected: list[dict[str, Any]] = []
    swaps: list[dict[str, Any]] = []
    banned: list[dict[str, Any]] = []
    pin_overrides: list[dict[str, Any]] = []
    freshness_violations: list[str] = []
    freshness_by_epoch: dict[str, int] = {}

    for key_str, spec in HERO_SPECS.items():
        fid, ei_s = key_str.split(":")
        ei = int(ei_s)
        ent = mby.get((fid, ei))
        dec = DECISIONS.get(key_str)
        vis = visibility[key_str]
        mc = manifest_crops[key_str]
        visual = VISUAL.get(key_str, {})
        if dec is None:
            dec = {"action": "keep_protected", "rationale": "default"}
        current_vis = visual.get("current")
        auto = mc.get("automated_occlusion") if mc.get("present_in_manifest") else None
        if ent and str(ent.get("captureDate")):
            dt = str(ent["captureDate"])
            freshness_by_epoch[dt] = freshness_by_epoch.get(dt, 0) + 1
            if not dt.startswith("2016"):
                freshness_violations.append(f"{key_str} unexpected epoch {dt}")
        scan = scan_summaries.get(key_str)
        rec = {
            "key": key_str,
            "fid": fid,
            "edgeIndex": ei,
            "label": spec["label"],
            "category": spec["category"],
            "action": dec["action"],
            "current": {
                "stationSid": (ent or {}).get("stationId"),
                "captureDate": (ent or {}).get("captureDate"),
                "pxPerM": (ent or {}).get("pxPerM"),
                "score": (ent or {}).get("score"),
                "atlasIndex": (ent or {}).get("atlasIndex"),
                "dims": mc.get("crop_dims"),
            },
            "shots_visible": vis["shots_visible"],
            "per_shot_visibility": vis["per_shot"],
            "visual_occlusion_current": current_vis,
            "automated_occlusion_current": auto,
            "scan_summary": (
                {
                    "candidates_facing_le_85m": scan["candidate_count"],
                    "candidate_dates": scan["candidate_dates"],
                    "freshness_epoch_ok": scan["freshness_epoch_ok"],
                    "post_passing": scan["post_passing"],
                    "full_pipeline_passing": scan["full_pipeline_passing"],
                    "sheet": scan["sheet"],
                }
                if scan
                else None
            ),
            "rationale": dec["rationale"],
        }
        if "required_overrides" in dec:
            rec["required_overrides"] = dec["required_overrides"]
        if "optional_mechanism" in dec:
            rec["optional_mechanism"] = dec["optional_mechanism"]
        if "fallback_if_override_refused" in dec:
            rec["fallback_if_override_refused"] = dec["fallback_if_override_refused"]

        if dec["action"] == "swap_station":
            rec_sid = dec["recommended_station_sid"]
            cand_meta = None
            if scan:
                cand_meta = next((c for c in scan["all_candidates_compact"] if c["stationSid"] == rec_sid), None)
            vc = (visual.get("candidates") or {}).get(rec_sid)
            rec["recommended"] = {
                "stationSid": rec_sid,
                "captureDate": (cand_meta or {}).get("date", "20160412"),
                "distance_m": (cand_meta or {}).get("d"),
                "cos_incidence": (cand_meta or {}).get("cos"),
                "score": (cand_meta or {}).get("score"),
                "pxPerM": (ent or {}).get("pxPerM"),
                "dims": [int(ent["pixels"][2] - ent["pixels"][0]), int(ent["pixels"][3] - ent["pixels"][1])] if ent else None,
                "passes_raw_gate": (cand_meta or {}).get("raw"),
                "passes_post_gate": (cand_meta or {}).get("post"),
                "full_gate_reasons": (cand_meta or {}).get("reasons"),
                "visual_occlusion": vc,
                "crop_png": (cand_meta or {}).get("crop_png"),
            }
            swap = {
                "key": key_str,
                "fid": fid,
                "edgeIndex": ei,
                "current_station_sid": (ent or {}).get("stationId"),
                "new_station_sid": rec_sid,
                "pxPerM": (ent or {}).get("pxPerM"),
                "score": (cand_meta or {}).get("score"),
                "required_overrides": dec.get("required_overrides", []),
                "optional_mechanism": dec.get("optional_mechanism"),
                "fallback_if_override_refused": dec.get("fallback_if_override_refused"),
                "visual_occlusion_before": current_vis,
                "visual_occlusion_after": vc,
                "shots_visible": vis["shots_visible"],
                "rationale": dec["rationale"],
            }
            swaps.append(swap)
            pin_overrides.append(
                {
                    "env_override": f'PINNED_STATION_OVERRIDES[("{fid}", {ei})] = "{rec_sid}"',
                    "fid": fid,
                    "edgeIndex": ei,
                    "stationSid": rec_sid,
                    "notes": "; ".join(dec.get("required_overrides", [])),
                }
            )
            protected.append(
                {
                    "key": key_str,
                    "fid": fid,
                    "edgeIndex": ei,
                    "stationSid": rec_sid,
                    "pxPerM": (ent or {}).get("pxPerM"),
                    "score": (cand_meta or {}).get("score"),
                    "action": "swap_station",
                    "previous_station_sid": (ent or {}).get("stationId"),
                    "shots_visible": vis["shots_visible"],
                    "visual_occlusion_pct": (vc or {}).get("total_pct"),
                    "notes": dec["rationale"],
                }
            )
        elif dec["action"] == "ban_wall":
            ban = {
                "key": key_str,
                "fid": fid,
                "edgeIndex": ei,
                "station_sid": (ent or {}).get("stationId"),
                "pxPerM": (ent or {}).get("pxPerM"),
                "score": (ent or {}).get("score"),
                "shots_visible": vis["shots_visible"],
                "visual_occlusion_pct": (current_vis or {}).get("total_pct"),
                "visual_occlusion": current_vis,
                "rationale": dec["rationale"],
            }
            banned.append(ban)
        else:  # keep_protected
            protected.append(
                {
                    "key": key_str,
                    "fid": fid,
                    "edgeIndex": ei,
                    "stationSid": (ent or {}).get("stationId"),
                    "pxPerM": (ent or {}).get("pxPerM"),
                    "score": (ent or {}).get("score"),
                    "action": "keep_protected",
                    "shots_visible": vis["shots_visible"],
                    "visual_occlusion_pct": (current_vis or {}).get("total_pct"),
                    "visual_occlusion_breakdown": current_vis,
                    "notes": dec["rationale"],
                }
            )
        hero_decisions.append(rec)

    # QA crosswalk & summary
    report = {
        "wave": "Wave 6 Subtask 6A-1",
        "worker": "W1 (Streetview & Geo-Calibration Division)",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "script": str(Path(__file__).resolve()),
        "allowed_outputs": {
            "script": str(Path(__file__).resolve()),
            "report": str(REPORT_PATH),
            "crops_dir": str(CROPS_DIR),
        },
        "freshness": {
            "rule": "AGENTS.md §2 — all hero candidate stations must be same-freshness-epoch 2016 "
                    "(20160329 / 20160405 / 20160412); 20210705/06 excluded for south corridors",
            "pool_total": len(pool),
            "pool_epoch_2016": len(p2016),
            "manifest_hero_capture_dates": freshness_by_epoch,
            "candidate_epoch_checks": {
                k: {"dates": v["candidate_dates"], "epoch_ok": v["freshness_epoch_ok"]}
                for k, v in scan_summaries.items()
            },
            "strict_freshness_violations": len(freshness_violations),
            "violations": freshness_violations,
        },
        "shot_visibility": {
            k: {
                "label": v["label"],
                "shots_visible": v["shots_visible"],
                "per_shot": v["per_shot"],
                "shots_covered_counts": {},
            }
            for k, v in visibility.items()
        },
        "hero_decisions": hero_decisions,
        "protected_hero_walls": protected,
        "hero_station_swaps": swaps,
        "hero_banned_walls": banned,
        "protected_station_pins": pin_overrides,
        "window_tests": window_tests,
        "candidate_scans": scan_summaries,
        "manifest_crops": manifest_crops,
        "qa_p1m_crosswalk": {
            "qa5_p1m_inframe_tiles": [
                "bld_01640:5 (baked tree ~38-40% -> swap_station to 20257355H, fallback ban)",
                "bld_01606:2 (baked tree ~62% -> ban_wall)",
                "bld_01647:1 (trunk left/right edge + yellow car ~20% -> swap_station to 20300205H, fallback ban)",
                "bld_01608:2 (white van 34% width + trunks ~22% -> ban_wall)",
                "bld_01557:5 (minibus/trike ~15% -> keep_protected)",
                "bld_01557:1 (cars ~12-13% -> swap_station to 21135585H, fallback keep_protected)",
                "bld_01509:2 (cars ~12% -> keep_protected)",
                "bld_01625:2 (tree ~52%, back-facing in Shot 18 -> ban_wall)",
            ],
            "qa8_top_fixes_addressed": [
                "tile 0 bld_01640 e5: clean same-epoch station 20257355H found (~12% total occlusion; "
                "requires raw-sky 0.3239>0.3200 override or 1.1% top trim y1=18.1m)",
                "tile 1 bld_01550 e2: no crisp car-free station -> ban_wall",
                "tile 68 bld_01647 e1: clean station 20300205H (tarp false-positive override) -> swap",
                "tile 69 bld_01557 e5: ~15% minibus, keep_protected",
                "tile 71 bld_01557 e1: cleaner 21135585H (tarp false-positive override) -> swap; dropout-free alternative keep current",
                "tile 112 bld_01608 e2: van+trunk ~22% -> ban_wall",
                "tile 10 bld_01606 e2: tree ~62% -> ban_wall",
                "tile 128/126/127 etc out-of-frame not in 5-shot hero audit",
            ],
            "spotless_verify_result": {
                "all_other_spotless_below_18pct": [
                    "bld_01591:3", "bld_01585:2", "bld_01587:1", "bld_01610:0", "bld_01645:0",
                    "bld_01397:5", "bld_01397:3", "bld_01586:0", "bld_01586:2", "bld_01586:4",
                    "bld_01521:3", "bld_01550:1",
                ],
                "exceptions_found": [
                    "bld_01605:0 (tree ~60% -> swap_station to 20329965H with tarp false-positive override, else ban)",
                    "bld_01607:0 (two poles + blue hoarding ~24%, out-of-frame -> ban_wall)",
                ],
            },
        },
        "automated_metrics_note": "automated_occlusion in manifest_crops/candidates is a conservative "
                                  "leaf-density proxy (under-detects sunlit/hazy leaves) plus low-sat-smooth "
                                  "bottom fraction; decision metric is visual_occlusion (10x10 grid area %) "
                                  "measured crop-by-crop from the saved PNGs.",
        "summary": {
            "hero_walls_audited": len(HERO_SPECS),
            "scanned_walls_all_2016_stations": len(SCAN_WALLS),
            "total_candidate_crops_rendered": sum(v["candidate_count"] for v in scan_summaries.values()),
            "keep_protected_count": sum(1 for d in hero_decisions if d["action"] == "keep_protected"),
            "swap_station_count": len(swaps),
            "ban_wall_count": len(banned),
            "protected_hero_walls_after_actions": len(protected),
            "hero_banned_walls": [b["key"] for b in banned],
            "hero_station_swaps": {s["key"]: s["new_station_sid"] for s in swaps},
            "strict_freshness_violations": len(freshness_violations),
            "elapsed_sec": round(time.time() - t0, 1),
        },
    }
    # shot cover counts for quick glance
    for sk in SHOT_ORDER:
        report["shot_visibility"][f"_shot_{sk}"] = {
            "visible_hero_keys": sorted(
                k for k, v in visibility.items() if sk in v["shots_visible"]
            )
        }

    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print("[done] report ->", REPORT_PATH, f"({time.time() - t0:.1f}s)", flush=True)
    print("[summary]", json.dumps(report["summary"], ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
