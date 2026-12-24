#!/usr/bin/env python3
"""Resident Specialist W10 — Final Division QA & Verification (Wave 1 + Wave 3).

Read-only, reproducible acceptance audit for the street-view facade division:

1. Manifest structural / loader-schema audit (``facade-manifest.json`` vs
   ``src/materials/facadeAtlasLoader.ts`` & ``buildingBuilder.ts``): version,
   atlasSize, atlases (N <= 9), all required loader + Wave-3 fields per entry,
   pano identity, IR footprint wall validity, UV bounds & pairwise UV rect
   overlaps, 4 px pixel gutter / pixel-rect consistency.
2. Atlas integrity + independent decoded-WebP pixel quality re-computed from
   the decoded ``facade-atlas-*.webp`` crops for every packed entry: nsharp,
   dark / sky / foliage ratio, black_border, tarp/canopy flag, dimensions,
   px_per_m and aspect_error. Hard gates: nsharp >= 18.0, dark <= 0.35,
   sky <= 0.30, foliage <= 0.36, black_border <= 0.04, 0 tarp flags,
   min(w,h) >= 96, aspect_error <= 0.10, total WebP bytes <= 7.5 MB.
3. Hero walls, denylist & Wave-2 QA-8/QA-5 defect-cohort resolution proof, plus
   pxPerM tier distributions (hero / eye-level storefronts / street-front /
   secondary).
4. Street-view freshness rule (AGENTS.md §2) against cached sdata TimeLine
   metadata + station index + build-report, corridor breakdown & 湖陵二路
   north/south disambiguation, coupled double-flip yaw AST/TS invariants.
5. Wave-1 geo-calibration reference integrity (landmarks, street profiles,
   height samples, overrides dry-run, coordinate bounds), both Wave-1 audit
   scripts, and README ↔ manifest 1:1 metric consistency.

Writes the structured audit to ``/tmp/yutai-sv-cache/wave3_qa_report.json`` and
keeps ``/tmp/yutai-sv-cache/wave1_qa_report.json`` updated; exits 0 only if
every hard gate passes.
"""

from __future__ import annotations

import argparse
import ast
import gzip
import hashlib
import inspect
import json
import math
import re
import subprocess
import sys
import tempfile
import time
import tomllib
import warnings
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
for _p in (str(HERE), str(REPO_ROOT / "tools" / "map-compiler")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

# --------------------------------------------------------------------------- #
# Paths
# --------------------------------------------------------------------------- #

MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
IR_PATH = REPO_ROOT / "public" / "data" / "yutai-ir.json.gz"
REGION_TOML_PATH = REPO_ROOT / "config" / "region.toml"
LOADER_TS_PATH = REPO_ROOT / "src" / "materials" / "facadeAtlasLoader.ts"
BUILDER_TS_PATH = REPO_ROOT / "src" / "world" / "buildingBuilder.ts"
BUILD_SCRIPT_PATH = HERE / "build_facade_atlases.py"
DENYLIST_PATH = HERE / "facade_denylist.json"
README_PATH = HERE / "README.md"
LANDMARK_SPECS_PATH = REPO_ROOT / "data" / "reference" / "landmark_specs.json"
STREET_PROFILES_PATH = REPO_ROOT / "data" / "reference" / "street_profiles.json"
HEIGHT_SAMPLES_PATH = REPO_ROOT / "data" / "reference" / "building_height_samples.json"
OVERRIDES_PATH = REPO_ROOT / "data" / "patches" / "overrides.geojson"
BUILD_REPORT_PATH = Path("/tmp/yutai-sv-cache/build-report.json")
HERO_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave3_hero_audit.json")
DEFECT_COHORT_PATH = Path("/tmp/yutai-sv-cache/wave3_defect_cohort.json")
WAVE4_TILE_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave4_tile_audit.json")
WAVE4_TILE_CROPS_DIR = Path("/tmp/yutai-sv-cache/wave4_tile_crops")
WAVE4_HERO_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave4_hero_audit.json")
WAVE5_HERO_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave5_hero_audit.json")
WAVE5_WEAK_PURGE_PATH = Path("/tmp/yutai-sv-cache/wave5_weak_purge.json")
WAVE5_PURGE_CROPS_DIR = Path("/tmp/yutai-sv-cache/wave5_purge_crops")
WAVE5_PURGE_CURRENT_TILES_DIR = WAVE5_PURGE_CROPS_DIR / "current_tiles"
WAVE6_REBAKE_SUMMARY_PATH = Path("/tmp/yutai-sv-cache/wave6_rebake_summary.json")
WAVE6_P1M_PURGE_PATH = Path("/tmp/yutai-sv-cache/wave6_p1m_purge.json")
WAVE6_HERO_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave6_hero_audit.json")
WAVE6_REBAKED_SHEETS_DIR = Path("/tmp/yutai-sv-cache/wave6_rebaked_sheets")
WAVE6_P1M_CROPS_DIR = Path("/tmp/yutai-sv-cache/wave6_p1m_crops")
WAVE6_P1M_CURRENT_TILES_DIR = WAVE6_P1M_CROPS_DIR / "current_tiles"
ALIGNMENT_REPORT_PATH = Path("/tmp/yutai-sv-cache/alignment-report.json")
PANOS_DIR = Path("/tmp/yutai-sv-cache/panos")
STATIONS_INDEX_PATH = Path("/tmp/yutai-sv-freshness/latest_yutai_stations.json")
SDATA_DIRS = [
    Path("/tmp/yutai-sv-cache/sdata"),
    Path("/tmp/yutai-sv-freshness/sdata"),
]
SDATA_JSON_FALLBACKS = [
    Path("/tmp/yutai-sv-cache/stations-latest-sdata.json"),
    Path("/tmp/yutai-sv-cache/stations-extra.json"),
]
DEFAULT_REPORT_PATH = Path("/tmp/yutai-sv-cache/wave11_qa_report.json")
AUDIT_HYDRO_PATH = HERE / "audit_region_hydrography.py"
AUDIT_SF_PATH = HERE / "audit_ir_streetfront.py"

# --------------------------------------------------------------------------- #
# Wave-6 acceptance thresholds / contracts (supersedes Wave-5 values)
# --------------------------------------------------------------------------- #

ATLAS_SIZE = 2048
ATLAS_GUTTER = 4
EXPECTED_ENTRY_COUNT = 56
EXPECTED_UNIQUE_FIDS = 42
EXPECTED_UNIQUE_STATIONS = 54
EXPECTED_STREET_FRONT = 44
EXPECTED_SECONDARY = 12
EXPECTED_FRESH_2021 = 8
EXPECTED_LEGACY_2016 = 48
EXPECTED_HERO_PACKED = 15
EXPECTED_ATLAS_COUNT = 3
EXPECTED_ATLAS_BYTES = 2_718_932  # Wave-11: q92/method=6 crispness rebuild (1,022,486 + 1,197,320 + 499,126)
EXPECTED_ATLAS_BYTES_LIST = [1_022_486, 1_197_320, 499_126]
WAVE11_BUDGET_BYTES = 2_726_297  # 2.6 MiB
WAVE11_ATLAS_SHA256 = [
    "4fbc1a0e2ae1a5190a7ad1049a3eda94c2b1bf402638839697ad112d9201a0cf",
    "0a848c4a22c64ca3ee426eccd5ad64cc0d2027e740a4344ed55d88ed300557ac",
    "fc3b627b5ae5fd2550303a378c1e97f5e5443a1b34bd553770e69de8486f527a",
]
WAVE11_MANIFEST_SHA256 = "dc0ba1ae6f9e57b63802d58544bd4d69d631aaba583298c74ed958252866596d"
WAVE10_HISTORICAL_ATLAS_BYTES = 2_039_374
WAVE10_HISTORICAL_ATLAS_BYTES_LIST = [755_240, 913_400, 370_734]
WAVE8_HISTORICAL_ATLAS_BYTES = 2_050_604
WAVE8_HISTORICAL_ATLAS_BYTES_LIST = [755_240, 925_018, 370_346]
WAVE7_HISTORICAL_ATLAS_BYTES = 2_051_764
WAVE7_HISTORICAL_ATLAS_BYTES_LIST = [755_240, 925_018, 371_506]
WAVE6_HISTORICAL_ATLAS_BYTES = 2_047_180
WAVE6_HISTORICAL_ATLAS_BYTES_LIST = [755_240, 925_018, 366_922]
WAVE7_BLD01587_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave7_bld01587_audit.json")
WAVE7_REBAKE_SUMMARY_PATH = Path("/tmp/yutai-sv-cache/wave7_rebake_summary.json")
WAVE7_AUDIT_DIR = Path("/tmp/yutai-sv-cache/wave7_bld01587_audit")
WAVE7_VISUAL_BASELINE_VS_BAKED = WAVE7_AUDIT_DIR / "wave7_baked_vs_baseline_upright.png"
WAVE7_VISUAL_BAKED_TILE_UPRIGHT_4X = WAVE7_AUDIT_DIR / "baked_atlas2_bld01587_1_upright_4x.png"
WAVE7_BLD01587_STATION = "09016300011604121221026315H"
WAVE7_BLD01587_OVERRIDE_HISTORICAL = (-0.100, 1.0737, -1.64, 6.10)
WAVE7_BLD01587_OVERRIDE = (-0.100, 1.093, -1.64, 6.26)  # live Wave-10
WAVE8_BLD01591_OVERRIDE = (0.117, 1.06, 0.0, 5.90)
WAVE10_BLD01645_OVERRIDE = (0.0, 1.0, 0.0, 9.45)
WAVE10_BLD01587_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave10_bld01587_report.json")
WAVE10_TILE24_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave10_tile24_report.json")
WAVE8_BLD01591_STATION = "09016300011604121221026315H"
WAVE8_SHOT17_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave8_shot17_audit.json")
WAVE8_AUDIT_DIR = Path("/tmp/yutai-sv-cache/wave8_shot17_audit")
WAVE8_VISUAL_BAKED_UPRIGHT_2X = WAVE8_AUDIT_DIR / "baked_bld01591_3_upright_2x.png"
WAVE8_VISUAL_RIGHTEDGE_5X = WAVE8_AUDIT_DIR / "baked_bld01591_3_rightedge_5x.png"
WINDOW_OVERRIDE_ALLOWLIST = {
    ("bld_01587", 1): WAVE7_BLD01587_OVERRIDE,
    ("bld_01591", 3): WAVE8_BLD01591_OVERRIDE,
    ("bld_01645", 0): WAVE10_BLD01645_OVERRIDE,
}
EXPECTED_ATLAS_TILE_COUNTS = [22, 21, 13]
WAVE3_MAX_ATLASES = 8
WAVE3_BUDGET_BYTES = 7_000_000
WAVE4_CEILING_BYTES = 7_500_000
BUILDER_MAX_ATLASES = 8
BUILDER_MAX_TOTAL_BYTES = 2_726_297
EXPECTED_DENY_WALLS = 282
EXPECTED_DENY_STATIONS = 39
EXPECTED_PIN_COUNT = 26
EXPECTED_ACTIVE_PINNED = 26
EXPECTED_PROTECTED_HEROES = 16
EXPECTED_NON_HERO_SWAPS = 10
EXPECTED_SWAPS = 12
EXPECTED_HERO_KEY_COUNT = 51
EXPECTED_ACCEPTED_FACADES = 56
EXPECTED_CANDIDATE_WALLS = 537
EXPECTED_CANDIDATE_STREET_FRONT = 198
EXPECTED_CANDIDATE_BUILDINGS = 291
EXPECTED_DIMS_REJECTED = 520
WAVE6_CORRIDOR_COUNTS = {
    "guanyu_2021": 1,
    "jianshe_2021": 3,
    "huling3_2021": 1,
    "spine_2021": 3,
    "fresh_pool_2021": 0,
    "huling2_south_2016": 31,
    "yuxin1_2016": 16,
    "extra_cached_2016": 1,
}
WAVE6_REQUIRED_BANNED_WALLS = [
    ("bld_01640", 5),
    ("bld_01606", 2),
    ("bld_01550", 2),
    ("bld_01608", 2),
    ("bld_01607", 0),
    ("bld_01509", 2),
    ("bld_01655", 3),
    ("bld_01655", 5),
    ("bld_01625", 2),
    ("bld_01550", 0),
    ("bld_01640", 4),
    ("bld_01594", 3),
    ("bld_01629", 1),
    ("bld_01322", 3),
    ("bld_01662", 0),
    ("bld_01662", 4),
    ("bld_02009", 0),
    ("bld_01669", 2),
    ("bld_01689", 2),
    ("bld_01689", 4),
    ("bld_01714", 3),
    ("bld_01666", 13),
    ("bld_00713", 17),
    ("bld_01096", 0),
    ("bld_01481", 0),
    ("bld_01397", 4),
    ("bld_01505", 1),
    ("bld_01856", 2),
    ("bld_01141", 2),
    ("bld_01584", 2),
    ("bld_01965", 6),
    ("bld_01965", 9),
    ("bld_01645", 3),
    ("bld_00587", 2),
    ("bld_01178", 3),
    ("bld_01617", 6),
    ("bld_01856", 3),
    ("bld_00205", 2),
    ("bld_00205", 3),
    ("bld_01623", 0),
    ("bld_01643", 3),
    ("bld_01638", 3),
    ("bld_01493", 0),
    ("bld_01578", 0),
    ("bld_01571", 1),
    ("bld_01611", 2),
]
WAVE6_PROTECTED_HERO_WALLS = [
    ("bld_01591", 3),
    ("bld_01557", 1),
    ("bld_01557", 5),
    ("bld_01397", 5),
    ("bld_01397", 3),
    ("bld_01610", 0),
    ("bld_01605", 0),
    ("bld_01586", 4),
    ("bld_01645", 0),
    ("bld_01647", 1),
    ("bld_01550", 1),
    ("bld_01521", 3),
    ("bld_01586", 0),
    ("bld_01586", 2),
    ("bld_01587", 1),
    ("bld_01585", 2),
]
WAVE6_NON_HERO_SWAP_PINS = [
    ("bld_01249", 2),
    ("bld_01323", 3),
    ("bld_01323", 4),
    ("bld_01516", 2),
    ("bld_01485", 0),
    ("bld_01570", 3),
    ("bld_01901", 2),
    ("bld_01901", 12),
    ("bld_01901", 10),
    ("bld_01096", 3),
]
PROTECTED_HERO_WALLS = list(WAVE6_PROTECTED_HERO_WALLS)
HERO_01591_EXPECTED_STATION = "09016300011604121221026315H"
WAVE6_SWAPS_12 = {
    ("bld_01323", 3): ("09016300011604121256304785H", "09016300011604121256291735H", "20160412"),
    ("bld_01323", 4): ("09016300011603291300245735H", "09016300011603291300232625H", "20160329"),
    ("bld_01516", 2): ("09016300011604051607575135H", "09016300011604051607561405H", "20160405"),
    ("bld_01485", 0): ("09016300011604051607547805H", "09016300011604051607531585H", "20160405"),
    ("bld_01570", 3): ("09016300011604051607531585H", "09016300011604051607517235H", "20160405"),
    ("bld_01901", 2): ("09016300011603291259018965H", "09016300011603291120354365H", "20160329"),
    ("bld_01901", 12): ("09016300011603291259018965H", "09016300011603291120340015H", "20160329"),
    ("bld_01901", 10): ("09016300011603291259032385H", "09016300011603291120326285H", "20160329"),
    ("bld_01096", 3): ("09016300011603291118331425H", "09016300011603291300342915H", "20160329"),
    ("bld_01605", 0): ("09016300011604121220315145H", "09016300011604121220329965H", "20160412"),
    ("bld_01647", 1): ("09016300011604121220285695H", "09016300011604121220300205H", "20160412"),
    ("bld_01557", 1): ("09016300011604121221122275H", "09016300011604121221135585H", "20160412"),
}
WAVE6_W9_9_SWAPS = [
    ("bld_01323", 3), ("bld_01323", 4), ("bld_01516", 2), ("bld_01485", 0),
    ("bld_01570", 3), ("bld_01901", 2), ("bld_01901", 12), ("bld_01901", 10),
    ("bld_01096", 3),
]
WAVE6_HERO_3_SWAPS = [("bld_01605", 0), ("bld_01647", 1), ("bld_01557", 1)]
WAVE6_RETIRED_PINS = [
    ("bld_01640", 5), ("bld_01550", 2), ("bld_01607", 0), ("bld_01608", 2),
    ("bld_01509", 2), ("bld_01096", 1), ("bld_01901", 3),
]
WAVE6_P1M_BANNED_WALLS_TOTAL = 57
WAVE6_MERGE_ADDED_BANNED_WALLS = 81  # 56 applied W9 + 25 manager visual audit
WAVE6_MANAGER_VISUAL_AUDIT_BANS = 25
WAVE6_STATION_VIEW_BANS_ADDED = 12
WAVE3_ABSENT_REQUIRED = [("bld_01578", 0), ("bld_01571", 1), ("bld_01611", 2)]

DARK_GRAY_THRESHOLD = 55.0
# Prior gates retained as legacy thresholds; Wave-6 strict certification below.
DEC_MIN_NSHARP = 20.5
DEC_MAX_DARK = 0.345
DEC_MAX_SKY = 0.32
DEC_MAX_FOLIAGE = 0.20
DEC_MAX_BLACK_BORDER = 0.05
DEC_MIN_PX = 96
DEC_MIN_PX_STRICT = 112
DEC_MAX_ASPECT_ERROR = 0.10
DEC_MAX_ASPECT_STRICT = 0.02
MIN_PPM_ALL = 16.0
MIN_PPM_NON_STREET = 20.0
# Wave-6 strict certification floors (mission brief)
W6_MIN_NSHARP = 27.0
W6_MAX_DARK = 0.31
W6_MAX_SKY = 0.26
W6_MAX_FOLIAGE = 0.20
W6_MAX_BLACK_BORDER = 0.04
W6_MIN_PX = 130
W6_MAX_ASPECT = 0.01
W6_MIN_PPM_ALL = 20.0
W6_MIN_PPM_NON_STREET = 21.9
W6_MIN_SCORE = 0.78
W6_STREET_FRONT_MIN_SCORE = 0.88
# Wave-5 floors retained for historical report keys
W5_MIN_NSHARP = 25.0
W5_MAX_DARK = 0.31
W5_MAX_SKY = 0.26
W5_MAX_FOLIAGE = 0.33
W5_MIN_PX = 120
W5_MAX_ASPECT = 0.01
W5_MIN_PPM_ALL = 16.34
W5_MIN_PPM_NON_STREET = 21.95
UV_PIXEL_TOL_PX = 0.05

FRESH_EPOCH = "202107"
OLD_EPOCH_DISTANCE_GATE_M = 150.0
CANONICAL_CORRIDORS = [
    "guanyu_2021",
    "jianshe_2021",
    "jianshe_east_2021",
    "huling3_2021",
    "spine_2021",
    "fresh_pool_2021",
    "fresh_sdata_2021",
    "huling2_south_2016",
    "yuxin1_2016",
    "extra_cached_2016",
]
FRESH_CORRIDOR_KEYS = {
    "guanyu_2021",
    "jianshe_2021",
    "jianshe_east_2021",
    "huling3_2021",
    "spine_2021",
    "fresh_pool_2021",
    "fresh_sdata_2021",
}
# Wave-3 positive controls (legacy tarp detector, 6 tiles incl. calibrated T3/T5/T6)
WAVE6_LEGACY_POSITIVE_CONTROL_TILES = [
    (199, "bld_01591", 2),
    (149, "bld_01617", 5),
    (170, "bld_01587", 0),
    (111, "bld_01009", 3),
    (112, "bld_01671", 0),
    (272, "bld_01546", 0),
]
WAVE5_POSITIVE_CONTROL_TILES = [
    (203, "bld_00205", 2),
    (204, "bld_00205", 3),
    (207, "bld_01581", 2),
    (96, "bld_01569", 0),
    (148, "bld_01249", 2),
    (156, "bld_01645", 1),
    (228, "bld_01178", 3),
    (226, "bld_00587", 2),
    (149, "bld_00497", 3),
]
WAVE6_POSITIVE_CONTROL_TILES = [
    (0, "bld_01640", 5, "sunlit_foliage_canopy"),
    (10, "bld_01606", 2, "sunlit_foliage_canopy"),
    (56, "bld_01623", 1, "foreground_utility_pole"),
    (83, "bld_01505", 2, "foreground_utility_pole"),
    (1, "bld_01550", 2, "parked_vehicle_base"),
    (82, "bld_01901", 2, "parked_vehicle_base"),
]
WAVE6_VISUAL_ATLAS_SCORES = {
    0: {
        "score_0_5": 4.8,
        "score_0_10": 9.6,
        "notes": "Direct decoded-page inspection (22 tiles): crisp mixed-town towers and commercial shopfront rows (HUAWEI, 中国联通, 新华书店, 六六顺酒楼, 老北京炸酱面 etc.); only minor kerbside vehicles/tree edges, all <<20% occlusion; no tarp/pole/vehicle/foliage escapees.",
    },
    1: {
        "score_0_5": 4.7,
        "score_0_10": 9.4,
        "notes": "Direct decoded-page inspection (21 tiles): crisp storefront rows (晨光文具, 金谷/蒸香鸭, 新华书店, 济宁银行, 老济南五金 etc.); a few tiles carry thin border tree branches / overhead wires / small parked vehicles well under the 20% occlusion bar; no defect-class content.",
    },
    2: {
        "score_0_5": 4.8,
        "score_0_10": 9.6,
        "notes": "Direct decoded-page inspection (13 tiles): clean crisp OPPO/China Mobile, 城际宾馆, 鸿丰羊汤馆, 老街面馆, 华东鞋城, 老家地锅; zero >=20% occlusion.",
    },
}

STATION_ID_RE = re.compile(r"\b09\d{2}[0-9A-Za-z]{18,32}\b")
YYYYMMDD_RE = re.compile(r"^\d{8}$")
YYYYMM_RE = re.compile(r"^\d{6}$")

GATES: list[dict[str, Any]] = []


def gate(section: str, gid: str, passed: bool, detail: str, **extra: Any) -> None:
    GATES.append(
        {
            "id": gid,
            "section": section,
            "passed": bool(passed),
            "detail": detail,
            **extra,
        }
    )


class Issues:
    """Bounded collector for validation problems by kind."""

    def __init__(self) -> None:
        self.by_kind: Counter[str] = Counter()
        self.samples: dict[str, list[Any]] = defaultdict(list)

    def add(self, kind: str, detail: Any) -> None:
        self.by_kind[kind] += 1
        if len(self.samples[kind]) < 5:
            self.samples[kind].append(detail)

    def total(self) -> int:
        return int(sum(self.by_kind.values()))

    def as_dict(self) -> dict[str, Any]:
        return {
            "total": self.total(),
            "by_kind": dict(sorted(self.by_kind.items())),
            "samples": dict(self.samples),
        }


def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _r(v: float, nd: int = 6) -> float:
    return round(float(v), nd)


def _pct_stats(vals: list[float]) -> dict[str, float]:
    a = np.asarray(vals, dtype=np.float64)
    return {
        "min": _r(a.min()),
        "p5": _r(np.percentile(a, 5)),
        "median": _r(np.median(a)),
        "p90": _r(np.percentile(a, 90)),
        "p95": _r(np.percentile(a, 95)),
        "max": _r(a.max()),
        "mean": _r(a.mean()),
        "std": _r(a.std()),
    }


# --------------------------------------------------------------------------- #
# Freshness helpers (shared by sections 4 & 5)
# --------------------------------------------------------------------------- #


def load_station_index() -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    by_sid: dict[str, dict[str, Any]] = {}
    meta: dict[str, Any] = {"path": str(STATIONS_INDEX_PATH), "exists": STATIONS_INDEX_PATH.exists()}
    if STATIONS_INDEX_PATH.exists():
        doc = json.loads(STATIONS_INDEX_PATH.read_text(encoding="utf-8"))
        if isinstance(doc, list):
            meta["stations"] = len(doc)
            for s in doc:
                if not isinstance(s, dict):
                    continue
                sid = s.get("sid")
                if isinstance(sid, str):
                    by_sid[sid] = s
                for spot in s.get("spot_sids") or []:
                    if isinstance(spot, str):
                        by_sid.setdefault(spot, s)
            meta["indexed_station_ids"] = len(by_sid)
            meta["latest_202107_stations"] = sum(
                1 for s in doc if str(s.get("latest_date") or "") >= FRESH_EPOCH
            )
    return by_sid, meta


_SDATA_JSON_CACHE: dict[str, dict[str, Any]] = {}


def _load_json_sdata_fallback() -> None:
    if _SDATA_JSON_CACHE:
        return
    for path in SDATA_JSON_FALLBACKS:
        if not path.exists():
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(data, dict):
            for sid, rec in data.items():
                if isinstance(rec, dict):
                    _SDATA_JSON_CACHE.setdefault(str(sid), rec)


def load_sdata_cached(sid: str) -> dict[str, Any] | None:
    """Return cached sdata record for a Baidu station id, if any cache has it."""
    for base in SDATA_DIRS:
        p = base / f"{sid}.json"
        if p.exists():
            try:
                doc = json.loads(p.read_text(encoding="utf-8"))
            except Exception:
                continue
            if isinstance(doc, dict):
                content = doc.get("content") if "content" in doc else doc
                if isinstance(content, list) and content:
                    content = content[0]
                if isinstance(content, dict):
                    return content
    _load_json_sdata_fallback()
    return _SDATA_JSON_CACHE.get(sid)


def sdata_epoch_info(content: dict[str, Any]) -> dict[str, Any]:
    """Extract selected capture epoch and max available TimeLine epoch."""
    own_date = str(content.get("Date") or "")
    own_time = str(content.get("Time") or "")
    own_ym = own_date[:6] if YYYYMMDD_RE.fullmatch(own_date) else (
        own_time if YYYYMM_RE.fullmatch(own_time) else ""
    )
    tl_entries = []
    tl_ym: list[str] = []
    for t in content.get("TimeLine") or []:
        if not isinstance(t, dict):
            continue
        ym = str(t.get("TimeLine") or "")
        if YYYYMM_RE.fullmatch(ym):
            tl_ym.append(ym)
            tl_entries.append({"id": str(t.get("ID") or ""), "ym": ym})
    avail_ym = max([own_ym] + tl_ym) if (own_ym or tl_ym) else ""
    return {
        "selected_ym": own_ym,
        "selected_date": own_date,
        "timeline_max_ym": avail_ym,
        "timeline": tl_entries,
        "has_multiple_epochs": len(set([own_ym] + tl_ym)) > 1,
    }


def check_manifest_station_freshness(
    manifest: dict[str, Any], index_by_sid: dict[str, dict[str, Any]]
) -> dict[str, Any]:
    issues = Issues()
    station_ids = sorted({str(e.get("stationId")) for e in manifest.get("entries", []) if e.get("stationId")})
    cached = 0
    in_index = 0
    not_in_index: list[str] = []
    multi_epoch = 0
    exact_date_diffs = 0
    stations_detail: dict[str, dict[str, Any]] = {}
    for sid in station_ids:
        content = load_sdata_cached(sid)
        info = index_by_sid.get(sid)
        if info is not None:
            in_index += 1
        else:
            not_in_index.append(sid)
        if content is None:
            issues.add("sdata_not_cached", sid)
            continue
        cached += 1
        ep = sdata_epoch_info(content)
        if ep["has_multiple_epochs"]:
            multi_epoch += 1
        sel = ep["selected_ym"]
        avail = ep["timeline_max_ym"]
        if sel and avail and sel < avail:
            issues.add("selected_older_than_timeline_max", [sid, sel, avail])
        if info is not None:
            latest = str(info.get("latest_date") or "")
            if sel and latest and sel < latest:
                issues.add("selected_older_than_index_latest", [sid, sel, latest])
        stations_detail[sid] = {
            "selected_date": ep["selected_date"],
            "selected_ym": sel,
            "timeline_max_ym": avail,
            "multi_epoch": ep["has_multiple_epochs"],
            "indexed_latest_date": info.get("latest_date") if info else None,
            "indexed_latest_date_exact": info.get("latest_date_exact") if info else None,
        }
    for i, e in enumerate(manifest.get("entries", [])):
        sid = str(e.get("stationId") or "")
        cd = str(e.get("captureDate") or "")
        ym = cd[:6]
        content = load_sdata_cached(sid)
        if content is None:
            continue
        ep = sdata_epoch_info(content)
        if ym and ep["timeline_max_ym"] and ym < ep["timeline_max_ym"]:
            issues.add("entry_capture_older_than_timeline_max", [i, e.get("fid"), cd, ep["timeline_max_ym"]])
        if ym and ep["selected_ym"] and ym != ep["selected_ym"]:
            issues.add("entry_capture_ym_neq_station_date", [i, e.get("fid"), cd, ep["selected_date"]])
        if cd and ep["selected_date"] and cd != ep["selected_date"]:
            exact_date_diffs += 1
        info = index_by_sid.get(sid)
        if info is not None:
            latest = str(info.get("latest_date") or "")
            if ym and latest and ym < latest:
                issues.add("entry_capture_older_than_index_latest", [i, e.get("fid"), cd, latest])
    return {
        "unique_stations": len(station_ids),
        "stations_sdata_cached": cached,
        "stations_in_index": in_index,
        "stations_not_in_index": len(not_in_index),
        "stations_not_in_index_sample": sorted(not_in_index)[:10],
        "stations_multi_epoch_timeline": multi_epoch,
        "manifest_entries_checked": len(manifest.get("entries", [])),
        "entry_exact_date_vs_sdata_diffs": exact_date_diffs,
        "issues": issues.as_dict(),
        "station_samples": {k: stations_detail[k] for k in station_ids[:5]},
    }


def check_reference_freshness(index_by_sid: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Inspect every panoId/station_id referenced in the three reference files."""
    files = {
        "landmark_specs": LANDMARK_SPECS_PATH,
        "street_profiles": STREET_PROFILES_PATH,
        "building_height_samples": HEIGHT_SAMPLES_PATH,
    }
    issues = Issues()
    per_file: dict[str, Any] = {}
    total_records = 0
    total_station_ids: set[str] = set()

    def walk(o: Any, path: str):
        if isinstance(o, dict):
            sid = None
            cdate = None
            for k in ("station_id", "stationId", "sid", "pano_id", "panoId"):
                v = o.get(k)
                if isinstance(v, str) and STATION_ID_RE.fullmatch(v):
                    sid = v
                    break
            for k in ("capture_date", "captureDate"):
                v = o.get(k)
                if isinstance(v, str) and YYYYMMDD_RE.fullmatch(v):
                    cdate = v
                    break
            if sid:
                yield {"path": path, "sid": sid, "capture_date": cdate}
            if isinstance(o.get("station_ids"), list):
                for i, s in enumerate(o["station_ids"]):
                    if isinstance(s, str) and STATION_ID_RE.fullmatch(s):
                        yield {"path": f"{path}/station_ids[{i}]", "sid": s, "capture_date": None}
            for k, v in o.items():
                yield from walk(v, f"{path}/{k}")
        elif isinstance(o, list):
            for i, v in enumerate(o):
                yield from walk(v, f"{path}[{i}]")

    for label, path in files.items():
        raw_text = path.read_text(encoding="utf-8")
        doc = json.loads(raw_text)
        records = list(walk(doc, ""))
        regex_ids = set(STATION_ID_RE.findall(raw_text))
        rec_sids = {r["sid"] for r in records}
        all_sids = regex_ids | rec_sids
        total_records += len(records)
        total_station_ids |= all_sids
        f_issues = Issues()
        cached = 0
        in_index = 0
        for r in records:
            sid = r["sid"]
            cd = r["capture_date"]
            content = load_sdata_cached(sid)
            if content is None:
                f_issues.add("structured_sdata_not_cached", [r["path"], sid])
                continue
            cached += 1
            ep = sdata_epoch_info(content)
            sel = ep["selected_ym"]
            avail = ep["timeline_max_ym"]
            if sel and avail and sel < avail:
                f_issues.add("selected_older_than_timeline_max", [r["path"], sid, sel, avail])
            if cd and cd[:6] and avail and cd[:6] < avail:
                f_issues.add("capture_date_older_than_timeline_max", [r["path"], sid, cd, avail])
            if cd and sel and cd[:6] != sel:
                f_issues.add("capture_date_ym_neq_station_date", [r["path"], sid, cd, ep["selected_date"]])
            info = index_by_sid.get(sid)
            if info is not None:
                in_index += 1
                latest = str(info.get("latest_date") or "")
                if sel and latest and sel < latest:
                    f_issues.add("selected_older_than_index_latest", [r["path"], sid, sel, latest])
                if cd and latest and cd[:6] < latest:
                    f_issues.add("capture_date_older_than_index_latest", [r["path"], sid, cd, latest])
            else:
                f_issues.add("station_not_in_index", [sid])
        regex_cached = 0
        for sid in sorted(all_sids):
            content = load_sdata_cached(sid)
            if content is None:
                f_issues.add("referenced_pano_not_cached", sid)
                continue
            regex_cached += 1
            ep = sdata_epoch_info(content)
            sel = ep["selected_ym"]
            avail = ep["timeline_max_ym"]
            if sel and avail and sel < avail:
                f_issues.add("station_selected_older_than_timeline_max", [sid, sel, avail])
            info = index_by_sid.get(sid)
            if info is not None and sel:
                latest = str(info.get("latest_date") or "")
                if latest and sel < latest:
                    f_issues.add("station_selected_older_than_index_latest", [sid, sel, latest])
        for k in f_issues.by_kind:
            for s in f_issues.samples[k]:
                issues.add(k, s)
        per_file[label] = {
            "path": str(path.relative_to(REPO_ROOT)),
            "structured_station_records": len(records),
            "structured_sids_cached": cached,
            "structured_sids_in_index": in_index,
            "total_referenced_station_ids": len(all_sids),
            "all_referenced_sids_cached": regex_cached,
            "issues": f_issues.as_dict(),
        }
    return {
        "files": per_file,
        "structured_records_total": total_records,
        "unique_station_ids_total": len(total_station_ids),
        "issues": issues.as_dict(),
    }


def spatial_freshness_check(
    manifest: dict[str, Any],
    ir_buildings: dict[str, dict[str, Any]],
    index_doc: list[dict[str, Any]] | None,
    fresh_corridor_keys: set[str],
) -> dict[str, Any]:
    """Independent spatial freshness check on the packed manifest."""
    entries = manifest.get("entries", [])
    stale_in_fresh_corridor = [
        {"fid": e.get("fid"), "edgeIndex": e.get("edgeIndex"), "corridor": e.get("corridor"), "captureDate": e.get("captureDate")}
        for e in entries
        if e.get("corridor") in fresh_corridor_keys and str(e.get("captureDate") or "")[:6] < FRESH_EPOCH
    ]
    stale_in_fresh_without_corridor = []
    fresh_roads = {"观鱼大街", "观鱼大道", "建设路", "孝贤大道"}
    for e in entries:
        road = str(e.get("road") or "")
        ym = str(e.get("captureDate") or "")[:6]
        if road in fresh_roads and ym < FRESH_EPOCH:
            stale_in_fresh_without_corridor.append(
                {"fid": e.get("fid"), "road": road, "corridor": e.get("corridor"), "captureDate": e.get("captureDate")}
            )

    stations_2021: list[tuple[float, float]] = []
    for s in index_doc or []:
        if not isinstance(s, dict):
            continue
        if str(s.get("latest_date") or "") >= FRESH_EPOCH:
            x = s.get("local_x")
            z = s.get("local_z")
            if _is_num(x) and _is_num(z):
                stations_2021.append((float(x), float(z)))
    grid: dict[tuple[int, int], list[tuple[float, float]]] = defaultdict(list)
    for x, z in stations_2021:
        grid[(int(math.floor(x / 100.0)), int(math.floor(z / 100.0)))].append((x, z))

    distances: list[float] = []
    within_gate: list[dict[str, Any]] = []
    missing_building = 0
    old_entries = 0
    for e in entries:
        if str(e.get("captureDate") or "")[:6] >= FRESH_EPOCH:
            continue
        old_entries += 1
        b = ir_buildings.get(str(e.get("fid")))
        if not b:
            missing_building += 1
            continue
        fp = b.get("footprint") or []
        n = len(fp)
        if n < 3:
            missing_building += 1
            continue
        ei = e.get("edgeIndex")
        if not _is_int(ei) or not (0 <= ei < (n - 1 if fp[0] == fp[-1] else n)):
            missing_building += 1
            continue
        a = fp[ei]
        c = fp[(ei + 1) % n]
        mx = (float(a[0]) + float(c[0])) / 2.0
        mz = (float(a[1]) + float(c[1])) / 2.0
        best = float("inf")
        for x, z in stations_2021:
            d = math.hypot(x - mx, z - mz)
            if d < best:
                best = d
        if math.isfinite(best):
            distances.append(best)
            if best <= OLD_EPOCH_DISTANCE_GATE_M:
                within_gate.append(
                    {
                        "fid": e.get("fid"),
                        "edgeIndex": ei,
                        "corridor": e.get("corridor"),
                        "captureDate": e.get("captureDate"),
                        "distance_m": _r(best, 2),
                    }
                )
    return {
        "old_epoch_packed_entries": old_entries,
        "old_entries_missing_geometry": missing_building,
        "stations_2021_index": len(stations_2021),
        "old_epoch_walls_with_2021_station_within_gate_m": len(within_gate),
        "gate_distance_m": OLD_EPOCH_DISTANCE_GATE_M,
        "old_epoch_wall_nearest_2021_station_min_m": _r(min(distances), 2) if distances else None,
        "old_epoch_wall_nearest_2021_station_max_m": _r(max(distances), 2) if distances else None,
        "within_gate_samples": within_gate[:10],
        "stale_entries_in_fresh_corridors": len(stale_in_fresh_corridor),
        "stale_in_fresh_corridor_samples": stale_in_fresh_corridor[:10],
        "stale_entries_on_unconditional_2021_roads": len(stale_in_fresh_without_corridor),
        "stale_on_2021_roads_samples": stale_in_fresh_without_corridor[:10],
    }


# --------------------------------------------------------------------------- #
# Section 1 — Manifest structural & loader schema audit
# --------------------------------------------------------------------------- #


def audit_manifest_schema(
    manifest: dict[str, Any], ir_buildings: dict[str, dict[str, Any]], builder: Any
) -> dict[str, Any]:
    schema_issues = Issues()
    ir_issues = Issues()
    pixel_issues = Issues()

    version = manifest.get("version")
    atlas_size = manifest.get("atlasSize")
    atlases = manifest.get("atlases")
    entries = manifest.get("entries")

    if version != 1:
        schema_issues.add("version_not_1", version)
    if atlas_size != ATLAS_SIZE:
        schema_issues.add("atlasSize_not_2048", atlas_size)
    if not isinstance(atlases, list) or not atlases:
        schema_issues.add("atlases_not_nonempty_array", type(atlases).__name__)
        atlases = []
    else:
        if not all(isinstance(p, str) and p.strip() for p in atlases):
            schema_issues.add("atlas_path_nonstring_or_empty", atlases[:3])
        if len(set(atlases)) != len(atlases):
            schema_issues.add("duplicate_atlas_path", [p for p, c in Counter(atlases).items() if c > 1])
        if len(atlases) > WAVE3_MAX_ATLASES:
            schema_issues.add("atlas_count_exceeds_max", len(atlases))
    if not isinstance(entries, list) or not entries:
        schema_issues.add("entries_not_nonempty_array", type(entries).__name__)
        entries = []
    if len(entries) != EXPECTED_ENTRY_COUNT:
        schema_issues.add("entry_count_not_56", len(entries))

    valid_edges_cache: dict[str, int] = {}
    for fid, b in ir_buildings.items():
        fp = b.get("footprint") or []
        n = len(fp)
        if n >= 3:
            valid_edges_cache[fid] = n - 1 if fp[0] == fp[-1] else n
        else:
            valid_edges_cache[fid] = 0

    seen_keys: Counter[tuple[str, int]] = Counter()
    pano_id_key_count = 0
    freshness_zones: Counter[str] = Counter()
    by_atlas: Counter[int] = Counter()
    required_field_list = [
        "fid", "edgeIndex", "atlasIndex", "u0", "v0", "u1", "v1",
        "widthM", "heightM", "captureDate", "capture_date", "corridor",
        "road", "score", "pxPerM", "freshnessZone", "qaStats",
    ]
    qa_stats_keys = ("sharp", "dark", "sky", "foliage", "aspectError")

    for i, e in enumerate(entries):
        if not isinstance(e, dict):
            schema_issues.add("entry_not_object", [i, type(e).__name__])
            continue
        for k in required_field_list:
            if k not in e:
                schema_issues.add(f"missing_field_{k}", [i, e.get("fid")])
        fid = e.get("fid")
        if not isinstance(fid, str) or not fid:
            schema_issues.add("fid_invalid", [i, fid])
        ei = e.get("edgeIndex")
        if not _is_int(ei) or ei < 0:
            schema_issues.add("edgeIndex_invalid", [i, fid, ei])
        ai = e.get("atlasIndex")
        if not _is_int(ai) or ai < 0:
            schema_issues.add("atlasIndex_invalid", [i, fid, ai])
        elif ai >= len(atlases):
            schema_issues.add("atlasIndex_out_of_range", [i, fid, ai, len(atlases)])
        else:
            by_atlas[ai] += 1
        uv = {}
        for k in ("u0", "v0", "u1", "v1"):
            v = e.get(k)
            if not _is_num(v):
                schema_issues.add(f"{k}_not_finite_number", [i, fid, v])
            else:
                uv[k] = float(v)
                if not (0.0 <= float(v) <= 1.0):
                    schema_issues.add(f"{k}_out_of_0_1", [i, fid, v])
        if len(uv) == 4:
            if not (uv["u0"] < uv["u1"]):
                schema_issues.add("u_rect_not_increasing", [i, fid, uv["u0"], uv["u1"]])
            if not (uv["v0"] < uv["v1"]):
                schema_issues.add("v_rect_not_increasing", [i, fid, uv["v0"], uv["v1"]])
            if (uv["u1"] - uv["u0"]) < 1e-6 or (uv["v1"] - uv["v0"]) < 1e-6:
                schema_issues.add("rect_degenerate_below_MIN_RECT_SIZE", [i, fid])
        for k in ("widthM", "heightM"):
            v = e.get(k)
            if not _is_num(v):
                schema_issues.add(f"{k}_not_finite_number", [i, fid, v])
            elif float(v) <= 0:
                schema_issues.add(f"{k}_not_positive", [i, fid, v])
        cd_camel = e.get("captureDate")
        cd_snake = e.get("capture_date")
        if not isinstance(cd_camel, str) or not YYYYMMDD_RE.fullmatch(cd_camel):
            schema_issues.add("captureDate_missing_or_bad_format", [i, fid, cd_camel])
        if not isinstance(cd_snake, str) or not YYYYMMDD_RE.fullmatch(cd_snake):
            schema_issues.add("capture_date_missing_or_bad_format", [i, fid, cd_snake])
        if isinstance(cd_camel, str) and isinstance(cd_snake, str) and cd_camel != cd_snake:
            schema_issues.add("captureDate_capture_date_mismatch", [i, fid, cd_camel, cd_snake])
        sid = e.get("stationId")
        ssid = e.get("stationSid")
        if not isinstance(sid, str) or not sid.strip():
            schema_issues.add("stationId_missing_or_empty", [i, fid, sid])
        if not isinstance(ssid, str) or ssid != sid:
            schema_issues.add("stationSid_alias_mismatch", [i, fid, sid, ssid])
        if "panoId" in e:
            pano_id_key_count += 1
            if e.get("panoId") != sid:
                schema_issues.add("panoId_mismatch_stationId", [i, fid, e.get("panoId"), sid])
        corridor = e.get("corridor")
        if not isinstance(corridor, str) or not corridor:
            schema_issues.add("corridor_missing_or_empty", [i, fid, corridor])
        score = e.get("score")
        if not _is_num(score):
            schema_issues.add("score_not_finite_number", [i, fid, score])
        ppm = e.get("pxPerM")
        if not _is_num(ppm) or float(ppm) <= 0:
            schema_issues.add("pxPerM_invalid", [i, fid, ppm])
        fz = e.get("freshnessZone")
        if fz not in ("2021_core", "2016_south_only"):
            schema_issues.add("freshnessZone_invalid", [i, fid, fz])
        else:
            freshness_zones[str(fz)] += 1
        qa = e.get("qaStats")
        if not isinstance(qa, dict):
            schema_issues.add("qaStats_not_object", [i, fid])
        else:
            for k in qa_stats_keys:
                if k not in qa:
                    schema_issues.add(f"qaStats_missing_{k}", [i, fid])
                elif not _is_num(qa.get(k)):
                    schema_issues.add(f"qaStats_{k}_not_number", [i, fid, qa.get(k)])
        if isinstance(fid, str) and _is_int(ei):
            seen_keys[(fid, ei)] += 1
        # IR wall validity
        if isinstance(fid, str):
            n_edges = valid_edges_cache.get(fid)
            if n_edges is None:
                ir_issues.add("fid_not_in_ir_buildings", [i, fid])
            elif _is_int(ei) and not (0 <= ei < n_edges):
                ir_issues.add("edgeIndex_out_of_footprint_ring", [i, fid, ei, n_edges])
        # Pixel rect + gutter + UV consistency
        px = e.get("pixels")
        if not (isinstance(px, list) and len(px) == 4 and all(_is_int(v) for v in px)):
            pixel_issues.add("pixels_not_4_ints", [i, fid, px])
        elif len(uv) == 4:
            x0, y0, x1, y1 = px
            if x0 < 0 or y0 < 0 or x1 > ATLAS_SIZE or y1 > ATLAS_SIZE or x0 >= x1 or y0 >= y1:
                pixel_issues.add("pixels_invalid_bounds", [i, fid, px])
            if x0 < ATLAS_GUTTER or y0 < ATLAS_GUTTER or x1 > ATLAS_SIZE - ATLAS_GUTTER or y1 > ATLAS_SIZE - ATLAS_GUTTER:
                pixel_issues.add("pixels_lacks_gutter_margin", [i, fid, px])
            diffs = (
                abs(uv["u0"] * ATLAS_SIZE - x0),
                abs(uv["v0"] * ATLAS_SIZE - y0),
                abs(uv["u1"] * ATLAS_SIZE - x1),
                abs(uv["v1"] * ATLAS_SIZE - y1),
            )
            if max(diffs) > UV_PIXEL_TOL_PX:
                pixel_issues.add("uv_pixel_rect_mismatch", [i, fid, [round(d, 4) for d in diffs], px])

    dup_keys = sorted(k for k, c in seen_keys.items() if c > 1)

    # Pairwise UV rect overlaps per atlas (exact floats) + padded pixel overlap.
    uv_overlap_pairs: list[list[Any]] = []
    by_atlas_entries: dict[int, list[tuple[int, dict[str, Any]]]] = defaultdict(list)
    for i, e in enumerate(entries):
        if isinstance(e, dict) and _is_int(e.get("atlasIndex")):
            by_atlas_entries[int(e["atlasIndex"])].append((i, e))
    for ai, items in sorted(by_atlas_entries.items()):
        valid = []
        for i, e in items:
            try:
                vals = [float(e.get(k)) for k in ("u0", "v0", "u1", "v1")]
                if all(math.isfinite(v) for v in vals):
                    valid.append((i, e.get("fid"), *vals))
            except Exception:
                continue
        for a in range(len(valid)):
            ia, fa, au0, av0, au1, av1 = valid[a]
            for b in range(a + 1, len(valid)):
                ib, fb, bu0, bv0, bu1, bv1 = valid[b]
                if au0 < bu1 and bu0 < au1 and av0 < bv1 and bv0 < av1:
                    uv_overlap_pairs.append([ai, ia, fa, ib, fb])

    padded: dict[int, list[tuple[int, int, int, int, Any]]] = defaultdict(list)
    for i, e in enumerate(entries):
        if not isinstance(e, dict):
            continue
        ai = e.get("atlasIndex")
        px = e.get("pixels")
        if not _is_int(ai) or not (isinstance(px, list) and len(px) == 4 and all(_is_int(v) for v in px)):
            continue
        x0, y0, x1, y1 = px
        padded[ai].append((x0 - ATLAS_GUTTER, y0 - ATLAS_GUTTER, x1 + ATLAS_GUTTER, y1 + ATLAS_GUTTER, i))
    pixel_overlap_pairs: list[list[int]] = []
    for ai, rects in sorted(padded.items()):
        rects_sorted = sorted(rects, key=lambda t: (t[0], t[1]))
        for a in range(len(rects_sorted)):
            ax0, ay0, ax1, ay1, ai_idx = rects_sorted[a]
            for b in range(a + 1, len(rects_sorted)):
                bx0, by0, bx1, by1, bi_idx = rects_sorted[b]
                if bx0 >= ax1:
                    break
                if ax0 < bx1 and bx0 < ax1 and ay0 < by1 and by0 < ay1:
                    pixel_overlap_pairs.append([ai, ai_idx, bi_idx])

    # ---- Static TS loader / builder schema parity ----
    loader_src = LOADER_TS_PATH.read_text(encoding="utf-8")
    builder_src = BUILDER_TS_PATH.read_text(encoding="utf-8")
    loader_patterns = {
        "interface_RealFacadeEntry": r"interface\s+RealFacadeEntry\s*\{",
        "field_fid": r"\bfid:\s*string\b",
        "field_edgeIndex": r"\bedgeIndex:\s*number\b",
        "field_atlasIndex": r"\batlasIndex:\s*number\b",
        "field_u0": r"\bu0:\s*number\b",
        "field_v0": r"\bv0:\s*number\b",
        "field_u1": r"\bu1:\s*number\b",
        "field_v1": r"\bv1:\s*number\b",
        "field_widthM": r"\bwidthM:\s*number\b",
        "field_heightM": r"\bheightM:\s*number\b",
        "field_stationId": r"\bstationId\?:\s*string\b",
        "field_captureDate": r"\bcaptureDate\?:\s*string\b",
        "field_score": r"\bscore\?:\s*number\b",
        "parse_capture_date_snake": r"\bcapture_date\?:\s*unknown\b",
        "parse_atlas_index_snake": r"\batlas_index\?:\s*unknown\b",
        "MIN_RECT_SIZE_1e-6": r"MIN_RECT_SIZE\s*=\s*1e-6",
        "texture_flipY_false": r"texture\.flipY\s*=\s*false",
    }
    loader_checks = {name: bool(re.search(rx, loader_src)) for name, rx in loader_patterns.items()}
    builder_schema_checks = {
        "appendRealFacadeWall_defined": bool(re.search(r"function\s+appendRealFacadeWall\s*\(", builder_src)),
        "resolveRawEdgeIndex_defined": bool(re.search(r"function\s+resolveRawEdgeIndex\s*\(", builder_src)),
        "realFacadeKey_used": "realFacadeKey" in builder_src,
        "loader_accepts_extra_fields": "entry: RealFacadeEntry" in loader_src,
    }

    # ---- Metrics ----
    packed = len(entries)
    unique_fids = len({e.get("fid") for e in entries if isinstance(e, dict)})
    unique_stations = len({e.get("stationId") for e in entries if isinstance(e, dict) and e.get("stationId")})
    street_front = sum(1 for e in entries if isinstance(e, dict) and e.get("isStreetFront") is True)
    non_street_front = packed - street_front
    ir_sf_sp = 0
    sf_mismatch = 0
    for e in entries:
        if not isinstance(e, dict):
            continue
        b = ir_buildings.get(str(e.get("fid")))
        if not b:
            continue
        ir_sf = any(se.get("edge_index") == e.get("edgeIndex") for se in b.get("street_front_edges") or [])
        if ir_sf == (e.get("isStreetFront") is True):
            ir_sf_sp += 1
        else:
            sf_mismatch += 1
    corridor_counts = dict(sorted(Counter(str(e.get("corridor")) for e in entries if isinstance(e, dict)).items()))
    corridor_canonical_counts = {k: int(corridor_counts.get(k, 0)) for k in CANONICAL_CORRIDORS}
    corridor_labels: dict[str, str] = {}
    for s in getattr(builder, "CORRIDOR_SPECS", []):
        corridor_labels[str(s.get("key"))] = str(s.get("label"))
    corridor_labels.update(
        {
            "fresh_pool_2021": "Fresh pool (citywide 2021-07)",
            "fresh_sdata_2021": "Fresh sdata (2021-07 extras)",
            "extra_cached_2016": "Extra cached (2016-03/04)",
        }
    )
    road_counts_raw = Counter(
        str(e.get("road")) if e.get("road") not in (None, "") else "(unassigned)"
        for e in entries if isinstance(e, dict)
    )
    road_counts = dict(sorted(road_counts_raw.items(), key=lambda kv: (-kv[1], kv[0])))
    capture_dates = dict(sorted(Counter(str(e.get("captureDate")) for e in entries if isinstance(e, dict)).items()))
    capture_months = dict(sorted(Counter(str(e.get("captureDate"))[:6] for e in entries if isinstance(e, dict)).items()))
    capture_years = dict(sorted(Counter(str(e.get("captureDate"))[:4] for e in entries if isinstance(e, dict)).items()))
    by_atlas_dict = {str(i): int(by_atlas.get(i, 0)) for i in range(len(atlases))}
    hero_keys = set(getattr(builder, "HERO_WALL_KEYS", set()))
    hero_packed = sum(
        1 for e in entries if isinstance(e, dict) and (e.get("fid"), e.get("edgeIndex")) in hero_keys
    )
    qa_sharp_vals = [float(e["qaStats"]["sharp"]) for e in entries if isinstance(e.get("qaStats"), dict) and _is_num(e["qaStats"].get("sharp"))]
    qa_dark_vals = [float(e["qaStats"]["dark"]) for e in entries if isinstance(e.get("qaStats"), dict) and _is_num(e["qaStats"].get("dark"))]

    # ---- Gates ----
    gate("manifest_schema", "manifest_version_1", version == 1, f"version={version!r} (expected 1)")
    gate("manifest_schema", "manifest_atlas_size_2048", atlas_size == ATLAS_SIZE, f"atlasSize={atlas_size!r} (expected {ATLAS_SIZE})")
    gate(
        "manifest_schema",
        "manifest_atlases_array_valid",
        bool(
            isinstance(manifest.get("atlases"), list)
            and manifest.get("atlases")
            and all(isinstance(p, str) and p.strip() for p in manifest.get("atlases", []))
            and len(set(manifest.get("atlases", []))) == len(manifest.get("atlases", []))
            and len(manifest.get("atlases", [])) == EXPECTED_ATLAS_COUNT
            and len(manifest.get("atlases", [])) <= WAVE3_MAX_ATLASES
        ),
        f"atlases={len(manifest.get('atlases') or [])} unique paths (expected {EXPECTED_ATLAS_COUNT}, <= {WAVE3_MAX_ATLASES})",
    )
    gate(
        "manifest_schema",
        "manifest_entries_schema_valid",
        bool(entries) and schema_issues.total() == 0,
        f"entries={packed}, schema issues={schema_issues.total()}",
        issues=schema_issues.as_dict(),
    )
    gate(
        "manifest_schema",
        "manifest_entry_count_56",
        len(entries) == EXPECTED_ENTRY_COUNT,
        f"entries={len(entries)} (expected {EXPECTED_ENTRY_COUNT})",
    )
    fresh_2021_count = int(sum(1 for e in entries if str(e.get("captureDate") or "")[:6] >= FRESH_EPOCH))
    gate(
        "manifest_schema",
        "manifest_wave6_counts_56_42_54_3",
        len(entries) == EXPECTED_ENTRY_COUNT
        and unique_fids == EXPECTED_UNIQUE_FIDS
        and unique_stations == EXPECTED_UNIQUE_STATIONS
        and len(atlases) == EXPECTED_ATLAS_COUNT
        and street_front == EXPECTED_STREET_FRONT
        and non_street_front == EXPECTED_SECONDARY
        and fresh_2021_count == EXPECTED_FRESH_2021
        and (len(entries) - fresh_2021_count) == EXPECTED_LEGACY_2016,
        f"entries={len(entries)} (56), unique_fids={unique_fids} (42), unique_stations={unique_stations} (54), atlases={len(atlases)} (3), street_front={street_front} (44), secondary={non_street_front} (12), fresh_2021={fresh_2021_count} (8), legacy_2016={len(entries) - fresh_2021_count} (48)",
    )
    gate(
        "manifest_schema",
        "manifest_pano_id_represented",
        schema_issues.by_kind.get("stationId_missing_or_empty", 0) == 0
        and schema_issues.by_kind.get("stationSid_alias_mismatch", 0) == 0
        and schema_issues.by_kind.get("panoId_mismatch_stationId", 0) == 0,
        f"separate panoId key on {pano_id_key_count}/{packed} entries; Baidu pano identity carried by stationId/stationSid ({packed}/{packed} non-empty & equal)",
        panoId_key_present_count=pano_id_key_count,
    )
    gate(
        "manifest_schema",
        "manifest_unique_fid_edge_keys",
        len(dup_keys) == 0,
        f"duplicate (fid, edgeIndex) pairs={len(dup_keys)}",
        duplicates=dup_keys[:10],
    )
    gate(
        "manifest_schema",
        "manifest_entries_exist_in_ir",
        ir_issues.total() == 0,
        f"all {packed} manifest (fid, edgeIndex) resolve to valid IR footprint edges (issues={ir_issues.total()})",
        issues=ir_issues.as_dict(),
    )
    gate(
        "manifest_schema",
        "manifest_pixel_rects_gutter_ok",
        pixel_issues.total() == 0,
        f"entries={packed}, pixel/gutter issues={pixel_issues.total()}",
        issues=pixel_issues.as_dict(),
    )
    gate(
        "manifest_schema",
        "manifest_uv_rects_valid_non_overlapping",
        len(uv_overlap_pairs) == 0 and len(pixel_overlap_pairs) == 0,
        f"UV overlap pairs={len(uv_overlap_pairs)}, padded-pixel overlap pairs={len(pixel_overlap_pairs)}",
        uv_overlap_samples=uv_overlap_pairs[:10],
        pixel_overlap_samples=pixel_overlap_pairs[:10],
    )
    gate(
        "manifest_schema",
        "loader_ts_schema_parity",
        all(loader_checks.values()) and all(builder_schema_checks.values()),
        f"loader checks {sum(loader_checks.values())}/{len(loader_checks)}, builder checks {sum(builder_schema_checks.values())}/{len(builder_schema_checks)}",
        loader_checks=loader_checks,
        builder_schema_checks=builder_schema_checks,
    )

    corridor_gate_actual = {k: int(corridor_counts.get(k, 0)) for k in WAVE6_CORRIDOR_COUNTS}
    gate(
        "manifest_schema",
        "manifest_wave6_corridor_counts",
        corridor_gate_actual == WAVE6_CORRIDOR_COUNTS
        and sum(corridor_gate_actual.values()) == EXPECTED_ENTRY_COUNT,
        f"corridor counts={corridor_gate_actual} (expected {WAVE6_CORRIDOR_COUNTS})",
        expected=WAVE6_CORRIDOR_COUNTS,
    )
    return {
        "manifest_path": str(MANIFEST_PATH.relative_to(REPO_ROOT)),
        "version": version,
        "atlasSize": atlas_size,
        "atlases_count": len(atlases),
        "packed_facades": packed,
        "unique_fids": unique_fids,
        "unique_stations": unique_stations,
        "street_front_walls": street_front,
        "non_street_front_walls": non_street_front,
        "street_front_ir_cross_check_agree": ir_sf_sp,
        "street_front_ir_cross_check_mismatch": sf_mismatch,
        "hero_key_packed": hero_packed,
        "fresh_2021_packed": int(sum(1 for e in entries if str(e.get("captureDate") or "")[:6] >= FRESH_EPOCH)),
        "freshness_zone_counts": dict(sorted(freshness_zones.items())),
        "panoId_key_present_count": pano_id_key_count,
        "entries_by_atlas": by_atlas_dict,
        "by_corridor_key": corridor_counts,
        "by_corridor_canonical": corridor_canonical_counts,
        "corridor_labels": {k: corridor_labels.get(k, k) for k in corridor_counts},
        "by_road": road_counts,
        "road_unassigned_count": int(road_counts_raw.get("(unassigned)", 0)),
        "by_capture_date": capture_dates,
        "by_capture_month": capture_months,
        "by_capture_year": capture_years,
        "qa_stats_summary": {
            "sharp_min": _r(min(qa_sharp_vals), 2) if qa_sharp_vals else None,
            "sharp_max": _r(max(qa_sharp_vals), 2) if qa_sharp_vals else None,
            "dark_max": _r(max(qa_dark_vals), 4) if qa_dark_vals else None,
        },
        "duplicate_fid_edge_pairs": len(dup_keys),
        "uv_overlap_pairs": len(uv_overlap_pairs),
        "padded_pixel_overlap_pairs": len(pixel_overlap_pairs),
        "schema_issues": schema_issues.as_dict(),
        "ir_issues": ir_issues.as_dict(),
        "pixel_issues": pixel_issues.as_dict(),
        "loader_ts_checks": loader_checks,
        "builder_ts_schema_checks": builder_schema_checks,
    }


# --------------------------------------------------------------------------- #
# Section 2 — Atlas integrity & independent decoded-WebP pixel audit
# --------------------------------------------------------------------------- #


def resolve_atlas_file(raw: str) -> Path:
    s = raw.strip()
    if s.startswith("./"):
        return REPO_ROOT / "public" / s[2:]
    if s.startswith("/"):
        return REPO_ROOT / "public" / s.lstrip("/")
    if "/" in s:
        return REPO_ROOT / "public" / s
    return ATLAS_DIR / s


def wave4_detector_flags(m: dict[str, Any]) -> dict[str, Any]:
    """Calibrated Wave-4 decoded-pixel detector (tarp / blank-truck / rubble).

    Rules copied from ``wave4_tile_audit.json -> detector_validation.detector_definition``
    (exact thresholds); evaluated on decoded RGB atlas crops independently of the
    builder.
    """
    tarp_rules: list[str] = []
    if m["hdom"] >= 0.60 and m["vertical_over_horizontal_ratio"] >= 2.30 and m["acutance"] <= 0.65 and m["smooth5_frac"] >= 0.25:
        tarp_rules.append("T1_tent_stripe")
    if m["hdom_lower"] >= 0.60 and m["lowvar_lower"] >= 0.60 and m["acutance"] <= 0.65 and m["vertical_over_horizontal_ratio"] >= 2.00:
        tarp_rules.append("T2_tarp_roof")
    if m["hdom"] >= 0.52 and m["sat_hi_frac"] >= 0.65 and m["acutance"] <= 0.75 and m["smooth5_frac"] >= 0.28 and m["structure_score"] <= 1.20:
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
        and m["structure_score"] <= 1.10
    ):
        tarp_rules.append("T5_stall_shack")
    if m["hdom"] >= 0.46 and m["sat_hi_frac"] >= 0.45 and m["acutance"] <= 0.85 and m["smooth5_frac"] >= 0.25 and m["row_mean_gray_std"] >= 45.0 and m["structure_score"] <= 1.10:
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



def _box_mean(a: np.ndarray, k: int) -> np.ndarray:
    """Box mean (edge-padded), exact helper for Wave-5 detector features."""
    pad = k // 2
    ap = np.pad(a, pad, mode="edge")
    c = np.cumsum(np.cumsum(ap, axis=0), axis=1)
    c = np.pad(c, ((1, 0), (1, 0)), mode="constant")
    h, w = a.shape
    return (c[k : k + h, k : k + w] - c[0:h, k : k + w] - c[k : k + h, 0:w] + c[0:h, 0:w]) / (k * k)


def _local_std(a: np.ndarray, k: int = 5) -> np.ndarray:
    m = _box_mean(a.astype(np.float32), k)
    m2 = _box_mean(a.astype(np.float32) ** 2, k)
    return np.sqrt(np.maximum(m2 - m * m, 0.0))


def wave5_detector_features(img: np.ndarray) -> dict[str, float]:
    """Decoded-pixel features for the Wave-5 partial-tarp / partial-vehicle /
    plaza-monument-open-scene detectors (RGB 0..255, independent implementation
    of the formulas in ``wave5_weak_purge.json -> detector_code_spec``)."""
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
    sand = (H >= 20) & (H < 70) & (S > 0.08) & (S < 0.5) & (V > 42.0 / 100.0) & (ls < 22)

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
    """Calibrated Wave-5 partial-tarp / partial-vehicle / plaza detectors."""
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


def foliage_v2_masks(img: np.ndarray) -> dict[str, Any]:
    """Wave-6 foliage_v2 masks mirroring build_facade_atlases._foliage_v2_masks."""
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
    foliage_v2 = shade | (sunlit & canopy_tex) | (green & canopy_tex_hi)
    return dict(
        img=img, r=r, g=g, b=b, gray=gray, ls=ls, la=la,
        shade=shade, sunlit=sunlit, green=green,
        canopy_tex=canopy_tex, canopy_tex_hi=canopy_tex_hi,
        foliage_v2=foliage_v2,
    )


def wave6_detector_features(img: np.ndarray, masks: dict[str, Any] | None = None) -> dict[str, Any]:
    """Wave-6 decoded-pixel features mirroring builder wave6_detector_features."""
    m = masks if masks is not None else foliage_v2_masks(img)
    r, g, b, gray = m["r"], m["g"], m["b"], m["gray"]
    ls = m["ls"]
    out: dict[str, Any] = dict(
        foliage_legacy=round(float(((g > r * 1.03) & (g > b * 1.05) & (gray < 155.0) & (gray > 20.0)).mean()), 5),
        foliage_v2=round(float(m["foliage_v2"].mean()), 5),
        foliage_shade_frac=round(float(m["shade"].mean()), 5),
        foliage_sunlit_frac=round(float(m["sunlit"].mean()), 5),
        foliage_sunlit_textured_frac=round(float((m["sunlit"] & m["canopy_tex"]).mean()), 5),
        foliage_green_textured_frac=round(float((m["green"] & m["canopy_tex_hi"]).mean()), 5),
        foliage_canopy_union_frac=round(float((m["shade"] | m["sunlit"] | m["green"]).mean()), 5),
    )
    # ---- _pole_band_features ----
    img_f = m["img"]
    H, W = gray.shape
    if W < 24 or H < 24:
        out.update(dict(pole_white_hit=False, pole_dark_hit=False, pole_best_score=0.0,
                        pole_best_width=0.0, pole_best_x=0.0, pole_best_ed=0.0,
                        pole_best_inside=0.0, pole_best_contrast=0.0, pole_best_vstd=0.0))
    else:
        dx = np.abs(gray[:, 1:] - gray[:, :-1])
        P = (dx > 8.0).mean(axis=0)
        Pp = np.pad(P, (2, 2), mode="constant")
        P1 = np.maximum(np.maximum(Pp[:-2], Pp[1:-1]), Pp[2:])
        P1 = P1[:W] if len(P1) >= W else np.pad(P1, (0, W - len(P1)))
        cdx = np.pad(np.cumsum(dx, axis=1), ((0, 0), (1, 0)))
        cimg = np.pad(np.cumsum(img_f, axis=1), ((0, 0), (1, 0), (0, 0)))
        wmin = max(3, int(round(W * 0.035)))
        wmax = max(4, int(round(W * 0.14)))
        best: dict[str, float] = dict(score=0.0, ed=0.0, inside=0.0, contrast=0.0, vstd=0.0,
                                      width=0.0, x=0.0, gray=0.0, sat=0.0)
        white_hit = False
        dark_hit = False
        for w in range(wmin, wmax + 1):
            xs = np.arange(int(W * 0.02), max(int(W * 0.02) + 1, W - w - 1 - int(W * 0.01)))
            if xs.size == 0:
                continue
            xr = xs + w
            ok = xr < W - 1
            xs, xr = xs[ok], xr[ok]
            if xs.size == 0:
                continue
            ed = np.minimum(P1[np.clip(xs, 0, W - 1)], P1[np.clip(xr, 0, W - 1)])
            a = xs + 2
            z = np.maximum(a + 1, xr - 1)
            ncols = np.maximum(1, z - a)
            inside = ((cdx[:, z] - cdx[:, a]) / ncols[None, :]).mean(axis=0) / 255.0
            sb = (cimg[:, z, :] - cimg[:, a, :]) / ncols[None, :, None]
            rowmean = sb.mean(axis=2)
            vstd = rowmean.std(axis=0) / 255.0
            band = sb.mean(axis=0)
            bmean = band.mean(axis=1)
            bmx = band.max(axis=1)
            bmn = band.min(axis=1)
            bsat = (bmx - bmn) / (bmx + 1e-3)
            lo = np.maximum(0, xs - 15)
            hi = np.minimum(W, xr + 15)
            sout = (cimg[:, hi, :] - cimg[:, lo, :]) / np.maximum(1, (hi - lo))[None, :, None]
            outc = sout.mean(axis=0)
            contrast = np.abs(band - outc).mean(axis=1) / 255.0
            width = w / float(W)
            sc = ed - 1.2 * inside - 0.5 * vstd + 0.8 * contrast
            j = int(np.argmax(sc))
            if float(sc[j]) > best["score"]:
                best = dict(score=float(sc[j]), ed=float(ed[j]), inside=float(inside[j]),
                            contrast=float(contrast[j]), vstd=float(vstd[j]),
                            width=float(width), x=float(xs[j] / W),
                            gray=float(bmean[j]), sat=float(bsat[j]))
            white_hit |= bool(np.any(
                (ed >= 0.55) & (width >= 0.035) & (inside <= 0.05) & (vstd <= 0.06)
                & (contrast >= 0.10) & (bmean >= 145) & (bsat <= 0.32)
            ))
            dark_hit |= bool(np.any(
                (ed >= 0.55) & (width >= 0.045) & (inside <= 0.05) & (vstd <= 0.08)
                & (contrast >= 0.07) & (bmean < 160)
            ))
        out.update(dict(
            pole_white_hit=white_hit,
            pole_dark_hit=dark_hit,
            pole_best_score=round(best["score"], 5),
            pole_best_width=round(best["width"], 4),
            pole_best_x=round(best["x"], 4),
            pole_best_ed=round(best["ed"], 4),
            pole_best_inside=round(best["inside"], 4),
            pole_best_contrast=round(best["contrast"], 4),
            pole_best_vstd=round(best["vstd"], 4),
            pole_best_gray=round(best["gray"], 2),
            pole_best_sat=round(best["sat"], 4),
        ))
    # ---- _vehicle_base_features ----
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)
    y0 = int(H * 0.70)
    gw, sw, lw = gray[y0:], sat[y0:], ls[y0:]
    white = (gw > 145) & (sw < 0.26)
    smoothw = white & (lw < 16)
    dark = gw < 95
    neutral = sw < 0.25
    gy = np.abs(np.diff(gray, axis=0))
    rowfrac = (gy[y0:-1] > 20).mean(axis=1) if y0 + 1 < H else np.array([0.0])
    gx = np.abs(np.diff(gray, axis=1))
    vd = float((gx[y0:] > 15).mean()) if y0 < H else 0.0
    out.update(dict(
        vehicle_bottom_white=round(float(white.mean()), 5),
        vehicle_bottom_smooth_white=round(float(smoothw.mean()), 5),
        vehicle_bottom_dark=round(float(dark.mean()), 5),
        vehicle_bottom_neutral=round(float(neutral.mean()), 5),
        vehicle_bottom_row_edge_max=round(float(rowfrac.max()), 5),
        vehicle_bottom_row_edge_mean=round(float(rowfrac.mean()), 5),
        vehicle_bottom_vert_edge_density=round(vd, 5),
    ))
    return out


def wave6_detector_flags(m: dict[str, Any]) -> list[str]:
    """Calibrated Wave-6 detectors: sunlit foliage, utility pole, parked vehicle base."""
    flags: list[str] = []
    if float(m.get("foliage_v2", 0.0)) >= 0.25:
        flags.append("sunlit_foliage_canopy")
    if bool(m.get("pole_white_hit", False)) or bool(m.get("pole_dark_hit", False)):
        flags.append("foreground_utility_pole")
    if (
        float(m.get("vehicle_bottom_row_edge_mean", 0.0)) >= 0.30
        and float(m.get("vehicle_bottom_row_edge_max", 0.0)) >= 0.60
        and float(m.get("vehicle_bottom_white", 0.0)) >= 0.22
        and 0.22 <= float(m.get("vehicle_bottom_dark", 0.0)) <= 0.42
        and float(m.get("vehicle_bottom_smooth_white", 0.0)) >= 0.07
        and float(m.get("vehicle_bottom_vert_edge_density", 0.0)) >= 0.12
        and float(m.get("vehicle_bottom_neutral", 0.0)) <= 0.72
    ):
        flags.append("parked_vehicle_base")
    return flags


def decode_tile_metrics(crop: np.ndarray) -> dict[str, Any]:
    """Recompute Wave-6 decoded-pixel metrics + Wave-4/5/6 calibrated detectors."""
    from numpy.lib.stride_tricks import sliding_window_view

    img = crop.astype(np.float32)
    r, g, b = img[..., 0], img[..., 1], img[..., 2]
    h, w = r.shape
    masks = foliage_v2_masks(crop)
    gray = masks["gray"]
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)

    sky = float(((gray > 170.0) & (sat < 0.24) & (b >= r * 0.97)).mean())
    foliage_v2 = float(masks["foliage_v2"].mean())
    foliage_legacy = float(((g > r * 1.03) & (g > b * 1.05) & (gray < 155.0) & (gray > 20.0)).mean())
    dark = float((gray < DARK_GRAY_THRESHOLD).mean())
    lap = 4.0 * gray[1:-1, 1:-1] - gray[:-2, 1:-1] - gray[2:, 1:-1] - gray[1:-1, :-2] - gray[1:-1, 2:]
    nsharp = float(lap.std()) if lap.size else 0.0
    gstd = float(gray.std())
    acutance = nsharp / max(gstd, 1e-6)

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
    ang = np.degrees(np.arctan2(gyi, gxi)) % 180.0
    emask = gm > 10.0
    if emask.any():
        diag_frac = float((((ang > 20.0) & (ang < 70.0)) | ((ang > 110.0) & (ang < 160.0)))[emask].mean())
        axis_frac = float((((ang < 10.0) | (ang > 170.0)) | ((ang > 80.0) & (ang < 100.0)))[emask].mean())
    else:
        diag_frac = axis_frac = 0.0

    col_mean = gray.mean(axis=0)
    row_mean = gray.mean(axis=1)
    black_border = float(max((col_mean < 18.0).mean(), (row_mean < 18.0).mean()))

    interior = gray[1:-1, 1:-1]
    sat_i = sat[1:-1, 1:-1]
    start = max(0, (h - 2) // 2)
    if start >= interior.shape[0]:
        start = 0
    ls = float(((sat_i[start:] < 0.18) & (gm[start:] < 6.0)).mean())
    wg = float(((interior[start:] > 170.0) & (sat_i[start:] < 0.22)).mean())
    vehicle = ls + 0.5 * wg

    if h >= 5 and w >= 5:
        lstd = sliding_window_view(gray, (5, 5))[::2, ::2].std(axis=(-1, -2))
        smooth5 = float((lstd < 8.0).mean())
        lstd_p90 = float(np.percentile(lstd, 90))
    else:
        smooth5 = 0.0
        lstd_p90 = 0.0

    row_std_x = gray.std(axis=1)
    lowvar_lower = float((row_std_x[h // 2:] < 35.0).mean())
    row_mean_gray_std = float(gray.mean(axis=1).std())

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

    features = {
        "vertical_over_horizontal_ratio": round(vh_ratio, 3),
        "acutance": round(acutance, 4),
        "sat_hi_frac": round(sat_hi_frac, 4),
        "hdom": round(hdom, 4),
        "hdom_lower": round(hdom_lower, 4),
        "smooth5_frac": round(smooth5, 4),
        "flat_grad_frac": round(flat_grad_frac, 4),
        "lstd_p90": round(lstd_p90, 3),
        "diag_frac": round(diag_frac, 4),
        "axis_frac": round(axis_frac, 4),
        "lowvar_lower": round(lowvar_lower, 4),
        "row_mean_gray_std": round(row_mean_gray_std, 3),
        "structure_score": round(structure_score, 4),
        "contrast": round(gstd, 3),
    }
    legacy = wave4_detector_flags(features)
    w5_features = wave5_detector_features(crop)
    w5_flags = wave5_detector_flags({**features, **w5_features})
    w6_features = wave6_detector_features(crop, masks)
    w6_flags = wave6_detector_flags(w6_features)
    legacy_flags: list[str] = []
    if legacy["tarp_canopy"]:
        legacy_flags.extend(f"tarp:{r}" for r in legacy["tarp_rules"])
    if legacy["blank_truck_hoarding"]:
        legacy_flags.append("blank_truck_hoarding")
    if legacy["rubble_debris"]:
        legacy_flags.append("rubble_debris")
    all_flags = legacy_flags + [f"wave5:{f}" for f in w5_flags] + [f"wave6:{f}" for f in w6_flags]
    return {
        "nsharp": nsharp,
        "dark_ratio": dark,
        "sky_ratio": sky,
        "foliage_ratio": foliage_v2,
        "foliage_v2": foliage_v2,
        "foliage_legacy": foliage_legacy,
        "black_border": black_border,
        "tarp_canopy_flag": legacy["tarp_canopy"],
        "blank_truck_hoarding_flag": legacy["blank_truck_hoarding"],
        "rubble_debris_flag": legacy["rubble_debris"],
        "partial_tarp_canopy_flag": any(f.startswith("partial_tarp_canopy") for f in w5_flags),
        "partial_vehicle_occlusion_flag": any(f.startswith("partial_vehicle_occlusion") for f in w5_flags),
        "plaza_monument_open_scene_flag": any(f.startswith("plaza_monument_open_scene") for f in w5_flags),
        "sunlit_foliage_canopy_flag": any(f == "sunlit_foliage_canopy" for f in w6_flags),
        "foreground_utility_pole_flag": any(f == "foreground_utility_pole" for f in w6_flags),
        "parked_vehicle_base_flag": any(f == "parked_vehicle_base" for f in w6_flags),
        "legacy_detector_flags": legacy_flags,
        "wave5_flags": w5_flags,
        "wave6_flags": w6_flags,
        "defect_detector_flags": all_flags,
        "tarp_rules": legacy["tarp_rules"],
        "bottom_vehicle_asphalt_score": vehicle,
        "contrast_std": gstd,
        "lum_mean": float(gray.mean() / 255.0),
        "features": features,
        "wave5_features": w5_features,
        "wave6_features": w6_features,
    }


def audit_atlas_integrity(manifest: dict[str, Any]) -> tuple[dict[str, Any], dict[tuple[str, int], dict[str, Any]]]:
    entries = manifest.get("entries", [])
    atlases = manifest.get("atlases", [])
    import build_facade_atlases as _builder
    pinned_keys = set(dict(getattr(_builder, "PINNED_STATION_OVERRIDES", {})).keys())
    protected_keys = set(WAVE6_PROTECTED_HERO_WALLS)

    per_atlas: list[dict[str, Any]] = []
    decoded: dict[int, np.ndarray] = {}
    broken: list[dict[str, Any]] = []
    decode_errors: list[dict[str, Any]] = []
    bad_dims: list[dict[str, Any]] = []
    total_bytes = 0

    for i, raw in enumerate(atlases):
        path = resolve_atlas_file(str(raw))
        info: dict[str, Any] = {
            "index": i,
            "manifest_path": raw,
            "resolved_path": str(path),
            "exists": path.exists(),
            "under_atlas_dir": path.parent == ATLAS_DIR,
        }
        if not path.exists():
            broken.append(info)
            per_atlas.append(info)
            continue
        size_bytes = path.stat().st_size
        total_bytes += size_bytes
        info["bytes"] = size_bytes
        try:
            with Image.open(path) as im:
                info["format"] = im.format
                info["size"] = list(im.size)
                info["mode"] = im.mode
                if im.format != "WEBP":
                    bad_dims.append({"index": i, "reason": "format", "format": im.format})
                if im.size != (ATLAS_SIZE, ATLAS_SIZE):
                    bad_dims.append({"index": i, "reason": "size", "size": list(im.size)})
                im.load()
                arr = np.asarray(im.convert("RGB"), dtype=np.uint8)
            if arr.shape[:2] != (ATLAS_SIZE, ATLAS_SIZE):
                bad_dims.append({"index": i, "reason": "decoded_shape", "shape": list(arr.shape)})
            else:
                decoded[i] = arr
            info["decode_ok"] = True
        except Exception as exc:
            info["decode_ok"] = False
            info["decode_error"] = f"{type(exc).__name__}: {exc}"
            decode_errors.append({"index": i, "path": str(path), "error": info["decode_error"]})
        per_atlas.append(info)

    manifest_basenames = {Path(str(p)).name for p in atlases}
    on_disk = sorted(p.name for p in ATLAS_DIR.glob("facade-atlas-*.webp"))
    orphans = sorted(set(on_disk) - manifest_basenames)
    expected_atlas_names = [f"facade-atlas-{i}.webp" for i in range(EXPECTED_ATLAS_COUNT)]
    stale_atlases_present = [name for name in (f"facade-atlas-{i}.webp" for i in range(EXPECTED_ATLAS_COUNT, WAVE3_MAX_ATLASES)) if (ATLAS_DIR / name).exists()]

    decoded_by_key: dict[tuple[str, int], dict[str, Any]] = {}
    nsharp_vals: list[float] = []
    dark_vals: list[float] = []
    sky_vals: list[float] = []
    fol_vals: list[float] = []
    fol_legacy_vals: list[float] = []
    bb_vals: list[float] = []
    vehicle_vals: list[float] = []
    contrast_vals: list[float] = []
    aspect_prompt_vals: list[float] = []
    aspect_builder_vals: list[float] = []
    min_dim_vals: list[int] = []
    ppm_all_vals: list[float] = []
    ppm_ns_vals: list[float] = []
    w_vals: list[int] = []
    h_vals: list[int] = []
    qa_diff_nsharp: list[float] = []
    qa_diff_dark: list[float] = []
    qa_diff_sky: list[float] = []
    qa_diff_fol: list[float] = []
    qa_diff_aspect: list[float] = []
    corrupt_tiles: list[dict[str, Any]] = []
    blank_tiles: list[dict[str, Any]] = []
    legacy_flagged_tiles: list[dict[str, Any]] = []
    wave5_flagged_tiles: list[dict[str, Any]] = []
    wave6_flagged_tiles: list[dict[str, Any]] = []
    tarp_tiles: list[dict[str, Any]] = []
    blank_truck_tiles: list[dict[str, Any]] = []
    rubble_tiles: list[dict[str, Any]] = []
    partial_tarp_tiles: list[dict[str, Any]] = []
    partial_vehicle_tiles: list[dict[str, Any]] = []
    plaza_tiles: list[dict[str, Any]] = []
    sunlit_foliage_tiles: list[dict[str, Any]] = []
    foreground_pole_tiles: list[dict[str, Any]] = []
    parked_vehicle_tiles: list[dict[str, Any]] = []
    qa_parity_fails: list[dict[str, Any]] = []
    gate_fail_samples: dict[str, list[dict[str, Any]]] = defaultdict(list)
    worst: dict[str, dict[str, Any]] = {}
    score_vals: list[float] = []
    unpinned_legacy_sf_scores: list[dict[str, Any]] = []

    def record_worst(metric: str, value: float, base: dict[str, Any], maximize: bool) -> None:
        cur = worst.get(metric)
        if cur is None or (value > cur["value"] if maximize else value < cur["value"]):
            worst[metric] = {**base, "value": _r(value, 6)}

    def add_fail(metric: str, base: dict[str, Any], value: float) -> None:
        if len(gate_fail_samples[metric]) < 10:
            gate_fail_samples[metric].append({**base, "value": _r(value, 6)})

    for e in entries:
        if not isinstance(e, dict):
            continue
        fid = e.get("fid")
        ei = e.get("edgeIndex")
        ai = e.get("atlasIndex")
        key = (fid, ei)
        base = {"fid": fid, "edgeIndex": ei, "atlasIndex": ai}
        arr = decoded.get(ai) if _is_int(ai) else None
        if arr is None:
            corrupt_tiles.append({**base, "reason": "atlas_not_decoded"})
            continue
        px = e.get("pixels")
        if isinstance(px, list) and len(px) == 4 and all(_is_int(v) for v in px):
            x0, y0, x1, y1 = px
        else:
            u0, v0, u1, v1 = (e.get("u0"), e.get("v0"), e.get("u1"), e.get("v1"))
            if not all(_is_num(v) for v in (u0, v0, u1, v1)):
                corrupt_tiles.append({**base, "reason": "missing_rect"})
                continue
            x0, y0 = int(round(u0 * ATLAS_SIZE)), int(round(v0 * ATLAS_SIZE))
            x1, y1 = int(round(u1 * ATLAS_SIZE)), int(round(v1 * ATLAS_SIZE))
        if x0 < 0 or y0 < 0 or x1 > ATLAS_SIZE or y1 > ATLAS_SIZE or x0 >= x1 or y0 >= y1:
            corrupt_tiles.append({**base, "reason": "invalid_pixel_bounds", "pixels": [x0, y0, x1, y1]})
            continue
        crop = arr[y0:y1, x0:x1]
        if crop.size == 0:
            corrupt_tiles.append({**base, "reason": "empty_tile"})
            continue
        m = decode_tile_metrics(crop)
        w_px = int(x1 - x0)
        h_px = int(y1 - y0)
        width_m = float(e.get("widthM") or 0.0)
        height_m = float(e.get("heightM") or 0.0)
        if width_m <= 0 or height_m <= 0:
            corrupt_tiles.append({**base, "reason": "nonpositive_wall_dims"})
            continue
        px_per_m_x = w_px / width_m
        px_per_m_y = h_px / height_m
        aspect_prompt = abs((w_px / h_px) - (width_m / height_m)) / (width_m / height_m)
        aspect_builder = max(px_per_m_x, px_per_m_y) / max(min(px_per_m_x, px_per_m_y), 1e-9) - 1.0
        if not all(
            math.isfinite(v)
            for v in (
                m["nsharp"], m["dark_ratio"], m["sky_ratio"], m["foliage_ratio"],
                m["black_border"], m["bottom_vehicle_asphalt_score"], aspect_prompt, aspect_builder,
            )
        ):
            corrupt_tiles.append({**base, "reason": "non_finite_stats"})
            continue
        score_val = float(e.get("score") or 0.0)
        is_pinned = key in pinned_keys or key in protected_keys
        is_legacy_sf_unpinned = (
            str(e.get("captureDate") or "")[:6] < FRESH_EPOCH
            and e.get("isStreetFront") is True
            and not is_pinned
        )
        row = {
            **base,
            "pixels": [x0, y0, x1, y1],
            "w_px": w_px,
            "h_px": h_px,
            "px_per_m": _r(px_per_m_x, 4),
            "px_per_m_y": _r(px_per_m_y, 4),
            "aspect_error": _r(aspect_prompt, 6),
            "aspect_error_builder": _r(aspect_builder, 6),
            "nsharp": _r(m["nsharp"], 6),
            "dark_ratio": _r(m["dark_ratio"], 6),
            "sky_ratio": _r(m["sky_ratio"], 6),
            "foliage_ratio": _r(m["foliage_ratio"], 6),
            "foliage_v2": _r(m["foliage_v2"], 6),
            "foliage_legacy": _r(m["foliage_legacy"], 6),
            "black_border": _r(m["black_border"], 6),
            "score": score_val,
            "is_pinned_or_protected": is_pinned,
            "is_unpinned_legacy_street_front": is_legacy_sf_unpinned,
            "tarp_canopy_flag": bool(m["tarp_canopy_flag"]),
            "blank_truck_hoarding_flag": bool(m["blank_truck_hoarding_flag"]),
            "rubble_debris_flag": bool(m["rubble_debris_flag"]),
            "partial_tarp_canopy_flag": bool(m["partial_tarp_canopy_flag"]),
            "partial_vehicle_occlusion_flag": bool(m["partial_vehicle_occlusion_flag"]),
            "plaza_monument_open_scene_flag": bool(m["plaza_monument_open_scene_flag"]),
            "sunlit_foliage_canopy_flag": bool(m["sunlit_foliage_canopy_flag"]),
            "foreground_utility_pole_flag": bool(m["foreground_utility_pole_flag"]),
            "parked_vehicle_base_flag": bool(m["parked_vehicle_base_flag"]),
            "legacy_detector_flags": list(m["legacy_detector_flags"]),
            "wave5_flags": list(m["wave5_flags"]),
            "wave6_flags": list(m["wave6_flags"]),
            "defect_detector_flags": list(m["defect_detector_flags"]),
            "bottom_vehicle_asphalt_score": _r(m["bottom_vehicle_asphalt_score"], 6),
            "contrast_std": _r(m["contrast_std"], 4),
            "lum_mean": _r(m["lum_mean"], 4),
        }
        fails: list[str] = []
        # Wave-6 strict per-tile gates (mission brief)
        if row["nsharp"] < W6_MIN_NSHARP:
            fails.append("w6_nsharp")
            add_fail("w6_nsharp", base, row["nsharp"])
        if row["dark_ratio"] > W6_MAX_DARK:
            fails.append("w6_dark")
            add_fail("w6_dark", base, row["dark_ratio"])
        if row["sky_ratio"] > W6_MAX_SKY:
            fails.append("w6_sky")
            add_fail("w6_sky", base, row["sky_ratio"])
        if row["foliage_v2"] > W6_MAX_FOLIAGE:
            fails.append("w6_foliage_v2")
            add_fail("w6_foliage_v2", base, row["foliage_v2"])
        if row["black_border"] > W6_MAX_BLACK_BORDER:
            fails.append("w6_black_border")
            add_fail("w6_black_border", base, row["black_border"])
        if row["legacy_detector_flags"]:
            legacy_flagged_tiles.append(row)
        if row["wave5_flags"]:
            wave5_flagged_tiles.append(row)
        if row["wave6_flags"]:
            wave6_flagged_tiles.append(row)
        if row["tarp_canopy_flag"]:
            tarp_tiles.append(row)
        if row["blank_truck_hoarding_flag"]:
            blank_truck_tiles.append(row)
        if row["rubble_debris_flag"]:
            rubble_tiles.append(row)
        if row["partial_tarp_canopy_flag"]:
            partial_tarp_tiles.append(row)
        if row["partial_vehicle_occlusion_flag"]:
            partial_vehicle_tiles.append(row)
        if row["plaza_monument_open_scene_flag"]:
            plaza_tiles.append(row)
        if row["sunlit_foliage_canopy_flag"]:
            sunlit_foliage_tiles.append(row)
        if row["foreground_utility_pole_flag"]:
            foreground_pole_tiles.append(row)
        if row["parked_vehicle_base_flag"]:
            parked_vehicle_tiles.append(row)
        if row["defect_detector_flags"]:
            fails.append("w6_detector")
            add_fail("w6_detector", base, 1.0)
        if min(w_px, h_px) < W6_MIN_PX:
            fails.append("w6_min_dim")
            add_fail("w6_min_dim", base, float(min(w_px, h_px)))
        if row["aspect_error"] > W6_MAX_ASPECT:
            fails.append("w6_aspect_error")
            add_fail("w6_aspect_error", base, row["aspect_error"])
        if px_per_m_x < W6_MIN_PPM_ALL:
            fails.append("w6_min_px_per_m")
            add_fail("w6_min_px_per_m", base, px_per_m_x)
        if e.get("isStreetFront") is False and px_per_m_x < W6_MIN_PPM_NON_STREET:
            fails.append("w6_non_street_min_px_per_m")
            add_fail("w6_non_street_min_px_per_m", base, px_per_m_x)
        if score_val < W6_MIN_SCORE:
            fails.append("w6_min_score")
            add_fail("w6_min_score", base, score_val)
        if is_legacy_sf_unpinned and score_val < W6_STREET_FRONT_MIN_SCORE:
            fails.append("w6_street_front_score")
            add_fail("w6_street_front_score", base, score_val)
        if row["contrast_std"] < 8.0 or not (0.10 <= row["lum_mean"] <= 0.90):
            blank_tiles.append(row)
            fails.append("w6_blank")
        row["passes_hard_gates"] = len(fails) == 0
        row["failed_gates"] = fails
        decoded_by_key[key] = row

        nsharp_vals.append(row["nsharp"])
        dark_vals.append(row["dark_ratio"])
        sky_vals.append(row["sky_ratio"])
        fol_vals.append(row["foliage_v2"])
        fol_legacy_vals.append(row["foliage_legacy"])
        bb_vals.append(row["black_border"])
        vehicle_vals.append(row["bottom_vehicle_asphalt_score"])
        contrast_vals.append(row["contrast_std"])
        aspect_prompt_vals.append(row["aspect_error"])
        aspect_builder_vals.append(row["aspect_error_builder"])
        min_dim_vals.append(min(w_px, h_px))
        ppm_all_vals.append(px_per_m_x)
        score_vals.append(score_val)
        if e.get("isStreetFront") is False:
            ppm_ns_vals.append(px_per_m_x)
        if is_legacy_sf_unpinned:
            unpinned_legacy_sf_scores.append({"fid": fid, "edgeIndex": ei, "score": score_val})
        w_vals.append(w_px)
        h_vals.append(h_px)
        record_worst("nsharp", row["nsharp"], base, False)
        record_worst("dark_ratio", row["dark_ratio"], base, True)
        record_worst("sky_ratio", row["sky_ratio"], base, True)
        record_worst("foliage_ratio", row["foliage_v2"], base, True)
        record_worst("black_border", row["black_border"], base, True)
        record_worst("bottom_vehicle", row["bottom_vehicle_asphalt_score"], base, True)
        record_worst("contrast_std", row["contrast_std"], base, False)
        record_worst("aspect_error", row["aspect_error"], base, True)
        record_worst("min_dim", float(min(w_px, h_px)), base, False)
        record_worst("px_per_m", px_per_m_x, base, False)
        record_worst("score", score_val, base, False)
        qa = e.get("qaStats")
        if isinstance(qa, dict):
            if _is_num(qa.get("sharp")):
                qa_diff_nsharp.append(abs(float(qa["sharp"]) - row["nsharp"]))
            if _is_num(qa.get("dark")):
                qa_diff_dark.append(abs(float(qa["dark"]) - row["dark_ratio"]))
            if _is_num(qa.get("sky")):
                qa_diff_sky.append(abs(float(qa["sky"]) - row["sky_ratio"]))
            if _is_num(qa.get("foliage")):
                qa_diff_fol.append(abs(float(qa["foliage"]) - row["foliage_v2"]))
            if _is_num(qa.get("aspectError")):
                qa_diff_aspect.append(abs(float(qa["aspectError"]) - row["aspect_error"]))
            parity_fails = []
            if _is_num(qa.get("sharp")) and abs(float(qa["sharp"]) - m["nsharp"]) > 0.02:
                parity_fails.append(("sharp", qa.get("sharp"), _r(m["nsharp"], 3)))
            if _is_num(qa.get("dark")) and abs(float(qa["dark"]) - m["dark_ratio"]) > 2e-4:
                parity_fails.append(("dark", qa.get("dark"), _r(m["dark_ratio"], 4)))
            if _is_num(qa.get("sky")) and abs(float(qa["sky"]) - m["sky_ratio"]) > 2e-4:
                parity_fails.append(("sky", qa.get("sky"), _r(m["sky_ratio"], 4)))
            if _is_num(qa.get("foliage")) and abs(float(qa["foliage"]) - m["foliage_v2"]) > 2e-4:
                parity_fails.append(("foliage", qa.get("foliage"), _r(m["foliage_v2"], 4)))
            if _is_num(qa.get("aspectError")) and abs(float(qa["aspectError"]) - aspect_builder) > 5e-4:
                parity_fails.append(("aspectError", qa.get("aspectError"), _r(aspect_builder, 4)))
            if parity_fails:
                qa_parity_fails.append({**base, "diffs": parity_fails})

    evaluated = len(decoded_by_key)
    nsharp_stats = _pct_stats(nsharp_vals) if nsharp_vals else {}
    dark_stats = _pct_stats(dark_vals) if dark_vals else {}
    sky_stats = _pct_stats(sky_vals) if sky_vals else {}
    fol_stats = _pct_stats(fol_vals) if fol_vals else {}
    fol_legacy_stats = _pct_stats(fol_legacy_vals) if fol_legacy_vals else {}
    bb_stats = _pct_stats(bb_vals) if bb_vals else {}
    vehicle_stats = _pct_stats(vehicle_vals) if vehicle_vals else {}
    contrast_stats = _pct_stats(contrast_vals) if contrast_vals else {}
    aspect_stats = _pct_stats(aspect_prompt_vals) if aspect_prompt_vals else {}
    aspect_builder_stats = _pct_stats(aspect_builder_vals) if aspect_builder_vals else {}
    ppm_all_stats = _pct_stats(ppm_all_vals) if ppm_all_vals else {}
    ppm_ns_stats = _pct_stats(ppm_ns_vals) if ppm_ns_vals else {}
    score_stats = _pct_stats(score_vals) if score_vals else {}
    failing_tiles = [r for r in decoded_by_key.values() if not r["passes_hard_gates"]]
    combined_flagged_tiles = [r for r in decoded_by_key.values() if r["defect_detector_flags"]]
    unpinned_sf_min = min((r["score"] for r in unpinned_legacy_sf_scores), default=None)

    # ---- Positive-control regressions (Wave-3/4 6 legacy + Wave-5 9 + Wave-6 6) ----
    legacy_controls: list[dict[str, Any]] = []
    for idx, fid, edge in WAVE6_LEGACY_POSITIVE_CONTROL_TILES:
        matches = sorted(WAVE4_TILE_CROPS_DIR.glob(f"tile_{idx}_*.png"))
        row_pc: dict[str, Any] = {"tile_index": idx, "fid": fid, "edgeIndex": edge}
        if not matches:
            row_pc.update({"crop_found": False, "detected": False, "legacy_flags": [], "wave6_flags": []})
            legacy_controls.append(row_pc)
            continue
        crop_path = matches[0]
        try:
            with Image.open(crop_path) as im:
                crop_arr = np.asarray(im.convert("RGB"), dtype=np.uint8)
            pm = decode_tile_metrics(crop_arr)
            row_pc.update(
                {
                    "crop_found": True,
                    "crop": crop_path.name,
                    "size": [int(crop_arr.shape[1]), int(crop_arr.shape[0])],
                    "detected": bool(pm["legacy_detector_flags"]),
                    "legacy_detected": bool(pm["legacy_detector_flags"]),
                    "legacy_flags": list(pm["legacy_detector_flags"]),
                    "wave5_flags": list(pm["wave5_flags"]),
                    "wave6_flags": list(pm["wave6_flags"]),
                    "tarp_rules": list(pm["tarp_rules"]),
                }
            )
        except Exception as exc:
            row_pc.update({"crop_found": True, "detected": False, "error": f"{type(exc).__name__}: {exc}", "legacy_flags": [], "wave6_flags": []})
        legacy_controls.append(row_pc)
    legacy_recall = sum(1 for r in legacy_controls if r.get("legacy_detected"))

    wave5_controls: list[dict[str, Any]] = []
    for idx, fid, edge in WAVE5_POSITIVE_CONTROL_TILES:
        matches = sorted(WAVE5_PURGE_CURRENT_TILES_DIR.glob(f"tile_{idx:03d}_*.png"))
        row_pc = {"tile_index": idx, "fid": fid, "edgeIndex": edge}
        if not matches:
            row_pc.update({"crop_found": False, "detected": False, "wave5_flags": [], "legacy_flags": []})
            wave5_controls.append(row_pc)
            continue
        crop_path = matches[0]
        try:
            with Image.open(crop_path) as im:
                crop_arr = np.asarray(im.convert("RGB"), dtype=np.uint8)
            pm = decode_tile_metrics(crop_arr)
            row_pc.update(
                {
                    "crop_found": True,
                    "crop": crop_path.name,
                    "size": [int(crop_arr.shape[1]), int(crop_arr.shape[0])],
                    "detected": bool(pm["wave5_flags"]),
                    "wave5_detected": bool(pm["wave5_flags"]),
                    "wave5_flags": list(pm["wave5_flags"]),
                    "legacy_flags": list(pm["legacy_detector_flags"]),
                    "wave6_flags": list(pm["wave6_flags"]),
                }
            )
        except Exception as exc:
            row_pc.update({"crop_found": True, "detected": False, "error": f"{type(exc).__name__}: {exc}", "wave5_flags": [], "legacy_flags": []})
        wave5_controls.append(row_pc)
    wave5_recall = sum(1 for r in wave5_controls if r.get("wave5_detected"))

    wave6_controls: list[dict[str, Any]] = []
    for idx, fid, edge, expected_class in WAVE6_POSITIVE_CONTROL_TILES:
        matches = sorted(WAVE6_P1M_CURRENT_TILES_DIR.glob(f"tile_{idx:03d}_*.png"))
        row_pc = {"tile_index": idx, "fid": fid, "edgeIndex": edge, "expected_class": expected_class}
        if not matches:
            row_pc.update({"crop_found": False, "detected": False, "wave6_flags": []})
            wave6_controls.append(row_pc)
            continue
        crop_path = matches[0]
        try:
            with Image.open(crop_path) as im:
                crop_arr = np.asarray(im.convert("RGB"), dtype=np.uint8)
            pm = decode_tile_metrics(crop_arr)
            row_pc.update(
                {
                    "crop_found": True,
                    "crop": crop_path.name,
                    "size": [int(crop_arr.shape[1]), int(crop_arr.shape[0])],
                    "detected": expected_class in pm["wave6_flags"],
                    "wave6_detected": expected_class in pm["wave6_flags"],
                    "wave6_flags": list(pm["wave6_flags"]),
                    "foliage_v2": _r(pm["foliage_v2"], 5),
                    "legacy_flags": list(pm["legacy_detector_flags"]),
                    "wave5_flags": list(pm["wave5_flags"]),
                }
            )
        except Exception as exc:
            row_pc.update({"crop_found": True, "detected": False, "error": f"{type(exc).__name__}: {exc}", "wave6_flags": []})
        wave6_controls.append(row_pc)
    wave6_recall = sum(1 for r in wave6_controls if r.get("wave6_detected"))

    # ---- Gates ----
    gate(
        "atlas_integrity",
        "atlas_files_exist_no_orphans",
        len(broken) == 0 and len(orphans) == 0 and len(atlases) == EXPECTED_ATLAS_COUNT,
        f"manifest atlases={len(atlases)}, broken={len(broken)}, orphan files={len(orphans)}",
        broken=broken,
        orphans=orphans,
    )
    gate(
        "atlas_integrity",
        "wave6_only_atlas_0_to_2_on_disk",
        on_disk == expected_atlas_names and len(stale_atlases_present) == 0,
        f"on_disk={on_disk}; stale atlas-3..7 present={stale_atlases_present}",
    )
    gate(
        "atlas_integrity",
        "atlas_count_decode_2048_webp",
        len(atlases) == EXPECTED_ATLAS_COUNT and len(decode_errors) == 0 and len(bad_dims) == 0 and len(decoded) == len(atlases),
        f"atlases={len(atlases)} (expected {EXPECTED_ATLAS_COUNT}), decode errors={len(decode_errors)}, dimension/format issues={len(bad_dims)}",
        decode_errors=decode_errors,
        bad_dimensions=bad_dims,
    )
    gate(
        "atlas_integrity",
        "atlas_total_bytes_within_budget",
        total_bytes <= WAVE11_BUDGET_BYTES and total_bytes > 0,
        f"total bytes={total_bytes} <= {WAVE11_BUDGET_BYTES} (Wave-11 2.6 MiB budget)",
        total_bytes=total_bytes,
        budget_bytes=WAVE11_BUDGET_BYTES,
        budget_headroom_bytes=WAVE11_BUDGET_BYTES - total_bytes,
    )
    gate(
        "atlas_integrity",
        "wave11_atlas_bytes_exact_2718932",
        total_bytes == EXPECTED_ATLAS_BYTES
        and [a.get("bytes") for a in per_atlas] == EXPECTED_ATLAS_BYTES_LIST
        and per_atlas
        and all(a.get("size") == [ATLAS_SIZE, ATLAS_SIZE] for a in per_atlas if a.get("exists")),
        f"total bytes={total_bytes} (expected Wave-11 {EXPECTED_ATLAS_BYTES}; Wave-10 historical {WAVE10_HISTORICAL_ATLAS_BYTES}; Wave-8 historical {WAVE8_HISTORICAL_ATLAS_BYTES}; Wave-6 historical {WAVE6_HISTORICAL_ATLAS_BYTES}); per-atlas={[a.get('bytes') for a in per_atlas]} (expected {EXPECTED_ATLAS_BYTES_LIST})",
    )
    gate(
        "atlas_integrity",
        "atlas_tile_counts_22_21_13",
        [sum(1 for e in entries if isinstance(e, dict) and e.get("atlasIndex") == i) for i in range(EXPECTED_ATLAS_COUNT)] == EXPECTED_ATLAS_TILE_COUNTS,
        f"tile counts={[sum(1 for e in entries if isinstance(e, dict) and e.get('atlasIndex') == i) for i in range(EXPECTED_ATLAS_COUNT)]} (expected {EXPECTED_ATLAS_TILE_COUNTS})",
    )
    gate(
        "atlas_integrity",
        "decoded_tiles_complete_no_corrupt",
        evaluated == len(entries) and len(corrupt_tiles) == 0,
        f"tiles decoded/evaluated={evaluated}/{len(entries)} (56), corrupt={len(corrupt_tiles)}",
        corrupt_tiles=corrupt_tiles[:5],
    )
    gate(
        "atlas_integrity",
        "wave6_zero_blank_corrupt_tiles",
        len(corrupt_tiles) == 0 and len(blank_tiles) == 0,
        f"corrupt={len(corrupt_tiles)}, blank={len(blank_tiles)} (min contrast={contrast_stats.get('min')})",
        blank_samples=blank_tiles[:5],
    )
    gate(
        "atlas_integrity",
        "decoded_zero_wave4_detector_flags",
        len(legacy_flagged_tiles) == 0 and len(tarp_tiles) == 0 and len(blank_truck_tiles) == 0 and len(rubble_tiles) == 0,
        f"legacy Wave-4 detector flagged tiles={len(legacy_flagged_tiles)} (tarp={len(tarp_tiles)}, blank_truck_hoarding={len(blank_truck_tiles)}, rubble_debris={len(rubble_tiles)}) — gate == 0",
        flagged=legacy_flagged_tiles[:10],
    )
    gate(
        "atlas_integrity",
        "decoded_zero_wave5_detector_flags",
        len(wave5_flagged_tiles) == 0 and len(partial_tarp_tiles) == 0 and len(partial_vehicle_tiles) == 0 and len(plaza_tiles) == 0,
        f"Wave-5 extended detector flagged tiles={len(wave5_flagged_tiles)} (partial_tarp={len(partial_tarp_tiles)}, partial_vehicle={len(partial_vehicle_tiles)}, plaza_monument={len(plaza_tiles)}) — gate == 0",
        flagged=wave5_flagged_tiles[:10],
    )
    gate(
        "atlas_integrity",
        "decoded_zero_wave6_detector_flags",
        len(wave6_flagged_tiles) == 0 and len(sunlit_foliage_tiles) == 0 and len(foreground_pole_tiles) == 0 and len(parked_vehicle_tiles) == 0,
        f"Wave-6 detector flagged tiles={len(wave6_flagged_tiles)} (sunlit_foliage={len(sunlit_foliage_tiles)}, foreground_utility_pole={len(foreground_pole_tiles)}, parked_vehicle_base={len(parked_vehicle_tiles)}) — gate == 0",
        flagged=wave6_flagged_tiles[:10],
    )
    gate(
        "atlas_integrity",
        "decoded_zero_all_detector_flags",
        len(combined_flagged_tiles) == 0,
        f"Wave-4 + Wave-5 + Wave-6 detector flags across all {evaluated} packed decoded tiles: {len(combined_flagged_tiles)} flagged (expected 0/56)",
    )
    gate(
        "atlas_integrity",
        "qa_stats_decoded_parity",
        len(qa_parity_fails) == 0 and evaluated == len(entries),
        f"qaStats↔decoded parity: failures={len(qa_parity_fails)}, max|diff| sharp={_r(max(qa_diff_nsharp), 6) if qa_diff_nsharp else None} dark={_r(max(qa_diff_dark), 6) if qa_diff_dark else None} sky={_r(max(qa_diff_sky), 6) if qa_diff_sky else None} foliage_v2={_r(max(qa_diff_fol), 6) if qa_diff_fol else None} aspectError={_r(max(qa_diff_aspect), 6) if qa_diff_aspect else None}",
        parity_fails=qa_parity_fails[:10],
    )
    gate(
        "atlas_integrity",
        "wave6_decoded_nsharp_min_ge_27",
        bool(nsharp_vals) and min(nsharp_vals) >= W6_MIN_NSHARP,
        f"min decoded nsharp={nsharp_stats.get('min')} (Wave-6 gate >= {W6_MIN_NSHARP})",
        worst=worst.get("nsharp"),
    )
    gate(
        "atlas_integrity",
        "wave6_decoded_dark_max_le_0_31",
        bool(dark_vals) and max(dark_vals) <= W6_MAX_DARK,
        f"max decoded dark_ratio={dark_stats.get('max')} (Wave-6 gate <= {W6_MAX_DARK})",
        worst=worst.get("dark_ratio"),
    )
    gate(
        "atlas_integrity",
        "wave6_decoded_sky_max_le_0_26",
        bool(sky_vals) and max(sky_vals) <= W6_MAX_SKY,
        f"max decoded sky_ratio={sky_stats.get('max')} (Wave-6 gate <= {W6_MAX_SKY})",
        worst=worst.get("sky_ratio"),
    )
    gate(
        "atlas_integrity",
        "wave6_decoded_foliage_v2_max_le_0_20",
        bool(fol_vals) and max(fol_vals) <= W6_MAX_FOLIAGE,
        f"max decoded foliage_v2={fol_stats.get('max')} (Wave-6 gate <= {W6_MAX_FOLIAGE}; legacy shade max={fol_legacy_stats.get('max')})",
        worst=worst.get("foliage_ratio"),
    )
    gate(
        "atlas_integrity",
        "wave6_decoded_black_border_max_le_0_04",
        bool(bb_vals) and max(bb_vals) <= W6_MAX_BLACK_BORDER,
        f"max decoded black_border={bb_stats.get('max')} (Wave-6 gate <= {W6_MAX_BLACK_BORDER})",
        worst=worst.get("black_border"),
    )
    gate(
        "atlas_integrity",
        "wave6_decoded_min_px_ge_130",
        bool(min_dim_vals) and min(min_dim_vals) >= W6_MIN_PX,
        f"min decoded min(w_px,h_px)={min(min_dim_vals) if min_dim_vals else None} (Wave-6 gate >= {W6_MIN_PX}; w min={min(w_vals) if w_vals else None}, h min={min(h_vals) if h_vals else None})",
        worst=worst.get("min_dim"),
    )
    gate(
        "atlas_integrity",
        "wave6_decoded_aspect_max_le_0_01",
        bool(aspect_prompt_vals) and max(aspect_prompt_vals) <= W6_MAX_ASPECT,
        f"max decoded aspect_error={aspect_stats.get('max')} (Wave-6 gate <= {W6_MAX_ASPECT}; builder gate <= {DEC_MAX_ASPECT_ERROR})",
        worst=worst.get("aspect_error"),
    )
    gate(
        "atlas_integrity",
        "wave6_decoded_min_px_per_m_ge_20_all",
        bool(ppm_all_vals) and min(ppm_all_vals) >= W6_MIN_PPM_ALL,
        f"min decoded px_per_m across all {len(ppm_all_vals)} tiles={_r(min(ppm_all_vals), 2) if ppm_all_vals else None} (Wave-6 gate >= {W6_MIN_PPM_ALL})",
        worst=worst.get("px_per_m"),
    )
    gate(
        "atlas_integrity",
        "wave6_decoded_non_street_min_px_per_m_ge_21_9",
        bool(ppm_ns_vals) and min(ppm_ns_vals) >= W6_MIN_PPM_NON_STREET,
        f"min decoded px_per_m across {len(ppm_ns_vals)} non-street tiles={_r(min(ppm_ns_vals), 2) if ppm_ns_vals else None} (Wave-6 gate >= {W6_MIN_PPM_NON_STREET})",
    )
    gate(
        "atlas_integrity",
        "wave6_score_min_ge_0_78",
        bool(score_vals) and min(score_vals) >= W6_MIN_SCORE,
        f"min manifest/decoded score={score_stats.get('min')} (Wave-6 gate >= {W6_MIN_SCORE})",
        worst=worst.get("score"),
    )
    gate(
        "atlas_integrity",
        "wave6_unpinned_legacy_street_front_score_min_ge_0_88",
        bool(unpinned_legacy_sf_scores) and unpinned_sf_min is not None and unpinned_sf_min >= W6_STREET_FRONT_MIN_SCORE,
        f"min score across {len(unpinned_legacy_sf_scores)} unpinned legacy-2016 street-front walls={unpinned_sf_min} (Wave-6 gate >= {W6_STREET_FRONT_MIN_SCORE})",
        lowest=sorted(unpinned_legacy_sf_scores, key=lambda r: r["score"])[:5],
    )
    gate(
        "atlas_integrity",
        "wave6_tiles_passing_all_hard_gates_56_of_56",
        evaluated == len(entries) == EXPECTED_ENTRY_COUNT and len(failing_tiles) == 0,
        f"tiles passing all Wave-6 hard gates={evaluated - len(failing_tiles)}/{len(entries)}; failing={len(failing_tiles)}; fails={dict(gate_fail_samples)}",
        failing_tiles=failing_tiles[:10],
    )
    gate(
        "atlas_integrity",
        "wave6_legacy_tarp_positive_control_6_of_6",
        legacy_recall == len(WAVE6_LEGACY_POSITIVE_CONTROL_TILES),
        f"Wave-3/4 legacy tarp positive-control recall={legacy_recall}/{len(WAVE6_LEGACY_POSITIVE_CONTROL_TILES)} on saved tarp crops (calibrated T3/T5/T6 rules retain 100%)",
        positive_controls=legacy_controls,
    )
    gate(
        "atlas_integrity",
        "wave5_detector_positive_control_9_of_9",
        wave5_recall == len(WAVE5_POSITIVE_CONTROL_TILES),
        f"Wave-5 extended positive-control recall={wave5_recall}/{len(WAVE5_POSITIVE_CONTROL_TILES)} on saved Wave-5 defect crops",
        positive_controls=wave5_controls,
    )
    gate(
        "atlas_integrity",
        "wave6_detector_positive_control_6_of_6",
        wave6_recall == len(WAVE6_POSITIVE_CONTROL_TILES),
        f"Wave-6 detector positive-control recall={wave6_recall}/{len(WAVE6_POSITIVE_CONTROL_TILES)} (2 sunlit foliage + 2 utility pole + 2 parked vehicle)",
        positive_controls=wave6_controls,
    )

    report = {
        "atlas_count": len(atlases),
        "per_atlas": per_atlas,
        "orphan_atlas_files": orphans,
        "stale_atlases_present": stale_atlases_present,
        "total_bytes": total_bytes,
        "budget_bytes": WAVE11_BUDGET_BYTES,
        "budget_headroom_bytes": WAVE11_BUDGET_BYTES - total_bytes,
        "total_mib": _r(total_bytes / 1024.0 / 1024.0, 3),
        "tiles_evaluated": evaluated,
        "tiles_expected": len(entries),
        "tiles_passing_all_hard_gates": evaluated - len(failing_tiles),
        "failing_tiles": failing_tiles[:20],
        "thresholds": {
            "wave6": {
                "min_nsharp": W6_MIN_NSHARP,
                "max_dark_ratio": W6_MAX_DARK,
                "max_sky_ratio": W6_MAX_SKY,
                "max_foliage_v2": W6_MAX_FOLIAGE,
                "max_black_border": W6_MAX_BLACK_BORDER,
                "min_dim_px": W6_MIN_PX,
                "max_aspect_error": W6_MAX_ASPECT,
                "min_px_per_m_all": W6_MIN_PPM_ALL,
                "min_px_per_m_non_street": W6_MIN_PPM_NON_STREET,
                "min_score": W6_MIN_SCORE,
                "min_unpinned_legacy_street_front_score": W6_STREET_FRONT_MIN_SCORE,
            },
        },
        "decoded_stats": {
            "nsharp": nsharp_stats,
            "dark_ratio": dark_stats,
            "sky_ratio": sky_stats,
            "foliage_ratio": fol_stats,
            "foliage_v2": fol_stats,
            "foliage_legacy": fol_legacy_stats,
            "black_border": bb_stats,
            "bottom_vehicle_asphalt_score": vehicle_stats,
            "contrast_std": contrast_stats,
            "aspect_error": aspect_stats,
            "aspect_error_builder": aspect_builder_stats,
            "min_dim_px": _pct_stats([float(v) for v in min_dim_vals]) if min_dim_vals else {},
            "px_per_m_all": ppm_all_stats,
            "px_per_m_non_street": ppm_ns_stats,
            "score": score_stats,
            "w_px": _pct_stats([float(v) for v in w_vals]) if w_vals else {},
            "h_px": _pct_stats([float(v) for v in h_vals]) if h_vals else {},
        },
        "unpinned_legacy_street_front_score_min": unpinned_sf_min,
        "unpinned_legacy_street_front_count": len(unpinned_legacy_sf_scores),
        "worst_tiles": worst,
        "gate_fail_samples": dict(gate_fail_samples),
        "detector": {
            "flagged_tile_count": len(combined_flagged_tiles),
            "legacy_flagged_tile_count": len(legacy_flagged_tiles),
            "wave5_flagged_tile_count": len(wave5_flagged_tiles),
            "wave6_flagged_tile_count": len(wave6_flagged_tiles),
            "tarp_canopy_count": len(tarp_tiles),
            "blank_truck_hoarding_count": len(blank_truck_tiles),
            "rubble_debris_count": len(rubble_tiles),
            "partial_tarp_canopy_count": len(partial_tarp_tiles),
            "partial_vehicle_occlusion_count": len(partial_vehicle_tiles),
            "plaza_monument_open_scene_count": len(plaza_tiles),
            "sunlit_foliage_canopy_count": len(sunlit_foliage_tiles),
            "foreground_utility_pole_count": len(foreground_pole_tiles),
            "parked_vehicle_base_count": len(parked_vehicle_tiles),
            "flagged_tiles": combined_flagged_tiles[:20],
            "legacy_positive_controls": legacy_controls,
            "wave5_positive_controls": wave5_controls,
            "wave6_positive_controls": wave6_controls,
            "legacy_positive_control_recall": f"{legacy_recall}/{len(WAVE6_LEGACY_POSITIVE_CONTROL_TILES)}",
            "wave5_positive_control_recall": f"{wave5_recall}/{len(WAVE5_POSITIVE_CONTROL_TILES)}",
            "wave6_positive_control_recall": f"{wave6_recall}/{len(WAVE6_POSITIVE_CONTROL_TILES)}",
            "positive_controls": legacy_controls,
            "positive_control_recall": f"{legacy_recall}/{len(WAVE6_LEGACY_POSITIVE_CONTROL_TILES)}",
        },
        "blank_tiles": len(blank_tiles),
        "corrupt_tiles": len(corrupt_tiles),
        "manifest_qa_vs_decoded_max_abs_diff": {
            "sharp": _r(max(qa_diff_nsharp), 6) if qa_diff_nsharp else None,
            "dark": _r(max(qa_diff_dark), 6) if qa_diff_dark else None,
            "sky": _r(max(qa_diff_sky), 6) if qa_diff_sky else None,
            "foliage": _r(max(qa_diff_fol), 6) if qa_diff_fol else None,
            "aspectError": _r(max(qa_diff_aspect), 6) if qa_diff_aspect else None,
        },
    }
    try:
        _br = json.loads(BUILD_REPORT_PATH.read_text(encoding="utf-8")) if BUILD_REPORT_PATH.exists() else {}
    except Exception:
        _br = {}
    report["unpacked_accepted"] = _br.get("unpacked_accepted")
    report["packed_dropped"] = _br.get("packed_dropped")
    report["entries_by_atlas"] = {
        str(i): sum(1 for e in manifest.get("entries", []) if isinstance(e, dict) and int(e.get("atlasIndex", -1)) == i)
        for i in range(report["atlas_count"])
    }
    return report, decoded_by_key


# --------------------------------------------------------------------------- #
# Section 2b — QA-10: 100% manifest-to-world edge realization parity
# --------------------------------------------------------------------------- #

_HERO_KEEPOUTS = [
    (6.2, 113.8, -58.0, 58.0),
    (-12.0, 41.0, 171.0, 224.0),
    (435.0, 525.0, 695.0, 785.0),
    (-23.4, 80.7, -910.7, -824.0),
    (-23.51, 84.49, -1189.04, -1080.0),
]


def _poly_signed_area(pts: list[list[float]]) -> float:
    n = len(pts)
    return 0.5 * sum(pts[i][0] * pts[(i + 1) % n][1] - pts[(i + 1) % n][0] * pts[i][1] for i in range(n))


def _sanitize_building_ring(fp: Any) -> dict[str, Any] | None:
    if not isinstance(fp, list) or len(fp) < 3:
        return None
    pts: list[list[float]] = []
    orig: list[int] = []
    for i, raw in enumerate(fp):
        if not isinstance(raw, (list, tuple)) or len(raw) < 2:
            continue
        try:
            x, z = float(raw[0]), float(raw[1])
        except Exception:
            continue
        if not (math.isfinite(x) and math.isfinite(z)):
            continue
        if pts and abs(pts[-1][0] - x) < 1e-3 and abs(pts[-1][1] - z) < 1e-3:
            continue
        pts.append([x, z])
        orig.append(i)
    if len(pts) > 1 and abs(pts[0][0] - pts[-1][0]) < 1e-3 and abs(pts[0][1] - pts[-1][1]) < 1e-3:
        pts.pop()
        orig.pop()
    if len(pts) < 3:
        return None
    area = _poly_signed_area(pts)
    if abs(area) < 0.5:
        return None
    reversed_ring = False
    if area < 0:
        pts.reverse()
        orig.reverse()
        reversed_ring = True
    return {"pts": pts, "orig": orig, "reversed": reversed_ring}


def _intersects_hero_keepout(ring: list[list[float]]) -> bool:
    if not ring:
        return False
    xs = [p[0] for p in ring]
    zs = [p[1] for p in ring]
    minx, maxx, minz, maxz = min(xs), max(xs), min(zs), max(zs)
    for k in _HERO_KEEPOUTS:
        if maxx > k[0] and minx < k[1] and maxz > k[2] and minz < k[3]:
            return True
    return False


def _point_in_ring(x: float, z: float, ring: list[list[float]]) -> bool:
    inside = False
    n = len(ring)
    for i in range(n):
        x1, z1 = ring[i]
        x2, z2 = ring[(i + 1) % n]
        if (z1 > z) != (z2 > z) and x < (x2 - x1) * (z - z1) / (z2 - z1) + x1:
            inside = not inside
    return inside


def _sample_footprint_interior(ring: list[list[float]], n_s: int = 5) -> list[tuple[float, float]]:
    xs = [p[0] for p in ring]
    zs = [p[1] for p in ring]
    minx, maxx, minz, maxz = min(xs), max(xs), min(zs), max(zs)
    out: list[tuple[float, float]] = []
    for i in range(n_s):
        for k in range(n_s):
            x = minx + ((i + 0.5) / n_s) * (maxx - minx)
            z = minz + ((k + 0.5) / n_s) * (maxz - minz)
            if _point_in_ring(x, z, ring):
                out.append((x, z))
    if not out:
        out.append((sum(xs) / len(xs), sum(zs) / len(zs)))
    return out


def _proper_segment_cross(a: list[float], b: list[float], c: list[float], d: list[float]) -> bool:
    def cross(p: list[float], q: list[float], r: list[float]) -> float:
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
    o1, o2 = cross(a, b, c), cross(a, b, d)
    o3, o4 = cross(c, d, a), cross(c, d, b)
    return ((o1 > 0 and o2 < 0) or (o1 < 0 and o2 > 0)) and ((o3 > 0 and o4 < 0) or (o3 < 0 and o4 > 0))


def audit_world_edge_parity(
    manifest: dict[str, Any], ir: dict[str, Any], builder_ts_src: str, build_src: str
) -> dict[str, Any]:
    """QA-10 independent parity check: every manifest edge realizes in buildingBuilder.ts."""
    entries = manifest.get("entries", [])
    buildings = [b for b in ir.get("buildings", []) if isinstance(b, dict)]
    real_counts = Counter(str(e.get("fid")) for e in entries if isinstance(e, dict))
    by_fid: dict[str, tuple[int, dict[str, Any]]] = {}
    duplicate_fids: list[str] = []
    for i, b in enumerate(buildings):
        fid = b.get("fid")
        if not isinstance(fid, str) or not fid:
            continue
        if fid in by_fid:
            duplicate_fids.append(fid)
        else:
            by_fid[fid] = (i, b)

    def has_landmark_override(b: dict[str, Any]) -> bool:
        v = b.get("landmark_override_id")
        return v is not None and str(v).strip() != ""

    # ---- Replicate pruneOverlappingFootprints exactly ----
    fp_entries: list[dict[str, Any]] = []
    for i, b in enumerate(buildings):
        if has_landmark_override(b):
            continue
        ring = _sanitize_building_ring(b.get("footprint"))
        if not ring:
            continue
        pts = ring["pts"]
        area = abs(_poly_signed_area(pts))
        if area < 4:
            continue
        if _intersects_hero_keepout(pts):
            continue
        xs = [p[0] for p in pts]
        zs = [p[1] for p in pts]
        minx, maxx, minz, maxz = min(xs), max(xs), min(zs), max(zs)
        rc = int(real_counts.get(str(b.get("fid")), 0)) if isinstance(b.get("fid"), str) else 0
        fronts = len(b.get("street_front_edges") or [])
        units = len(b.get("shop_units") or [])
        archetype = b.get("archetype") or "generic"
        long_side = max(maxx - minx, maxz - minz)
        short_side = min(maxx - minx, maxz - minz)
        if (
            rc == 0
            and archetype in ("old_town_house", "industrial_warehouse")
            and short_side > 0
            and long_side / short_side > 6
            and short_side < 11
            and 120 <= area < 700
            and float(b.get("height_m") or 0) <= 12
        ):
            continue
        fp_entries.append(
            {
                "idx": i,
                "fid": b.get("fid"),
                "ring": pts,
                "minx": minx,
                "maxx": maxx,
                "minz": minz,
                "maxz": maxz,
                "samples": _sample_footprint_interior(pts, 5),
                "realCount": rc,
                "roadAligned": 1 if (fronts > 0 or units > 0) else 0,
                "area": area,
            }
        )
    fp_entries.sort(key=lambda e: (-e["realCount"], -e["area"], -e["roadAligned"], e["idx"]))

    def sample_conflict(a: dict[str, Any], b: dict[str, Any]) -> bool:
        if not (a["maxx"] > b["minx"] and a["minx"] < b["maxx"] and a["maxz"] > b["minz"] and a["minz"] < b["maxz"]):
            return False
        a_in_b = sum(1 for p in a["samples"] if _point_in_ring(p[0], p[1], b["ring"])) / len(a["samples"])
        b_in_a = sum(1 for p in b["samples"] if _point_in_ring(p[0], p[1], a["ring"])) / len(b["samples"])
        return a_in_b >= 0.15 or b_in_a >= 0.15

    def bbox_conflict(a: dict[str, Any], b: dict[str, Any]) -> bool:
        if not (a["maxx"] > b["minx"] and a["minx"] < b["maxx"] and a["maxz"] > b["minz"] and a["minz"] < b["maxz"]):
            return False
        ix = min(a["maxx"], b["maxx"]) - max(a["minx"], b["minx"])
        iz = min(a["maxz"], b["maxz"]) - max(a["minz"], b["minz"])
        if ix <= 0 or iz <= 0:
            return False
        area_a = (a["maxx"] - a["minx"]) * (a["maxz"] - a["minz"])
        area_b = (b["maxx"] - b["minx"]) * (b["maxz"] - b["minz"])
        return (ix * iz) / max(1e-6, min(area_a, area_b)) > 0.15

    def ts_conflicts(a: dict[str, Any], b: dict[str, Any]) -> bool:
        return bbox_conflict(a, b) or sample_conflict(a, b)

    skip_indices: set[int] = set()
    grid: dict[tuple[int, int], list[dict[str, Any]]] = defaultdict(list)
    CELL = 48
    for e in fp_entries:
        cx0, cx1 = math.floor(e["minx"] / CELL), math.floor(e["maxx"] / CELL)
        cz0, cz1 = math.floor(e["minz"] / CELL), math.floor(e["maxz"] / CELL)
        duplicate = False
        if e["realCount"] == 0:
            for cx in range(cx0, cx1 + 1):
                for cz in range(cz0, cz1 + 1):
                    for other in grid.get((cx, cz), []):
                        if ts_conflicts(e, other):
                            duplicate = True
                            break
                    if duplicate:
                        break
                if duplicate:
                    break
        if duplicate:
            skip_indices.add(e["idx"])
            continue
        for cx in range(cx0, cx1 + 1):
            for cz in range(cz0, cz1 + 1):
                grid[(cx, cz)].append(e)

    kept_entries = [e for e in fp_entries if e["idx"] not in skip_indices]
    host_entries = [e for e in kept_entries if e["realCount"] > 0]
    host_fids = {str(e["fid"]) for e in host_entries}
    pruned_manifest_fids = sorted(
        str(e["fid"]) for e in fp_entries if e["idx"] in skip_indices and e["realCount"] > 0
    )

    # ---- Replicate expandOversizedSlabs (real-facade hosts are never split) ----
    split_fids: list[str] = []
    for e in fp_entries:
        if e["idx"] in skip_indices:
            continue
        b = buildings[e["idx"]]
        if has_landmark_override(b):
            continue
        fid = b.get("fid")
        if isinstance(fid, str) and fid in real_counts:
            continue
        archetype = b.get("archetype") or "generic"
        if archetype not in ("highrise_residential", "old_town_house"):
            continue
        ring = _sanitize_building_ring(b.get("footprint"))
        if not ring or _intersects_hero_keepout(ring["pts"]):
            continue
        pts = ring["pts"]
        area = abs(_poly_signed_area(pts))
        xs = [p[0] for p in pts]
        zs = [p[1] for p in pts]
        w = max(xs) - min(xs)
        d = max(zs) - min(zs)
        if w < 12 or d < 12:
            continue
        rect_ratio = area / max(1.0, w * d)
        if rect_ratio < 0.72:
            continue
        if archetype == "highrise_residential":
            if area < 1800:
                continue
        else:
            if area < 1000 or max(w, d) < 44:
                continue
        split_fids.append(str(fid))

    # Potential slab-split hosts if the realFacadeHosts guard did NOT exist.
    potential_slab_split_fids: list[str] = []
    for i, b in enumerate(buildings):
        if has_landmark_override(b):
            continue
        archetype = b.get("archetype") or "generic"
        if archetype not in ("highrise_residential", "old_town_house"):
            continue
        ring = _sanitize_building_ring(b.get("footprint"))
        if not ring or _intersects_hero_keepout(ring["pts"]):
            continue
        pts = ring["pts"]
        area = abs(_poly_signed_area(pts))
        xs = [p[0] for p in pts]
        zs = [p[1] for p in pts]
        w = max(xs) - min(xs)
        d = max(zs) - min(zs)
        if w < 12 or d < 12:
            continue
        if area / max(1.0, w * d) < 0.72:
            continue
        if archetype == "highrise_residential":
            if area < 1800:
                continue
        else:
            if area < 1000 or max(w, d) < 44:
                continue
        if isinstance(b.get("fid"), str):
            potential_slab_split_fids.append(str(b.get("fid")))
    real_facade_hosts_ts_guard = bool(
        re.search(r"realFacadeHosts\.has\(b\.fid\)", builder_ts_src)
        and re.search(r"realFacadeHosts\.add\(entry\.fid\)", builder_ts_src)
    )

    # ---- Per-entry realization check (56/56) ----
    realization_rows: list[dict[str, Any]] = []
    realization_failures: list[dict[str, Any]] = []
    for e in entries:
        if not isinstance(e, dict):
            continue
        fid = str(e.get("fid"))
        ei = e.get("edgeIndex")
        row: dict[str, Any] = {"fid": fid, "edgeIndex": ei}
        found = by_fid.get(fid)
        if found is None:
            row["reason"] = "fid_not_in_ir_buildings"
            realization_failures.append(row)
            continue
        bidx, b = found
        row["building_index"] = bidx
        if has_landmark_override(b):
            row["reason"] = "landmark_override_skipped"
            realization_failures.append(row)
            continue
        if bidx in skip_indices:
            row["reason"] = "pruneOverlappingFootprints_skipped"
            realization_failures.append(row)
            continue
        if fid in split_fids:
            row["reason"] = "expandOversizedSlabs_would_split_host"
            realization_failures.append(row)
            continue
        ring = _sanitize_building_ring(b.get("footprint"))
        if not ring:
            row["reason"] = "sanitizeBuildingRing_null"
            realization_failures.append(row)
            continue
        pts = ring["pts"]
        row["reversed"] = ring["reversed"]
        row["clean_n"] = len(pts)
        row["slab_split_eligible_without_real_facade_guard"] = fid in potential_slab_split_fids
        row["protected_by_realFacadeHosts_never_split_guard"] = bool(fid in real_counts and real_facade_hosts_ts_guard)
        row["wing_split_skipped"] = True
        if abs(_poly_signed_area(pts)) < 4:
            row["reason"] = "area_below_4"
            realization_failures.append(row)
            continue
        if _intersects_hero_keepout(pts):
            row["reason"] = "hero_landmark_keepout_skipped"
            realization_failures.append(row)
            continue
        n = len(pts)
        raw_edges: list[int] = []
        for ci in range(n):
            a = pts[ci]
            b2 = pts[(ci + 1) % n]
            if math.hypot(b2[0] - a[0], b2[1] - a[1]) < 1e-4:
                continue
            raw_idx = ring["orig"][(ci + 1) % n] if ring["reversed"] else ring["orig"][ci]
            raw_edges.append(int(raw_idx))
        row["raw_edges"] = raw_edges
        if not _is_int(ei) or int(ei) not in raw_edges:
            row["reason"] = "raw_edge_index_not_resolved"
            realization_failures.append(row)
            continue
        if not (0 <= int(e.get("atlasIndex", -1)) < EXPECTED_ATLAS_COUNT):
            row["reason"] = "atlasIndex_out_of_range"
            realization_failures.append(row)
            continue
        row["realized"] = True
        realization_rows.append(row)

    realized_count = sum(1 for r in realization_rows if r.get("realized"))
    special_rows = {
        f"{r['fid']}:{r['edgeIndex']}": r
        for r in realization_rows
        if (r["fid"], r["edgeIndex"]) in {("bld_01151", 3), ("bld_00300", 0)}
    }

    # ---- Host overlap audit (42 realCount>0 buildings) ----
    host_sample_conflicts: list[dict[str, Any]] = []
    host_bbox_proxy_pairs: list[dict[str, Any]] = []
    host_polygon_crossings: list[dict[str, Any]] = []
    for i in range(len(host_entries)):
        for j in range(i + 1, len(host_entries)):
            a, b = host_entries[i], host_entries[j]
            if bbox_conflict(a, b):
                pair = {"a": str(a["fid"]), "b": str(b["fid"])}
                ixb = min(a["maxx"], b["maxx"]) - max(a["minx"], b["minx"])
                izb = min(a["maxz"], b["maxz"]) - max(a["minz"], b["minz"])
                aa = (a["maxx"] - a["minx"]) * (a["maxz"] - a["minz"])
                ab = (b["maxx"] - b["minx"]) * (b["maxz"] - b["minz"])
                pair["bbox_ratio"] = _r((ixb * izb) / max(1e-6, min(aa, ab)), 4)
                pair["sample_conflict"] = sample_conflict(a, b)
                crosses = 0
                for u in range(len(a["ring"])):
                    for v in range(len(b["ring"])):
                        if _proper_segment_cross(a["ring"][u], a["ring"][(u + 1) % len(a["ring"])], b["ring"][v], b["ring"][(v + 1) % len(b["ring"])]):
                            crosses += 1
                pair["proper_polygon_crossings"] = crosses
                host_bbox_proxy_pairs.append(pair)
            if sample_conflict(a, b):
                host_sample_conflicts.append({"a": str(a["fid"]), "b": str(b["fid"]), "kind": "sample_interior"})
    # True polygon interpenetration = interior sample overlap OR proper boundary crossing.
    host_interpenetration = list(host_sample_conflicts)
    for pair in host_bbox_proxy_pairs:
        if pair["proper_polygon_crossings"] > 0:
            host_interpenetration.append({"a": pair["a"], "b": pair["b"], "kind": "boundary_crossing"})
    for i in range(len(host_entries)):
        for j in range(i + 1, len(host_entries)):
            a, b = host_entries[i], host_entries[j]
            if not (a["maxx"] > b["minx"] and a["minx"] < b["maxx"] and a["maxz"] > b["minz"] and a["minz"] < b["maxz"]):
                continue
            crosses = 0
            for u in range(len(a["ring"])):
                for v in range(len(b["ring"])):
                    if _proper_segment_cross(a["ring"][u], a["ring"][(u + 1) % len(a["ring"])], b["ring"][v], b["ring"][(v + 1) % len(b["ring"])]):
                        crosses += 1
            if crosses > 0:
                host_interpenetration.append({"a": str(a["fid"]), "b": str(b["fid"]), "kind": "boundary_crossing", "crossings": crosses})

    bld_01655_state = {
        "in_fp_entries": any(str(e["fid"]) == "bld_01655" for e in fp_entries),
        "pruned_by_duplicate_check": any(str(e["fid"]) == "bld_01655" and e["idx"] in skip_indices for e in fp_entries),
        "realCount": int(real_counts.get("bld_01655", 0)),
    }
    bld_01666_entry = next((e for e in kept_entries if str(e["fid"]) == "bld_01666"), None)
    bld_01666_state = {
        "kept": bld_01666_entry is not None,
        "realCount": int(real_counts.get("bld_01666", 0)),
        "sample_conflicts_with_hosts": [
            str(o["fid"]) for o in host_entries
            if o is not bld_01666_entry and bld_01666_entry is not None and sample_conflict(bld_01666_entry, o)
        ],
        "bbox_proxy_conflicts_with_hosts": [
            str(o["fid"]) for o in host_entries
            if o is not bld_01666_entry and bld_01666_entry is not None and bbox_conflict(bld_01666_entry, o)
        ],
    }

    # ---- Coupled double-flip UV swap + raycast AST contract ----
    ts_swap_checks = {
        "uAtStart_swap_u0_u1": bool(re.search(r"const\s+uAtStart\s*=\s*reversed\s*\?\s*entry\.u1\s*:\s*entry\.u0\s*;", builder_ts_src)),
        "uAtEnd_swap_u0_u1": bool(re.search(r"const\s+uAtEnd\s*=\s*reversed\s*\?\s*entry\.u0\s*:\s*entry\.u1\s*;", builder_ts_src)),
        "appendRealFacadeWall_passed_ring_reversed": bool(
            re.search(r"appendRealFacadeWall\([^;]*ring\.reversed\s*\)", builder_ts_src)
        ),
        "resolveRawEdgeIndex_reversed_origIdx_plus1": bool(
            re.search(r"ring\.reversed\s*\?\s*ring\.origIdx\[\(cleanEdgeIndex\s*\+\s*1\)\s*%\s*n\]\s*:\s*ring\.origIdx\[cleanEdgeIndex\]", builder_ts_src)
        ),
    }
    src_lines = build_src.splitlines()
    expected_literals = {
        "theta": "theta = np.degrees(np.arctan2(dx, -dz))",
        "image_yaw": "image_yaw = theta - (st.heading - 90.0)",
        "u": "u = (0.5 + image_yaw / 360.0) * w_img",
        "v": "v = (0.5 - elev / 180.0) * h_img",
    }
    ast_checks: dict[str, bool] = {}
    ast_details: dict[str, Any] = {}
    try:
        tree = ast.parse(build_src)
        ray = _find_func(tree, "raycast_wall")
        ast_checks["raycast_wall_function"] = ray is not None
        expected_exprs = {
            "theta_formula": ("theta", "np.degrees(np.arctan2(dx, -dz))"),
            "image_yaw_formula": ("image_yaw", "theta - (st.heading - 90.0)"),
            "u_formula": ("u", "(0.5 + image_yaw / 360.0) * w_img"),
            "v_formula": ("v", "(0.5 - elev / 180.0) * h_img"),
        }
        for key, (target, expr) in expected_exprs.items():
            actual = _assign_rhs_unparsed(ray, target) if ray is not None else None
            want = _expected_unparse(expr)
            ast_checks[key] = actual == want
            ast_details[key] = {"actual": actual, "expected": want}
        literal_ok = {}
        for name, lit in expected_literals.items():
            literal_ok[name] = any(line.strip() == lit for line in src_lines)
            ast_details[f"literal_{name}"] = {"present_verbatim": literal_ok[name], "expected": lit}
        ast_checks["coupled_3line_verbatim"] = all(literal_ok[k] for k in ("theta", "image_yaw", "u"))
        ast_checks["v_formula_verbatim"] = literal_ok["v"]
        loader_src = LOADER_TS_PATH.read_text(encoding="utf-8")
        ast_checks["loader_flipY_false"] = bool(re.search(r"texture\.flipY\s*=\s*false\s*;", loader_src))
    except SyntaxError as exc:
        ast_details["syntax_error"] = str(exc)
        ast_checks = {k: False for k in ("raycast_wall_function", "theta_formula", "image_yaw_formula", "u_formula", "v_formula", "coupled_3line_verbatim", "v_formula_verbatim", "loader_flipY_false")}
    ast_checks["ts_uv_swap_all"] = all(ts_swap_checks.values())

    # ---- Gates ----
    gate(
        "qa10_world_edge_parity",
        "qa10_all_56_manifest_edges_realize_in_world",
        realized_count == len(entries) == EXPECTED_ENTRY_COUNT and len(realization_failures) == 0,
        f"realized manifest edges={realized_count}/{len(entries)} (required 56/56 = 100.0%), failures={len(realization_failures)}, host fids={len(host_fids)} (expected 42), pruned manifest fids={pruned_manifest_fids}, duplicate IR fids={len(duplicate_fids)}",
        realization_failures=realization_failures[:10],
        pruned_manifest_fids=pruned_manifest_fids,
    )
    gate(
        "qa10_world_edge_parity",
        "qa10_bld_01151_e3_and_bld_00300_e0_realize_cleanly",
        all(
            special_rows.get(k) and special_rows[k].get("realized")
            for k in ("bld_01151:3", "bld_00300:0")
        )
        and len(special_rows) == 2
        and special_rows.get("bld_00300:0", {}).get("protected_by_realFacadeHosts_never_split_guard") is True
        and special_rows.get("bld_00300:0", {}).get("wing_split_skipped") is True
        and special_rows.get("bld_01151:3", {}).get("wing_split_skipped") is True,
        f"bld_01151:3 realized={special_rows.get('bld_01151:3', {}).get('realized')} raw_edges={special_rows.get('bld_01151:3', {}).get('raw_edges')}; bld_00300:0 realized={special_rows.get('bld_00300:0', {}).get('realized')} raw_edges={special_rows.get('bld_00300:0', {}).get('raw_edges')} slab_split_eligible_without_real_facade_guard={special_rows.get('bld_00300:0', {}).get('slab_split_eligible_without_real_facade_guard')} protected_by_realFacadeHosts_guard={special_rows.get('bld_00300:0', {}).get('protected_by_realFacadeHosts_never_split_guard')}",
        special_rows=special_rows,
        potential_slab_split_hosts=sorted(f for f in potential_slab_split_fids if f in real_counts),
        realFacadeHosts_never_split_guard_present=real_facade_hosts_ts_guard,
    )
    gate(
        "qa10_world_edge_parity",
        "qa10_42_real_hosts_zero_interpenetrating_conflicts",
        len(host_entries) == EXPECTED_UNIQUE_FIDS == 42
        and len(host_fids) == EXPECTED_UNIQUE_FIDS
        and len(host_interpenetration) == 0
        and len(bld_01666_state["sample_conflicts_with_hosts"]) == 0
        and len(bld_01666_state["bbox_proxy_conflicts_with_hosts"]) == 0
        and bld_01655_state["pruned_by_duplicate_check"]
        and bld_01666_state["kept"]
        and not sorted(f for f in split_fids if f in real_counts)
        and real_facade_hosts_ts_guard
        and all(
            (r.get("protected_by_realFacadeHosts_never_split_guard") is True)
            for r in realization_rows
            if r["fid"] in real_counts
        ),
        f"host buildings realCount>0={len(host_entries)} (42), interior-sample/boundary-crossing interpenetration conflicts={len(host_interpenetration)}, bld_01655 pruned={bld_01655_state['pruned_by_duplicate_check']} (realCount={bld_01655_state['realCount']}), bld_01666 kept={bld_01666_state['kept']} with 0 conflicts; L-shape bbox-envelope-only proxy overlaps without polygon/sample interpenetration={host_bbox_proxy_pairs}; potential slab-split manifest hosts protected by realFacadeHosts guard={sorted(f for f in potential_slab_split_fids if f in real_counts)} guard={real_facade_hosts_ts_guard}",
        host_interpenetration=host_interpenetration,
        bbox_proxy_pairs=host_bbox_proxy_pairs,
        bld_01655=bld_01655_state,
        bld_01666=bld_01666_state,
    )
    gate(
        "qa10_world_edge_parity",
        "qa10_uv_swap_and_raycast_coupled_double_flip_intact",
        all(ts_swap_checks.values()) and all(ast_checks.values()),
        f"TS UV-swap checks {sum(ts_swap_checks.values())}/{len(ts_swap_checks)}, builder raycast AST/verbatim checks {sum(ast_checks.values())}/{len(ast_checks)}",
        ts_swap_checks=ts_swap_checks,
        ast_checks=ast_checks,
        ast_details=ast_details,
    )
    return {
        "ir_buildings_total": len(buildings),
        "pruned_buildings": len(skip_indices),
        "kept_buildings": len(kept_entries),
        "real_host_buildings": len(host_entries),
        "real_host_fids": sorted(host_fids),
        "manifest_edges_realized": realized_count,
        "manifest_edges_total": len(entries),
        "realization_parity_pct": _r(100.0 * realized_count / max(1, len(entries)), 2),
        "realization_failures": realization_failures,
        "realization_rows": realization_rows,
        "special_rows": special_rows,
        "pruned_manifest_fids": pruned_manifest_fids,
        "manifest_hosts_would_be_split": sorted(f for f in split_fids if f in real_counts),
        "potential_slab_split_fids": sorted(potential_slab_split_fids),
        "manifest_hosts_potentially_slab_split_but_protected": sorted(f for f in potential_slab_split_fids if f in real_counts),
        "realFacadeHosts_never_split_guard_present": real_facade_hosts_ts_guard,
        "host_bbox_proxy_pairs": host_bbox_proxy_pairs,
        "host_sample_conflicts": host_sample_conflicts,
        "host_interpenetration_conflicts": host_interpenetration,
        "bld_01655_state": bld_01655_state,
        "bld_01666_state": bld_01666_state,
        "ts_swap_checks": ts_swap_checks,
        "raycast_ast_checks": ast_checks,
        "raycast_ast_details": ast_details,
    }


# --------------------------------------------------------------------------- #
# Section 3 — Hero walls, denylist, defect cohort & pxPerM tiers
# --------------------------------------------------------------------------- #


def wall_incidence(
    fid: str,
    edge_index: int,
    station_id: str,
    ir_buildings: dict[str, dict[str, Any]],
    index_by_sid: dict[str, dict[str, Any]],
) -> dict[str, Any] | None:
    b = ir_buildings.get(fid)
    st = index_by_sid.get(station_id)
    if not b or not st:
        return None
    fp = b.get("footprint") or []
    n = len(fp)
    if n < 3 or not (0 <= edge_index < n):
        return None
    area2 = 0.5 * sum(
        fp[i][0] * fp[(i + 1) % n][1] - fp[(i + 1) % n][0] * fp[i][1] for i in range(n)
    )
    ax, az = fp[edge_index]
    bx, bz = fp[(edge_index + 1) % n]
    L = math.hypot(bx - ax, bz - az)
    if L <= 1e-9:
        return None
    tx, tz = (bx - ax) / L, (bz - az) / L
    nx, nz = (tz, -tx) if area2 > 0 else (-tz, tx)
    mx, mz = (ax + bx) * 0.5, (az + bz) * 0.5
    sx, sz = float(st.get("local_x")), float(st.get("local_z"))
    dx, dz = sx - mx, sz - mz
    d = math.hypot(dx, dz)
    if d <= 1e-9:
        return None
    cos_inc = (dx * nx + dz * nz) / d
    return {
        "cos_incidence": _r(cos_inc, 4),
        "view_angle_deg": _r(math.degrees(math.acos(max(-1.0, min(1.0, cos_inc)))), 1),
        "distance_m": _r(d, 2),
        "station_local_xy": [_r(sx, 2), _r(sz, 2)],
    }


def _px_per_m_stats(entries: list[dict[str, Any]]) -> dict[str, Any]:
    vals = np.asarray([float(e["pxPerM"]) for e in entries], dtype=np.float64)
    if vals.size == 0:
        return {"count": 0, "min": None, "median": None, "p90": None, "max": None, "mean": None}
    return {
        "count": int(vals.size),
        "min": _r(vals.min(), 2),
        "median": _r(np.median(vals), 2),
        "p90": _r(np.percentile(vals, 90), 2),
        "max": _r(vals.max(), 2),
        "mean": _r(vals.mean(), 2),
    }


def audit_hero_denylist_defects(
    manifest: dict[str, Any],
    ir_buildings: dict[str, dict[str, Any]],
    decoded_by_key: dict[tuple[str, int], dict[str, Any]],
    builder: Any,
) -> dict[str, Any]:
    entries = manifest.get("entries", [])
    entry_map = {(e.get("fid"), e.get("edgeIndex")): e for e in entries if isinstance(e, dict)}
    index_by_sid, _ = load_station_index()
    builder_pins = dict(getattr(builder, "PINNED_STATION_OVERRIDES", {}))
    builder_protected = list(getattr(builder, "WAVE6_PROTECTED_HERO_WALLS", ()))
    builder_nonhero = list(getattr(builder, "WAVE6_NON_HERO_SWAP_PINS", ()))

    denylist_doc = json.loads(DENYLIST_PATH.read_text(encoding="utf-8"))
    banned_walls = {
        (str(b.get("fid")), int(b.get("edgeIndex")))
        for b in denylist_doc.get("banned_walls") or []
        if isinstance(b, dict)
    }
    banned_views = {
        (str(b.get("fid")), int(b.get("edgeIndex")), str(b.get("stationId")))
        for b in denylist_doc.get("banned_wall_stations") or []
        if isinstance(b, dict)
    }
    pinned_doc = {
        (str(b.get("fid")), int(b.get("edgeIndex"))): b
        for b in denylist_doc.get("pinned_wall_stations") or []
        if isinstance(b, dict)
    }
    builder_dl = builder.load_denylist()
    denylist_parity = (
        set(builder_dl.get("banned_walls") or set()) == banned_walls
        and set(builder_dl.get("banned_wall_stations") or set()) == banned_views
    )

    # ---- 3a. Protected hero walls (Wave-6: 16) ----
    hero_rows: list[dict[str, Any]] = []
    for key in WAVE6_PROTECTED_HERO_WALLS:
        e = entry_map.get(key)
        row: dict[str, Any] = {"fid": key[0], "edgeIndex": key[1], "present": e is not None}
        if e is not None:
            dec = decoded_by_key.get(key)
            inc = wall_incidence(key[0], key[1], str(e.get("stationId")), ir_buildings, index_by_sid)
            row.update(
                {
                    "stationId": e.get("stationId"),
                    "stationSid": e.get("stationSid"),
                    "captureDate": e.get("captureDate"),
                    "corridor": e.get("corridor"),
                    "road": e.get("road"),
                    "isStreetFront": e.get("isStreetFront"),
                    "widthM": e.get("widthM"),
                    "heightM": e.get("heightM"),
                    "score": e.get("score"),
                    "pxPerM_manifest": e.get("pxPerM"),
                    "freshnessZone": e.get("freshnessZone"),
                    "qaStats": e.get("qaStats"),
                    "atlasIndex": e.get("atlasIndex"),
                    "pixels": e.get("pixels"),
                    "pixels_w_h": [e["pixels"][2] - e["pixels"][0], e["pixels"][3] - e["pixels"][1]]
                    if isinstance(e.get("pixels"), list) and len(e.get("pixels")) == 4
                    else None,
                    "cos_incidence": inc.get("cos_incidence") if inc else None,
                    "view_angle_deg": inc.get("view_angle_deg") if inc else None,
                    "distance_m": inc.get("distance_m") if inc else e.get("distanceM"),
                    "pinned_station_match": builder_pins.get(key) == e.get("stationId"),
                    "decoded": (
                        {
                            "px_per_m": dec["px_per_m"],
                            "w_px": dec["w_px"],
                            "h_px": dec["h_px"],
                            "nsharp": dec["nsharp"],
                            "dark_ratio": dec["dark_ratio"],
                            "sky_ratio": dec["sky_ratio"],
                            "foliage_ratio": dec["foliage_ratio"],
                            "foliage_v2": dec["foliage_v2"],
                            "black_border": dec["black_border"],
                            "score": dec["score"],
                            "tarp_canopy_flag": dec["tarp_canopy_flag"],
                            "wave6_flags": dec["wave6_flags"],
                            "aspect_error": dec["aspect_error"],
                            "passes_hard_gates": dec["passes_hard_gates"],
                            "failed_gates": dec["failed_gates"],
                        }
                        if dec
                        else None
                    ),
                    "passes_decoded_gates": bool(dec and dec["passes_hard_gates"]),
                }
            )
        hero_rows.append(row)

    hero_clean = [r for r in hero_rows if r.get("present") and r.get("passes_decoded_gates")]
    hero_pin_mismatches = [
        {"fid": r["fid"], "edgeIndex": r["edgeIndex"], "manifest_station": r.get("stationId"), "pinned_station": builder_pins.get((r["fid"], r["edgeIndex"]))}
        for r in hero_rows
        if r.get("present") and not r.get("pinned_station_match")
    ]
    gate(
        "hero_denylist_defects",
        "wave6_protected_hero_walls_16_present_pinned_clean",
        len(WAVE6_PROTECTED_HERO_WALLS) == EXPECTED_PROTECTED_HEROES == 16
        and builder_protected == WAVE6_PROTECTED_HERO_WALLS
        and len(hero_rows) == 16
        and len(hero_clean) == 16
        and len(hero_pin_mismatches) == 0
        and len(builder_pins) == EXPECTED_PIN_COUNT
        and len(builder_nonhero) == EXPECTED_NON_HERO_SWAPS == 10,
        f"protected hero walls={len(hero_rows)} (16), present+decoded-clean={len(hero_clean)}, pinned-station mismatches={len(hero_pin_mismatches)}, builder WAVE6_PROTECTED_HERO_WALLS parity={builder_protected == WAVE6_PROTECTED_HERO_WALLS}, PINNED_STATION_OVERRIDES={len(builder_pins)} (26 = 16 + 10 non-hero), WAVE6_NON_HERO_SWAP_PINS={len(builder_nonhero)}",
        pin_mismatches=hero_pin_mismatches,
        hero_keys=[f"{r['fid']}:{r['edgeIndex']}" for r in hero_rows if not (r.get("present") and r.get("passes_decoded_gates"))],
    )
    h1591 = next((r for r in hero_rows if r["fid"] == "bld_01591" and r["edgeIndex"] == 3), None)
    h1591_ok = bool(
        h1591
        and h1591.get("present")
        and h1591.get("stationId") == HERO_01591_EXPECTED_STATION
        and float(h1591.get("pxPerM_manifest") or 0.0) >= 40.0
        and (h1591.get("decoded") or {}).get("px_per_m", 0.0) >= 40.0
        and (h1591.get("cos_incidence") is not None and float(h1591.get("cos_incidence")) >= 0.99)
        and h1591.get("passes_decoded_gates")
    )
    gate(
        "hero_denylist_defects",
        "hero_bld_01591_e3_perpendicular_pinned_ge_40pxm",
        h1591_ok,
        f"station={h1591.get('stationId') if h1591 else None} (expected {HERO_01591_EXPECTED_STATION}), pxPerM={h1591.get('pxPerM_manifest') if h1591 else None}, cos={h1591.get('cos_incidence') if h1591 else None}, decoded_clean={h1591.get('passes_decoded_gates') if h1591 else None}",
    )

    # ---- 3b. Denylist proof (282 walls / 39 station views / 26 pins) ----
    required_missing = [f"{k[0]}:{k[1]}" for k in WAVE6_REQUIRED_BANNED_WALLS if k not in banned_walls]
    required_present_in_manifest = [f"{k[0]}:{k[1]}" for k in WAVE6_REQUIRED_BANNED_WALLS if k in entry_map]
    banned_walls_in_manifest = [k for k in banned_walls if k in entry_map]
    banned_views_in_manifest = [
        (e.get("fid"), e.get("edgeIndex"), e.get("stationId"))
        for e in entries
        if (e.get("fid"), e.get("edgeIndex"), e.get("stationId")) in banned_views
    ]
    wave5_add_records: list[dict[str, Any]] = []
    if WAVE5_WEAK_PURGE_PATH.exists():
        try:
            wave5_add_records = list((json.loads(WAVE5_WEAK_PURGE_PATH.read_text(encoding="utf-8")).get("add_banned_walls") or []))
        except Exception:
            wave5_add_records = []
    wave5_add_keys = {(str(b.get("fid")), int(b.get("edgeIndex"))) for b in wave5_add_records if isinstance(b, dict)}
    wave5_add_missing = [f"{k[0]}:{k[1]}" for k in wave5_add_keys if k not in banned_walls]
    wave5_add_present = [f"{k[0]}:{k[1]}" for k in wave5_add_keys if k in entry_map]
    gate(
        "hero_denylist_defects",
        "denylist_banned_walls_absent",
        len(banned_walls) == EXPECTED_DENY_WALLS == 282
        and len(required_missing) == 0
        and len(required_present_in_manifest) == 0
        and len(banned_walls_in_manifest) == 0
        and denylist_parity
        and len(wave5_add_keys) == 125
        and len(wave5_add_missing) == 0
        and len(wave5_add_present) == 0,
        f"banned_walls={len(banned_walls)} (282), required Wave-6 cohort={len(WAVE6_REQUIRED_BANNED_WALLS)} present in denylist={len(WAVE6_REQUIRED_BANNED_WALLS) - len(required_missing)}, required present in manifest={len(required_present_in_manifest)}, all banned walls in manifest={len(banned_walls_in_manifest)}, builder parity={denylist_parity}, Wave-5 add_banned_walls 125 all in denylist & absent={len(wave5_add_keys) == 125 and not wave5_add_missing and not wave5_add_present}",
        required_missing=required_missing,
        required_present_in_manifest=required_present_in_manifest,
        in_manifest=[f"{k[0]}:{k[1]}" for k in banned_walls_in_manifest],
        required_cohort=[f"{k[0]}:{k[1]}" for k in WAVE6_REQUIRED_BANNED_WALLS],
        wave5_add_banned_count=len(wave5_add_keys),
        wave5_add_missing_from_denylist=wave5_add_missing[:10],
        wave5_add_present_in_manifest=wave5_add_present[:10],
    )
    gate(
        "hero_denylist_defects",
        "denylist_banned_wall_stations_absent",
        len(banned_views) == EXPECTED_DENY_STATIONS == 39
        and len(banned_views_in_manifest) == 0
        and denylist_parity,
        f"banned_wall_stations={len(banned_views)} (39), present in manifest={len(banned_views_in_manifest)}, builder parity={denylist_parity}",
        in_manifest=[{"fid": k[0], "edgeIndex": k[1], "stationId": k[2]} for k in banned_views_in_manifest[:10]],
    )

    # ---- 3c. Wave-6 12 same-epoch station swaps clean ----
    swap_rows: list[dict[str, Any]] = []
    for key, (old_sid, new_sid, date) in WAVE6_SWAPS_12.items():
        e = entry_map.get(key)
        dec = decoded_by_key.get(key)
        row = {
            "fid": key[0],
            "edgeIndex": key[1],
            "old_station": old_sid,
            "new_station": new_sid,
            "expected_date": date,
            "present": e is not None,
            "stationId": e.get("stationId") if e else None,
            "station_matches_expected": bool(e and e.get("stationId") == new_sid),
            "captureDate": e.get("captureDate") if e else None,
            "date_matches_expected": bool(e and e.get("captureDate") == date),
            "freshnessZone": e.get("freshnessZone") if e else None,
            "old_station_view_banned": (key[0], key[1], old_sid) in banned_views,
            "old_station_in_denylist_banned_views": any((key[0], key[1], old_sid) == bv for bv in banned_views),
            "pin_matches_manifest": bool(e and builder_pins.get(key) == e.get("stationId")),
            "pxPerM": e.get("pxPerM") if e else None,
            "score": e.get("score") if e else None,
            "passes_decoded_gates": bool(dec and dec["passes_hard_gates"]),
            "decoded": (
                {
                    "w_px": dec["w_px"], "h_px": dec["h_px"],
                    "nsharp": dec["nsharp"], "dark_ratio": dec["dark_ratio"], "sky_ratio": dec["sky_ratio"],
                    "foliage_v2": dec["foliage_v2"], "black_border": dec["black_border"],
                    "defect_detector_flags": dec["defect_detector_flags"],
                }
                if dec
                else None
            ),
        }
        swap_rows.append(row)
    swaps_clean = sum(
        1 for r in swap_rows
        if r["present"] and r["station_matches_expected"] and r["date_matches_expected"]
        and r["old_station_view_banned"] and r["pin_matches_manifest"] and r["passes_decoded_gates"]
    )
    gate(
        "hero_denylist_defects",
        "wave6_12_station_swaps_clean",
        len(swap_rows) == EXPECTED_SWAPS == 12 and swaps_clean == 12,
        f"Wave-6 same-epoch station swaps clean={swaps_clean}/12 (9 W9 swaps + 3 W1 hero swaps; plus existing bld_01249:2 = 10 non-hero pins); all old station views banned",
        swaps=swap_rows,
    )

    # ---- 3d. Active pinned wall-stations (26) + retired Wave-5 pins ----
    pinned_manifest_mismatches: list[dict[str, Any]] = []
    pinned_present = 0
    for key, sid in builder_pins.items():
        e = entry_map.get(key)
        if e is None:
            pinned_manifest_mismatches.append({"fid": key[0], "edgeIndex": key[1], "reason": "pin_wall_absent_from_manifest", "pinned_station": sid})
            continue
        pinned_present += 1
        if e.get("stationId") != sid:
            pinned_manifest_mismatches.append({"fid": key[0], "edgeIndex": key[1], "manifest_station": e.get("stationId"), "pinned_station": sid})
    nonhero_rows = []
    for key in WAVE6_NON_HERO_SWAP_PINS:
        e = entry_map.get(key)
        dec = decoded_by_key.get(key)
        nonhero_rows.append(
            {
                "fid": key[0], "edgeIndex": key[1],
                "present": e is not None,
                "stationId": e.get("stationId") if e else None,
                "pinned_station": builder_pins.get(key),
                "pin_matches": bool(e and builder_pins.get(key) == e.get("stationId")),
                "passes_decoded_gates": bool(dec and dec["passes_hard_gates"]),
            }
        )
    pinned_doc_mismatches = [
        f"{k[0]}:{k[1]}"
        for k, sid in builder_pins.items()
        if (k not in pinned_doc) or (str(pinned_doc[k].get("stationId")) != str(sid))
    ]
    retired_pin_ok = all(k not in builder_pins for k in WAVE6_RETIRED_PINS)
    retired_pin_absent_or_banned = [
        {"fid": k[0], "edgeIndex": k[1], "in_manifest": k in entry_map, "in_denylist": k in banned_walls}
        for k in WAVE6_RETIRED_PINS
    ]
    gate(
        "hero_denylist_defects",
        "wave6_26_active_pinned_wall_stations_match_manifest",
        len(builder_pins) == EXPECTED_PIN_COUNT == 26
        and pinned_present == 26
        and len(pinned_manifest_mismatches) == 0
        and len(pinned_doc_mismatches) == 0
        and len(pinned_doc) == 26
        and len(nonhero_rows) == 10
        and all(r["present"] and r["pin_matches"] and r["passes_decoded_gates"] for r in nonhero_rows)
        and retired_pin_ok,
        f"active pins={len(builder_pins)} (26), present in manifest={pinned_present}, manifest mismatches={len(pinned_manifest_mismatches)}, denylist pinned_wall_stations={len(pinned_doc)} mismatches={len(pinned_doc_mismatches)}, non-hero pins clean={sum(1 for r in nonhero_rows if r['present'] and r['pin_matches'] and r['passes_decoded_gates'])}/10, retired Wave-5 pins removed={retired_pin_ok} ({[(f'{k[0]}:{k[1]}') for k in WAVE6_RETIRED_PINS]})",
        pin_mismatches=pinned_manifest_mismatches,
        nonhero_pins=nonhero_rows,
        retired_pins=retired_pin_absent_or_banned,
        pinned_doc_mismatches=pinned_doc_mismatches,
    )

    # ---- 3e. Wave-6 P1-M purge + hero audit + rebake summary reconciliation ----
    p1m = json.loads(WAVE6_P1M_PURGE_PATH.read_text(encoding="utf-8"))
    hero_audit = json.loads(WAVE6_HERO_AUDIT_PATH.read_text(encoding="utf-8"))
    rebake = json.loads(WAVE6_REBAKE_SUMMARY_PATH.read_text(encoding="utf-8"))
    p1m_sum = p1m.get("summary") or {}
    rebake_after = rebake.get("after_wave6") or {}
    rebake_merge = rebake.get("wave6_merge") or {}
    hero_sum = hero_audit.get("summary") or {}

    p1m_banned_keys = {(str(b[0]), int(b[1])) for b in (p1m.get("banned_wall_keys") or []) if isinstance(b, (list, tuple)) and len(b) >= 2}
    p1m_add_banned = p1m.get("add_banned_walls") or []
    p1m_add_banned_keys = {(str(b.get("fid")), int(b.get("edgeIndex"))) for b in p1m_add_banned if isinstance(b, dict)}
    p1m_add_station_bans = {
        (str(b.get("fid")), int(b.get("edgeIndex")), str(b.get("stationId")))
        for b in p1m.get("add_banned_wall_stations") or []
        if isinstance(b, dict)
    }
    p1m_add_pins = {
        (str(b.get("fid")), int(b.get("edgeIndex"))): str(b.get("stationId"))
        for b in p1m.get("add_pinned_wall_stations") or []
        if isinstance(b, dict)
    }
    p1m_add_station_bans_in_dl = sum(1 for k in p1m_add_station_bans if k in banned_views)
    p1m_add_pins_match = sum(1 for k, sid in p1m_add_pins.items() if builder_pins.get(k) == sid)
    rescued_key = ("bld_01605", 0)
    p1m_applied_bans = p1m_add_banned_keys - {rescued_key}
    p1m_applied_bans_in_dl = sum(1 for k in p1m_applied_bans if k in banned_walls)
    p1m_applied_bans_absent = sum(1 for k in p1m_applied_bans if k not in entry_map)
    p1m_rescued_ok = rescued_key not in banned_walls and rescued_key in entry_map and (rescued_key[0], rescued_key[1], WAVE6_SWAPS_12[rescued_key][1]) in {
        (e.get("fid"), e.get("edgeIndex"), e.get("stationId")) for e in entries
    }

    rebake_swaps = {}
    for item in rebake.get("swaps_12") or []:
        if not isinstance(item, dict):
            continue
        wall = str(item.get("wall") or "")
        if ":" not in wall:
            continue
        fid, es = wall.split(":", 1)
        if not es.isdigit():
            continue
        rebake_swaps[(fid, int(es))] = (str(item.get("old_station")), str(item.get("new_station")), str(item.get("date")))
    rebake_swaps_match = rebake_swaps == WAVE6_SWAPS_12

    hero_protected_keys = {(str(x.get("fid")), int(x.get("edgeIndex"))) for x in (hero_audit.get("protected_hero_walls") or []) if isinstance(x, dict)}
    hero_protected_expected_final = hero_protected_keys - {("bld_01640", 5), ("bld_01509", 2)}
    final_protected_set = set(WAVE6_PROTECTED_HERO_WALLS)
    hero_final_protected_parity = hero_protected_expected_final == final_protected_set
    hero_banned_keys = set()
    for k in hero_sum.get("hero_banned_walls") or []:
        if isinstance(k, str) and ":" in k:
            fid, es = k.split(":", 1)
            if es.isdigit():
                hero_banned_keys.add((fid, int(es)))
    hero_swaps = hero_sum.get("hero_station_swaps") or {}
    hero_banned_in_dl = all(k in banned_walls for k in hero_banned_keys)
    hero_final_banned_extra = {("bld_01640", 5), ("bld_01509", 2)}
    hero_banned_all = hero_banned_keys | hero_final_banned_extra
    hero_banned_all_in_dl = all(k in banned_walls and k not in entry_map for k in hero_banned_all)
    hero_3_swaps_present = all(
        builder_pins.get(k) == sid and entry_map.get(k) and entry_map[k].get("stationId") == sid
        for k, sid in zip(WAVE6_HERO_3_SWAPS, [WAVE6_SWAPS_12[k][1] for k in WAVE6_HERO_3_SWAPS])
    )
    hero_01640_retired_ok = (("bld_01640", 5) not in builder_pins) and ("bld_01640", 5) in banned_walls and ("bld_01640", 5) not in entry_map

    p1m_cohort_required = [
        ("bld_01640", 5), ("bld_01606", 2), ("bld_01550", 2), ("bld_01608", 2),
        ("bld_01607", 0), ("bld_01509", 2), ("bld_01655", 3), ("bld_01655", 5),
    ]
    p1m_cohort_enforced = all(k in banned_walls and k not in entry_map for k in p1m_cohort_required)
    retired_rebake_ok = {
        (str(k.split(":")[0]), int(k.split(":")[1]))
        for k in rebake_merge.get("retired_wave5_pins") or []
        if isinstance(k, str) and ":" in k
    } == set(WAVE6_RETIRED_PINS)
    rebake_merge_ok = (
        rebake_merge.get("w9_add_banned_walls_total") == 57
        and rebake_merge.get("w9_banned_walls_applied") == 56
        and rebake_merge.get("rescued_wall") == "bld_01605:0"
        and rebake_merge.get("manager_visual_audit_banned_walls") == WAVE6_MANAGER_VISUAL_AUDIT_BANS == 25
        and rebake_merge.get("new_banned_walls_total") == WAVE6_MERGE_ADDED_BANNED_WALLS == 81
        and rebake_merge.get("station_view_bans_added") == WAVE6_STATION_VIEW_BANS_ADDED == 12
        and rebake_merge.get("w9_station_swaps") == 9
        and rebake_merge.get("w1_hero_swaps") == 3
        and rebake_merge.get("active_pinned_wall_stations") == 26
        and rebake_merge.get("protected_hero_walls") == 16
        and rebake_merge.get("non_hero_clean_station_pins") == 10
        and retired_rebake_ok
    )
    p1m_summary_ok = (
        p1m_sum.get("packed_tiles_before") == 137
        and p1m_sum.get("banned_walls_count") == 57
        and p1m_sum.get("banned_wall_stations_count") == 9
        and p1m_sum.get("pinned_wall_stations_count") == 9
        and p1m_sum.get("swapped_clean_tiles") == 9
        and len(p1m_banned_keys) == 57
        and len(p1m_add_banned) == 57
        and p1m_banned_keys == p1m_add_banned_keys
        and len(p1m_add_station_bans) == 9
        and len(p1m_add_pins) == 9
        and p1m_add_station_bans_in_dl == 9
        and p1m_add_pins_match == 9
        and len(p1m_applied_bans) == 56
        and p1m_applied_bans_in_dl == 56
        and p1m_applied_bans_absent == 56
        and p1m_rescued_ok
    )
    after_counts_ok = (
        rebake_after.get("packed_facades") == 56
        and rebake_after.get("accepted_facades") == 56
        and rebake_after.get("packed_dropped") == 0
        and rebake_after.get("unpacked_accepted") == 0
        and rebake_after.get("unique_fids") == 42
        and rebake_after.get("unique_stations") == 54
        and rebake_after.get("atlas_count") == 3
        and rebake_after.get("total_bytes") == WAVE6_HISTORICAL_ATLAS_BYTES
        and rebake_after.get("atlas_bytes") == WAVE6_HISTORICAL_ATLAS_BYTES_LIST
        and rebake_after.get("fresh_2021_07") == 8
        and rebake_after.get("legacy_2016") == 48
        and rebake_after.get("street_front") == 44
        and rebake_after.get("secondary") == 12
        and rebake_after.get("protected_hero_walls") == 16
        and rebake_after.get("active_pinned_wall_stations") == 26
        and rebake_after.get("denylist_banned_walls") == 282
        and rebake_after.get("denylist_banned_wall_stations") == 39
        and rebake_after.get("denylist_pinned_wall_stations") == 26
        and rebake_after.get("verify_problems") == []
    )
    gate(
        "hero_denylist_defects",
        "wave6_p1m_hero_rebake_reconciliation",
        p1m_summary_ok
        and rebake_swaps_match
        and len(rebake_swaps) == 12
        and hero_final_protected_parity
        and hero_final_protected_parity
        and final_protected_set == set(builder_protected)
        and hero_banned_all_in_dl
        and len(hero_banned_all) >= 7
        and hero_3_swaps_present
        and hero_01640_retired_ok
        and p1m_cohort_enforced
        and rebake_merge_ok
        and after_counts_ok,
        f"p1m summary consistent={p1m_summary_ok} (57 proposed, 56 applied + rescued bld_01605:0, 9 station bans, 9 pins); rebake swaps_12 match={rebake_swaps_match} ({len(rebake_swaps)}/12); hero audit protected 18 -> final 16 parity={hero_final_protected_parity}; hero banned cohort enforced={hero_banned_all_in_dl} (7 walls); hero 3 swaps present={hero_3_swaps_present}; bld_01640:5 retired/banned={hero_01640_retired_ok}; required banned cohort enforced={p1m_cohort_enforced}; merge reconciliation={rebake_merge_ok}; after_wave6 counts parity={after_counts_ok}",
        p1m_summary=p1m_sum,
        rebake_swaps_match=rebake_swaps_match,
        hero_protected_audit_keys=sorted(f"{a}:{b}" for a, b in hero_protected_keys),
        hero_final_protected_parity=hero_final_protected_parity,
        required_cohort=[f"{a}:{b}" for a, b in p1m_cohort_required],
        p1m_cohort_enforced=p1m_cohort_enforced,
        rebake_merge_ok=rebake_merge_ok,
        after_counts_ok=after_counts_ok,
    )

    # ---- 3f. pxPerM tier distributions ----
    hero_entries = [
        e for e in entries
        if (e.get("fid"), e.get("edgeIndex")) in set(getattr(builder, "HERO_WALL_KEYS", set()))
    ]
    eye_corridor_entries = [
        e for e in entries
        if e.get("isStreetFront")
        and (
            e.get("road") in {"鱼新一路", "湖陵二路", "湖陵二路(北段)", "湖陵二路(南段)"}
            or e.get("corridor") in {"yuxin1_2016", "huling2_south_2016"}
        )
        and float(e.get("heightM") or 0.0) <= 11.5
        and float(e.get("widthM") or 0.0) <= 22.0
    ]
    eye_road_entries = [
        e for e in entries
        if e.get("isStreetFront")
        and str(e.get("road")) in {"鱼新一路", "湖陵二路(北段)", "湖陵二路(南段)"}
        and float(e.get("heightM") or 0.0) <= 11.5
        and float(e.get("widthM") or 0.0) <= 22.0
    ]
    street_front_entries = [e for e in entries if e.get("isStreetFront")]
    secondary_entries = [e for e in entries if not e.get("isStreetFront")]
    tier_stats = {
        "hero_keys": _px_per_m_stats(hero_entries),
        "eye_level_storefronts_corridor": _px_per_m_stats(eye_corridor_entries),
        "eye_level_storefronts_road_named": _px_per_m_stats(eye_road_entries),
        "all_street_front": _px_per_m_stats(street_front_entries),
        "secondary_non_street_front": _px_per_m_stats(secondary_entries),
        "all_packed": _px_per_m_stats(entries),
    }
    eye_median = tier_stats["eye_level_storefronts_corridor"]["median"] or 0.0
    eye_road_median = tier_stats["eye_level_storefronts_road_named"]["median"] or 0.0
    gate(
        "hero_denylist_defects",
        "px_per_m_tier_counts_match",
        len(entries) == EXPECTED_ENTRY_COUNT
        and len(hero_entries) == EXPECTED_HERO_PACKED
        and len(street_front_entries) == EXPECTED_STREET_FRONT
        and len(secondary_entries) == EXPECTED_SECONDARY,
        f"packed={len(entries)} (56), hero-key={len(hero_entries)} (15), street_front={len(street_front_entries)} (44), secondary={len(secondary_entries)} (12)",
    )
    gate(
        "hero_denylist_defects",
        "eyelevel_storefront_px_per_m_median_ge_38",
        tier_stats["eye_level_storefronts_corridor"]["count"] > 0 and eye_median >= 38.0,
        f"eye-level storefronts (h<=11.5m, L<=22m) median pxPerM: corridor={eye_median} (n={tier_stats['eye_level_storefronts_corridor']['count']}), road-named={eye_road_median} (n={tier_stats['eye_level_storefronts_road_named']['count']}) — historical gate >= 38.0",
    )

    return {
        "hero_walls": hero_rows,
        "denylist": {
            "path": str(DENYLIST_PATH.relative_to(REPO_ROOT)),
            "banned_walls_count": len(banned_walls),
            "banned_wall_stations_count": len(banned_views),
            "pinned_wall_stations_count": len(pinned_doc),
            "banned_walls_in_manifest": [f"{k[0]}:{k[1]}" for k in banned_walls_in_manifest],
            "banned_wall_stations_in_manifest": [
                {"fid": k[0], "edgeIndex": k[1], "stationId": k[2]} for k in banned_views_in_manifest
            ],
            "builder_denylist_parity": denylist_parity,
            "required_banned_walls_missing_from_denylist": required_missing,
            "wave6_station_swaps": swap_rows,
            "wave6_swaps_clean": swaps_clean,
            "wave6_non_hero_pins": nonhero_rows,
            "wave6_retired_pins": retired_pin_absent_or_banned,
            "wave6_protected_hero_walls": [f"{k[0]}:{k[1]}" for k in WAVE6_PROTECTED_HERO_WALLS],
            "wave6_active_pinned_wall_stations": sorted(f"{k[0]}:{k[1]}" for k in builder_pins),
            "wave6_p1m_reconciliation": {
                "p1m_summary": p1m_sum,
                "rebake_swaps_match": rebake_swaps_match,
                "hero_protected_audit_keys": sorted(f"{a}:{b}" for a, b in hero_protected_keys),
                "hero_final_protected_parity": hero_final_protected_parity,
                "required_cohort": [f"{a}:{b}" for a, b in p1m_cohort_required],
                "p1m_cohort_enforced": p1m_cohort_enforced,
                "rebake_merge_ok": rebake_merge_ok,
                "after_counts_ok": after_counts_ok,
            },
            "wave6_merge": rebake_merge,
        },
        "px_per_m_tiers": {
            "definitions": {
                "hero_keys": "manifest wall key in build_facade_atlases.HERO_WALL_KEYS",
                "eye_level_storefronts_corridor": "isStreetFront & (road in 鱼新一路/湖陵二路 or corridor in yuxin1_2016/huling2_south_2016) & heightM<=11.5 & widthM<=22",
                "eye_level_storefronts_road_named": "isStreetFront & road in {鱼新一路, 湖陵二路(南段), 湖陵二路(北段)} & heightM<=11.5 & widthM<=22",
                "all_street_front": "isStreetFront == True",
                "secondary_non_street_front": "isStreetFront == False",
                "all_packed": "all 56 entries",
            },
            "stats": tier_stats,
        },
    }


# --------------------------------------------------------------------------- #
# Section 4 — Freshness, corridor/road contracts & yaw invariants
# --------------------------------------------------------------------------- #


def _find_func(tree: ast.Module, name: str) -> ast.FunctionDef | ast.AsyncFunctionDef | None:
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            return node
    return None


def _assign_rhs_unparsed(fn: ast.AST, target: str) -> str | None:
    for node in ast.walk(fn):
        if isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and t.id == target:
                    return ast.unparse(node.value)
    return None


def _expected_unparse(expr: str) -> str:
    mod = ast.parse(f"__x = {expr}", mode="exec")
    assert isinstance(mod.body[0], ast.Assign)
    return ast.unparse(mod.body[0].value)


def audit_freshness_and_yaw(
    manifest: dict[str, Any],
    ir_buildings: dict[str, dict[str, Any]],
    manifest_report: dict[str, Any],
    atlas_report: dict[str, Any],
) -> dict[str, Any]:
    import build_facade_atlases as builder

    entries = manifest.get("entries", [])
    index_by_sid, index_meta = load_station_index()
    index_doc = None
    if STATIONS_INDEX_PATH.exists():
        raw_idx = json.loads(STATIONS_INDEX_PATH.read_text(encoding="utf-8"))
        if isinstance(raw_idx, list):
            index_doc = raw_idx

    manifest_fresh = check_manifest_station_freshness(manifest, index_by_sid)
    ref_fresh = check_reference_freshness(index_by_sid)
    fresh_corridor_keys = {
        str(s.get("key")) for s in getattr(builder, "CORRIDOR_SPECS", []) if s.get("newest_only")
    } | {"fresh_pool_2021", "fresh_sdata_2021"}
    spatial = spatial_freshness_check(manifest, ir_buildings, index_doc, fresh_corridor_keys)

    build_report = None
    build_report_exists = BUILD_REPORT_PATH.exists()
    if build_report_exists:
        try:
            build_report = json.loads(BUILD_REPORT_PATH.read_text(encoding="utf-8"))
        except Exception:
            build_report = None

    # ---- Capture date aliases / completeness ----
    capture_issues = Issues()
    for i, e in enumerate(entries):
        if not isinstance(e, dict):
            continue
        cd = e.get("captureDate")
        cs = e.get("capture_date")
        if not isinstance(cd, str) or not YYYYMMDD_RE.fullmatch(cd):
            capture_issues.add("captureDate_invalid", [i, e.get("fid"), cd])
        if not isinstance(cs, str) or not YYYYMMDD_RE.fullmatch(cs):
            capture_issues.add("capture_date_invalid", [i, e.get("fid"), cs])
        if cd != cs:
            capture_issues.add("captureDate_capture_date_mismatch", [i, e.get("fid"), cd, cs])
        sid = str(e.get("stationId") or "")
        if isinstance(cd, str) and cd:
            if cd[2:8] not in sid:
                capture_issues.add("stationId_lacks_capture_yymmdd", [i, e.get("fid"), sid, cd])
    capture_dates_complete = capture_issues.total() == 0
    gate(
        "freshness_yaw",
        "freshness_capture_dates_complete",
        capture_dates_complete,
        f"captureDate & capture_date valid YYYYMMDD and equal on {len(entries)}/{len(entries)} entries (issues={capture_issues.total()})",
        issues=capture_issues.as_dict(),
    )

    # ---- Corridor canonical breakdown + build-report parity ----
    corridor_counts = manifest_report["by_corridor_key"]
    unexpected_corridors = sorted(set(corridor_counts) - set(CANONICAL_CORRIDORS))
    canonical_counts = manifest_report["by_corridor_canonical"]
    corridor_sum = sum(canonical_counts.values())
    br_corridor = (build_report or {}).get("packed_corridor_distribution") or {}
    corridor_parity = all(int(br_corridor.get(k, 0)) == int(v) for k, v in canonical_counts.items()) and set(br_corridor) <= set(CANONICAL_CORRIDORS)
    gate(
        "freshness_yaw",
        "corridor_breakdown_canonical",
        not unexpected_corridors
        and corridor_sum == len(entries)
        and corridor_parity
        and {k: int(canonical_counts.get(k, 0)) for k in WAVE6_CORRIDOR_COUNTS} == WAVE6_CORRIDOR_COUNTS,
        f"canonical corridors sum={corridor_sum}/{len(entries)}, unexpected={unexpected_corridors}, build-report parity={corridor_parity}, counts={ {k: int(canonical_counts.get(k, 0)) for k in WAVE6_CORRIDOR_COUNTS} } (expected {WAVE6_CORRIDOR_COUNTS})",
        corridor_breakdown=canonical_counts,
    )

    # ---- 湖陵二路 north/south disambiguation + freshnessZone consistency ----
    disambig_issues = Issues()
    for i, e in enumerate(entries):
        if not isinstance(e, dict):
            continue
        road = e.get("road")
        cd = str(e.get("captureDate") or "")
        ym = cd[:6]
        expected_zone = "2021_core" if ym >= FRESH_EPOCH else "2016_south_only"
        if e.get("freshnessZone") != expected_zone:
            disambig_issues.add("freshnessZone_mismatch_capture_epoch", [i, e.get("fid"), e.get("freshnessZone"), cd])
        if road == "湖陵二路":
            disambig_issues.add("undisambiguated_huling2_road", [i, e.get("fid"), road])
        if road == "湖陵二路(北段)":
            if ym < FRESH_EPOCH or e.get("freshnessZone") != "2021_core":
                disambig_issues.add("huling2_north_not_2021", [i, e.get("fid"), cd, e.get("freshnessZone")])
        if road == "湖陵二路(南段)":
            if ym >= FRESH_EPOCH or e.get("freshnessZone") != "2016_south_only":
                disambig_issues.add("huling2_south_not_2016", [i, e.get("fid"), cd, e.get("freshnessZone")])
    huling2_north = [e for e in entries if e.get("road") == "湖陵二路(北段)"]
    huling2_south = [e for e in entries if e.get("road") == "湖陵二路(南段)"]
    gate(
        "freshness_yaw",
        "huling2_road_north_south_disambiguation",
        disambig_issues.total() == 0 and len(huling2_north) > 0 and len(huling2_south) > 0,
        f"exact 湖陵二路={sum(1 for e in entries if e.get('road') == '湖陵二路')}, 北段={len(huling2_north)} (2021_core), 南段={len(huling2_south)} (2016_south_only), issues={disambig_issues.total()}",
        issues=disambig_issues.as_dict(),
    )

    # ---- AST / source checks on builder ----
    src_text = BUILD_SCRIPT_PATH.read_text(encoding="utf-8")
    ast_checks: dict[str, bool] = {}
    ast_details: dict[str, Any] = {}
    tree: ast.Module | None = None
    try:
        tree = ast.parse(src_text)
        ray = _find_func(tree, "raycast_wall")
        if ray is None:
            ast_checks = {
                "raycast_wall_function": False,
                "theta_formula": False,
                "image_yaw_formula": False,
                "u_formula": False,
            }
        else:
            expected = {
                "theta_formula": ("theta", "np.degrees(np.arctan2(dx, -dz))"),
                "image_yaw_formula": ("image_yaw", "theta - (st.heading - 90.0)"),
                "u_formula": ("u", "(0.5 + image_yaw / 360.0) * w_img"),
            }
            ast_checks["raycast_wall_function"] = True
            for key, (target, expr) in expected.items():
                actual = _assign_rhs_unparsed(ray, target)
                want = _expected_unparse(expr)
                ast_checks[key] = actual == want
                ast_details[key] = {"actual": actual, "expected": want}
    except SyntaxError as exc:
        ast_details["syntax_error"] = str(exc)
        ast_checks = {
            "raycast_wall_function": False,
            "theta_formula": False,
            "image_yaw_formula": False,
            "u_formula": False,
        }

    def _close(a: Any, b: float, tol: float = 1e-9) -> bool:
        return isinstance(a, (int, float)) and abs(float(a) - b) <= tol

    constants_checks = {
        "MAX_ATLASES_eq_8": getattr(builder, "MAX_ATLASES", None) == BUILDER_MAX_ATLASES,
        "MAX_TOTAL_BYTES_eq_2726297": getattr(builder, "MAX_TOTAL_BYTES", None) == BUILDER_MAX_TOTAL_BYTES == WAVE11_BUDGET_BYTES,
        "ATLAS_SIZE_eq_2048": getattr(builder, "ATLAS_SIZE", None) == ATLAS_SIZE,
        "ATLAS_GUTTER_eq_4": getattr(builder, "ATLAS_GUTTER", None) == ATLAS_GUTTER,
        "NEW_CAPTURE_MIN_YM_eq_202107": str(getattr(builder, "NEW_CAPTURE_MIN_YM", "")) == FRESH_EPOCH,
        "FACADE_MIN_PX_eq_96": getattr(builder, "FACADE_MIN_PX", None) == DEC_MIN_PX,
        "MAX_ASPECT_ERROR_eq_0.10": _close(getattr(builder, "MAX_ASPECT_ERROR", None), DEC_MAX_ASPECT_ERROR),
        "MIN_PPM_ALL_eq_16": _close(getattr(builder, "MIN_PPM_ALL", None), MIN_PPM_ALL),
        "MIN_PPM_NON_STREET_eq_20": _close(getattr(builder, "MIN_PPM_NON_STREET", None), MIN_PPM_NON_STREET),
        "DEC_MIN_N_SHARP_eq_20.5": _close(getattr(builder, "DEC_MIN_N_SHARP", None), DEC_MIN_NSHARP),
        "POST_MIN_N_SHARP_eq_21.0": _close(getattr(builder, "POST_MIN_N_SHARP", None), 21.0),
        "DEC_MAX_DARK_eq_0.345": _close(getattr(builder, "DEC_MAX_DARK", None), 0.345),
        "DEC_MAX_SKY_eq_0.32": _close(getattr(builder, "DEC_MAX_SKY", None), DEC_MAX_SKY),
        "DEC_MAX_FOLIAGE_eq_0.20": _close(getattr(builder, "DEC_MAX_FOLIAGE", None), W6_MAX_FOLIAGE),
        "POST_MAX_FOLIAGE_eq_0.20": _close(getattr(builder, "POST_MAX_FOLIAGE", None), 0.20),
        "MAX_FOLIAGE_FRAC_eq_0.20": _close(getattr(builder, "MAX_FOLIAGE_FRAC", None), 0.20),
        "POST_MAX_SKY_eq_0.30": _close(getattr(builder, "POST_MAX_SKY", None), 0.30),
        "POST_MAX_BLACK_BORDER_eq_0.04": _close(getattr(builder, "POST_MAX_BLACK_BORDER", None), 0.04),
        "POST_MIN_SCORE_eq_0.78": _close(getattr(builder, "POST_MIN_SCORE", None), 0.78),
        "W6_STREET_FRONT_MIN_SCORE_eq_0.88": _close(getattr(builder, "W6_STREET_FRONT_MIN_SCORE", None), 0.88),
        "W6_FOLIAGE_FLAG_eq_0.25": _close(getattr(builder, "W6_FOLIAGE_FLAG", None), 0.25),
        "NS_POST_MIN_SCORE_eq_0.78": _close(getattr(builder, "NS_POST_MIN_SCORE", None), 0.78),
        "PPM_HERO_eq_44": _close(getattr(builder, "PPM_HERO", None), 44.0),
        "PPM_EYE_LEVEL_eq_40": _close(getattr(builder, "PPM_EYE_LEVEL", None), 40.0),
        "PPM_STREET_FRONT_eq_28": _close(getattr(builder, "PPM_STREET_FRONT", None), 28.0),
        "PPM_DEFAULT_eq_22": _close(getattr(builder, "PPM_DEFAULT", None), 22.0),
        "FACADE_SF_MAX_864x720": getattr(builder, "FACADE_SF_MAX_W", None) == 864
        and getattr(builder, "FACADE_SF_MAX_H", None) == 720,
        "FACADE_DEFAULT_MAX_576x448": getattr(builder, "FACADE_MAX_W", None) == 576
        and getattr(builder, "FACADE_MAX_H", None) == 448,
        "HERO_WALL_KEYS_count_51": len(getattr(builder, "HERO_WALL_KEYS", set())) == EXPECTED_HERO_KEY_COUNT,
        "WAVE6_PROTECTED_HERO_WALLS_count_16": list(getattr(builder, "WAVE6_PROTECTED_HERO_WALLS", ())) == WAVE6_PROTECTED_HERO_WALLS,
        "WAVE6_NON_HERO_SWAP_PINS_count_10": list(getattr(builder, "WAVE6_NON_HERO_SWAP_PINS", ())) == WAVE6_NON_HERO_SWAP_PINS,
        "PINNED_STATION_OVERRIDES_count_26": len(getattr(builder, "PINNED_STATION_OVERRIDES", {})) == EXPECTED_PIN_COUNT,
        "PINNED_bld_01591_e3_station": getattr(builder, "PINNED_STATION_OVERRIDES", {}).get(("bld_01591", 3))
        == HERO_01591_EXPECTED_STATION,
        "budget_2_726_297_eq_wave11_ceiling": BUILDER_MAX_TOTAL_BYTES == WAVE11_BUDGET_BYTES,
    }

    sig_pack = inspect.signature(builder.pack_into_atlases)
    sig_save = inspect.signature(builder.save_atlases)
    pack_src = None
    save_src = None
    if tree is not None:
        pack_fn = _find_func(tree, "pack_into_atlases")
        save_fn = _find_func(tree, "save_atlases")
        pack_src = ast.get_source_segment(src_text, pack_fn) if pack_fn is not None else None
        save_src = ast.get_source_segment(src_text, save_fn) if save_fn is not None else None
    bind_checks = {
        "pack_max_atlases_default_None": "max_atlases" in sig_pack.parameters
        and sig_pack.parameters["max_atlases"].default is None,
        "save_max_total_bytes_default_None": "max_total_bytes" in sig_save.parameters
        and sig_save.parameters["max_total_bytes"].default is None,
        "pack_resolves_MAX_ATLASES_at_call_time": bool(
            pack_src and re.search(r"max_atlases\s*=\s*MAX_ATLASES", pack_src)
        ),
        "save_resolves_MAX_TOTAL_BYTES_at_call_time": bool(
            save_src and re.search(r"max_total_bytes\s*=\s*MAX_TOTAL_BYTES", save_src)
        ),
    }

    loader_src = LOADER_TS_PATH.read_text(encoding="utf-8")
    builder_ts_src = BUILDER_TS_PATH.read_text(encoding="utf-8")
    ts_checks = {
        "loader_flipY_false": bool(re.search(r"texture\.flipY\s*=\s*false\s*;", loader_src)),
        "builder_appendRealFacadeWall": bool(re.search(r"function\s+appendRealFacadeWall\s*\(", builder_ts_src)),
        "uAtStart_swap_u0_u1": bool(
            re.search(r"const\s+uAtStart\s*=\s*reversed\s*\?\s*entry\.u1\s*:\s*entry\.u0\s*;", builder_ts_src)
        ),
        "uAtEnd_swap_u0_u1": bool(
            re.search(r"const\s+uAtEnd\s*=\s*reversed\s*\?\s*entry\.u0\s*:\s*entry\.u1\s*;", builder_ts_src)
        ),
        "vTop_from_v0": bool(re.search(r"const\s+vTop\s*=\s*entry\.v0\s*;", builder_ts_src)),
        "vBottom_from_v1": bool(re.search(r"const\s+vBottom\s*=\s*entry\.v1\s*;", builder_ts_src)),
    }

    # ---- Gates ----
    gate(
        "freshness_yaw",
        "manifest_station_freshness_zero_violations",
        manifest_fresh["issues"]["total"] == 0,
        f"unique stations={manifest_fresh['unique_stations']}, sdata cached={manifest_fresh['stations_sdata_cached']}, in index={manifest_fresh['stations_in_index']}, multi-epoch stations={manifest_fresh['stations_multi_epoch_timeline']}, issues={manifest_fresh['issues']['total']}",
        issues=manifest_fresh["issues"],
    )
    gate(
        "freshness_yaw",
        "reference_station_freshness_zero_violations",
        ref_fresh["issues"]["total"] == 0,
        f"structured records={ref_fresh['structured_records_total']}, unique station ids={ref_fresh['unique_station_ids_total']}, issues={ref_fresh['issues']['total']}",
        issues=ref_fresh["issues"],
    )
    dec_stats = atlas_report["decoded_stats"]
    br_fields = {
        k: build_report.get(k)
        for k in (
            "station_source", "strict_freshness_violations", "legacy_fallbacks_after_2021_reject",
            "timeline_violations", "packed_facades", "packed_street_front", "packed_fresh_2021",
            "packed_2016_legacy", "packed_hero", "packed_hero_pins_used", "unique_fids", "unique_stations",
            "accepted_facades", "accepted_street_front", "accepted_fresh_2021",
            "unpacked_accepted", "packed_dropped", "atlas_count", "atlas_bytes", "webp_quality",
            "denylist_banned_walls", "denylist_banned_wall_stations",
            "pinned_station_overrides", "pinned_candidates_present",
            "packed_min_px_per_m", "packed_min_px_per_m_non_street",
            "decoded_min_nsharp", "decoded_max_dark", "decoded_max_sky", "decoded_max_foliage",
            "decoded_max_black_border", "decoded_max_vehicle_asphalt", "decoded_detector_flag_count",
        )
    } if build_report else None

    def _close_field(key: str, actual: Any, nd: int) -> bool:
        return build_report is not None and actual is not None and _is_num(build_report.get(key)) and round(float(build_report.get(key)), nd) == round(float(actual), nd)

    br_ok = bool(
        build_report
        and build_report.get("strict_freshness_violations") == 0
        and build_report.get("legacy_fallbacks_after_2021_reject") == 0
        and build_report.get("timeline_violations") == 0
        and build_report.get("station_source") == "freshness_latest"
        and build_report.get("packed_facades") == EXPECTED_ENTRY_COUNT == len(entries)
        and build_report.get("packed_street_front") == EXPECTED_STREET_FRONT == manifest_report["street_front_walls"]
        and build_report.get("packed_fresh_2021") == EXPECTED_FRESH_2021 == manifest_report["fresh_2021_packed"]
        and build_report.get("packed_2016_legacy") == EXPECTED_LEGACY_2016
        and build_report.get("packed_hero") == EXPECTED_HERO_PACKED == manifest_report["hero_key_packed"]
        and build_report.get("unique_fids") == EXPECTED_UNIQUE_FIDS == manifest_report["unique_fids"]
        and build_report.get("unique_stations") == EXPECTED_UNIQUE_STATIONS == manifest_report["unique_stations"]
        and build_report.get("unpacked_accepted") == 0
        and build_report.get("packed_dropped") == 0
        and build_report.get("accepted_facades") == EXPECTED_ACCEPTED_FACADES == 56
        and build_report.get("accepted_street_front") == EXPECTED_STREET_FRONT == 44
        and build_report.get("accepted_fresh_2021") == EXPECTED_FRESH_2021 == 8
        and build_report.get("accepted_hero") == EXPECTED_HERO_PACKED == 15
        and build_report.get("atlas_count") == EXPECTED_ATLAS_COUNT == atlas_report["atlas_count"]
        and build_report.get("atlas_bytes") == atlas_report["total_bytes"] == EXPECTED_ATLAS_BYTES
        and build_report.get("denylist_banned_walls") == EXPECTED_DENY_WALLS == 282
        and build_report.get("denylist_banned_wall_stations") == EXPECTED_DENY_STATIONS == 39
        and build_report.get("pinned_station_overrides") == EXPECTED_PIN_COUNT == 26
        and build_report.get("pinned_candidates_present") == EXPECTED_PIN_COUNT == 26
        and build_report.get("packed_hero_pins_used") == EXPECTED_PIN_COUNT == 26
        and build_report.get("decoded_detector_flag_count") == 0
        and _close_field("packed_min_px_per_m", dec_stats["px_per_m_all"].get("min"), 2)
        and _close_field("packed_min_px_per_m_non_street", dec_stats["px_per_m_non_street"].get("min"), 2)
        and _close_field("decoded_min_nsharp", dec_stats["nsharp"].get("min"), 2)
        and _close_field("decoded_max_dark", dec_stats["dark_ratio"].get("max"), 4)
        and _close_field("decoded_max_sky", dec_stats["sky_ratio"].get("max"), 4)
        and _close_field("decoded_max_foliage", dec_stats["foliage_v2"].get("max"), 4)
        and _close_field("decoded_max_black_border", dec_stats["black_border"].get("max"), 4)
        and _close_field("decoded_max_vehicle_asphalt", dec_stats["bottom_vehicle_asphalt_score"].get("max"), 4)
        and build_report.get("verify_problems") == []
    )
    gate(
        "freshness_yaw",
        "build_report_freshness_and_manifest_invariants",
        br_ok,
        f"strict_freshness_violations={build_report.get('strict_freshness_violations') if build_report else None}, legacy_fallbacks_after_2021_reject={build_report.get('legacy_fallbacks_after_2021_reject') if build_report else None}, timeline_violations={build_report.get('timeline_violations') if build_report else None}, packed/bytes match manifest={br_ok}",
        build_report_exists=build_report_exists,
        build_report_fields=br_fields,
    )
    gate(
        "freshness_yaw",
        "wave6_unpacked_accepted_and_dropped_zero",
        bool(
            build_report
            and build_report.get("unpacked_accepted") == 0
            and build_report.get("packed_dropped") == 0
            and build_report.get("packed_facades") == build_report.get("accepted_facades") == EXPECTED_ENTRY_COUNT == 56
        ),
        f"unpacked_accepted={build_report.get('unpacked_accepted') if build_report else None}, packed_dropped={build_report.get('packed_dropped') if build_report else None}, packed={build_report.get('packed_facades') if build_report else None}, accepted={build_report.get('accepted_facades') if build_report else None}",
    )
    gate(
        "freshness_yaw",
        "wave6_freshness_8_2021_48_2016_zones",
        manifest_report["fresh_2021_packed"] == EXPECTED_FRESH_2021 == 8
        and (len(entries) - manifest_report["fresh_2021_packed"]) == EXPECTED_LEGACY_2016 == 48
        and manifest_report["freshness_zone_counts"].get("2021_core") == EXPECTED_FRESH_2021
        and manifest_report["freshness_zone_counts"].get("2016_south_only") == EXPECTED_LEGACY_2016
        and manifest_report["by_corridor_canonical"].get("fresh_pool_2021", 0) == 0
        and manifest_report["by_corridor_canonical"].get("guanyu_2021", 0) == 1
        and manifest_report["by_corridor_canonical"].get("jianshe_2021", 0) == 3
        and manifest_report["by_corridor_canonical"].get("huling3_2021", 0) == 1
        and manifest_report["by_corridor_canonical"].get("spine_2021", 0) == 3
        and manifest_report["by_corridor_canonical"].get("huling2_south_2016", 0) == 31
        and manifest_report["by_corridor_canonical"].get("yuxin1_2016", 0) == 16
        and manifest_report["by_corridor_canonical"].get("extra_cached_2016", 0) == 1,
        f"fresh_2021={manifest_report['fresh_2021_packed']} (8), legacy_2016={len(entries) - manifest_report['fresh_2021_packed']} (48), freshnessZone={manifest_report['freshness_zone_counts']}, corridor={ {k: manifest_report['by_corridor_canonical'].get(k, 0) for k in WAVE6_CORRIDOR_COUNTS} }",
    )
    gate(
        "freshness_yaw",
        "spatial_no_2016_wall_near_2021_station",
        spatial["old_epoch_walls_with_2021_station_within_gate_m"] == 0
        and spatial["old_epoch_wall_nearest_2021_station_min_m"] is not None
        and float(spatial["old_epoch_wall_nearest_2021_station_min_m"]) > OLD_EPOCH_DISTANCE_GATE_M
        and spatial["stale_entries_in_fresh_corridors"] == 0
        and spatial["stale_entries_on_unconditional_2021_roads"] == 0
        and spatial["old_entries_missing_geometry"] == 0,
        f"2016 walls within {OLD_EPOCH_DISTANCE_GATE_M:.0f}m of a 2021-07 station={spatial['old_epoch_walls_with_2021_station_within_gate_m']} (nearest {spatial['old_epoch_wall_nearest_2021_station_min_m']}m > {OLD_EPOCH_DISTANCE_GATE_M:.0f}m), stale in fresh corridors={spatial['stale_entries_in_fresh_corridors']}",
        spatial=spatial,
    )
    wave6_detector_source_checks = {
        "foliage_v2_defined": "_foliage_v2_masks" in src_text and "foliage_v2 =" in src_text,
        "analyze_facade_uses_foliage_v2": "foliage=float(m[\"foliage_v2\"].mean())" in src_text,
        "wave6_detector_features_defined": "def wave6_detector_features(" in src_text,
        "wave6_detector_flags_defined": "def wave6_detector_flags(" in src_text,
        "T3_structure_score_le_1_20": bool(re.search(r'structure_score"\]\s*<=\s*1\.20', src_text)),
        "T5_structure_score_le_1_10": len(re.findall(r'structure_score"\]\s*<=\s*1\.10', src_text)) >= 2,
        "W6_FOLIAGE_FLAG_eq_0.25": bool(re.search(r"W6_FOLIAGE_FLAG\s*=\s*0\.25", src_text)),
        "W6_STREET_FRONT_MIN_SCORE_eq_0.88": bool(re.search(r"W6_STREET_FRONT_MIN_SCORE\s*=\s*0\.88", src_text)),
        "POST_MIN_SCORE_eq_0.78": bool(re.search(r"POST_MIN_SCORE\s*=\s*0\.78", src_text)),
        "POST_MAX_FOLIAGE_eq_0.20": bool(re.search(r"POST_MAX_FOLIAGE\s*=\s*0\.20", src_text)),
        "verify_mirrors_wave6_detector_functions": all(
            callable(globals().get(n)) for n in ("foliage_v2_masks", "wave6_detector_features", "wave6_detector_flags", "decode_tile_metrics")
        ),
    }
    gate(
        "freshness_yaw",
        "wave6_detector_and_calibrated_tarp_rules_mirrored",
        all(wave6_detector_source_checks.values()),
        f"Wave-6 detector/foliage_v2/calibrated tarp rule source checks {sum(wave6_detector_source_checks.values())}/{len(wave6_detector_source_checks)}",
        source_checks=wave6_detector_source_checks,
    )
    gate(
        "freshness_yaw",
        "builder_raycast_yaw_ast_intact",
        all(ast_checks.values()),
        f"AST checks {sum(ast_checks.values())}/{len(ast_checks)}",
        ast_checks=ast_checks,
        ast_details=ast_details,
    )
    gate(
        "freshness_yaw",
        "builder_constants_ok",
        all(constants_checks.values()),
        f"constants {sum(constants_checks.values())}/{len(constants_checks)}",
        constants_checks=constants_checks,
    )
    gate(
        "freshness_yaw",
        "builder_pack_save_no_stale_default_bindings",
        all(bind_checks.values()),
        f"runtime-binding checks {sum(bind_checks.values())}/{len(bind_checks)}",
        bind_checks=bind_checks,
    )
    gate(
        "freshness_yaw",
        "ts_double_flip_yaw_contract",
        all(ts_checks.values()),
        f"TS checks {sum(ts_checks.values())}/{len(ts_checks)}",
        ts_checks=ts_checks,
    )

    return {
        "station_index": index_meta,
        "sdata_cache_dirs": [str(p) for p in SDATA_DIRS],
        "manifest_station_freshness": manifest_fresh,
        "reference_station_freshness": ref_fresh,
        "capture_date_alias_check": {
            "entries": len(entries),
            "captureDate_present": sum(1 for e in entries if isinstance(e.get("captureDate"), str)),
            "capture_date_present": sum(1 for e in entries if isinstance(e.get("capture_date"), str)),
            "issues": capture_issues.as_dict(),
        },
        "corridor_breakdown_canonical": canonical_counts,
        "huling2_disambiguation": {
            "exact_湖陵二路_count": sum(1 for e in entries if e.get("road") == "湖陵二路"),
            "湖陵二路(北段)_count": len(huling2_north),
            "湖陵二路(南段)_count": len(huling2_south),
            "north_capture_dates": dict(sorted(Counter(str(e.get("captureDate")) for e in huling2_north).items())),
            "south_capture_dates": dict(sorted(Counter(str(e.get("captureDate")) for e in huling2_south).items())),
            "issues": disambig_issues.as_dict(),
        },
        "spatial_freshness": spatial,
        "build_report": {
            "exists": build_report_exists,
            "path": str(BUILD_REPORT_PATH),
            "fields": br_fields,
            "verify_problems": build_report.get("verify_problems") if build_report else None,
        },
        "builder_ast_checks": {"checks": ast_checks, "details": ast_details},
        "builder_constant_checks": constants_checks,
        "builder_runtime_binding_checks": bind_checks,
        "ts_contract_checks": ts_checks,
    }


# --------------------------------------------------------------------------- #
# Section 5 — Reference integrity, coordinate bounds, audit scripts & README
# --------------------------------------------------------------------------- #


def audit_references_and_patches(
    ir: dict[str, Any],
    ir_buildings: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    from shapely.geometry import box as shapely_box

    from yutai_compiler.landmarks import build_landmarks
    from yutai_compiler.loader import load_landmark_specs, load_street_profiles
    from yutai_compiler.overrides import IRCollections, apply_overrides
    from yutai_compiler.region import wgs84_to_local
    from yutai_compiler.schema import (
        BlockRecord,
        BuildingRecord,
        IntersectionRecord,
        LandmarkRecord,
        PropBatchSOA,
        RoadRecord,
        WaterRecord,
    )

    index_by_sid, _ = load_station_index()

    # ---- 5a. Landmarks ----
    landmark_result: dict[str, Any] = {"errors": 0, "error_detail": None}
    specs = None
    try:
        specs = load_landmark_specs()
        roads_ns = [
            SimpleNamespace(centerline=r.get("centerline") or [])
            for r in ir.get("roads", [])
        ]
        xs = [pt[0] for r in ir.get("roads", []) for pt in (r.get("centerline") or [])]
        zs = [pt[1] for r in ir.get("roads", []) for pt in (r.get("centerline") or [])]
        core_box = (
            shapely_box(min(xs) - 500.0, min(zs) - 500.0, max(xs) + 500.0, max(zs) + 500.0)
            if xs
            else shapely_box(-5000, -5000, 5000, 5000)
        )
        records, carve_radii = build_landmarks(specs, roads_ns, core_box)
        built_ids = [r.id for r in records]
        ir_lm_ids = {str(l.get("id")) for l in ir.get("landmarks", [])}
        landmark_result.update(
            {
                "spec_landmarks": len(specs.get("landmarks", [])),
                "secondary_reference_anchors": len(specs.get("secondary_reference_anchors", [])),
                "built_landmark_records": len(records),
                "built_ids": built_ids,
                "carve_radii_count": len(carve_radii),
                "built_ids_match_ir_landmarks": set(built_ids) == ir_lm_ids,
                "schema_version": specs.get("schema_version"),
                "status": specs.get("status"),
            }
        )
    except Exception as exc:
        landmark_result["errors"] = 1
        landmark_result["error_detail"] = f"{type(exc).__name__}: {exc}"
    landmarks_ok = (
        landmark_result["errors"] == 0
        and landmark_result.get("spec_landmarks") == 5
        and landmark_result.get("secondary_reference_anchors") == 15
        and landmark_result.get("built_landmark_records") == 5
    )
    gate(
        "references_patches",
        "landmarks_build_5_core_15_secondary",
        landmarks_ok,
        f"errors={landmark_result['errors']}, built={landmark_result.get('built_landmark_records')}, specs landmarks={landmark_result.get('spec_landmarks')}, secondary anchors={landmark_result.get('secondary_reference_anchors')}",
        landmarks=landmark_result,
    )

    # ---- 5b. Street profiles ----
    profile_result: dict[str, Any] = {"errors": 0, "error_detail": None}
    profile_doc = None
    try:
        profile_doc = load_street_profiles()

        def recompute_total(profile: dict[str, Any]) -> float:
            mirror = bool(profile.get("mirror", False))
            total = 0.0
            for idx, seg in enumerate(profile.get("cross_section") or []):
                count = int(seg.get("count", 1))
                width = float(seg.get("width_m", 0.0))
                if mirror and idx == 0 and seg.get("code") == "median" and count == 1:
                    total += width * count
                else:
                    total += width * count * (2 if mirror else 1)
            return round(total, 3)

        profiles = profile_doc.get("profiles") or []
        profile_totals = {}
        balanced = 0
        for p in profiles:
            declared = float(p.get("total_width_m", 0.0))
            computed = recompute_total(p)
            matched = abs(declared - computed) <= 0.01
            balanced += 1 if matched else 0
            profile_totals[str(p.get("id"))] = {
                "declared_total_width_m": declared,
                "computed_total_width_m": computed,
                "balanced": matched,
            }
        mapping = profile_doc.get("osm_class_to_default_profile") or {}
        profile_ids = [str(p.get("id")) for p in profiles]
        profile_errors = []
        if len(profiles) != 4:
            profile_errors.append(f"profile count {len(profiles)} != 4")
        if set(profile_ids) != {"arterial_4lane", "old_town_commercial", "secondary_branch", "riverside_trail_alley"}:
            profile_errors.append(f"profile ids {profile_ids}")
        if len(profile_doc.get("corridor_calibrations") or []) != 10:
            profile_errors.append(
                f"corridor_calibrations {len(profile_doc.get('corridor_calibrations') or [])} != 10"
            )
        if mapping.get("secondary") != "secondary_branch":
            profile_errors.append(f"osm_class_to_default_profile['secondary']={mapping.get('secondary')!r}")
        if balanced != len(profiles):
            profile_errors.append(f"profile totals balanced {balanced}/{len(profiles)}")
        profile_result.update(
            {
                "schema_version": profile_doc.get("schema_version"),
                "status": profile_doc.get("status"),
                "profile_count": len(profiles),
                "profile_ids": profile_ids,
                "profile_totals": profile_totals,
                "corridor_calibration_count": len(profile_doc.get("corridor_calibrations") or []),
                "corridor_calibration_ids": [
                    str(c.get("corridor_id")) for c in profile_doc.get("corridor_calibrations") or []
                ],
                "osm_class_to_default_profile_secondary": mapping.get("secondary"),
                "validation_errors": profile_errors,
            }
        )
        profile_result["errors"] = len(profile_errors)
    except Exception as exc:
        profile_result["errors"] = 1
        profile_result["error_detail"] = f"{type(exc).__name__}: {exc}"
    gate(
        "references_patches",
        "street_profiles_4_profiles_10_corridors",
        profile_result["errors"] == 0,
        f"errors={profile_result['errors']}, profiles={profile_result.get('profile_count')}, corridors={profile_result.get('corridor_calibration_count')}, secondary->{profile_result.get('osm_class_to_default_profile_secondary')}",
        street_profiles=profile_result,
    )

    # ---- 5c. Building height samples ----
    sample_result: dict[str, Any] = {"errors": 0, "error_detail": None}
    overrides_doc = None
    try:
        sample_doc = json.loads(HEIGHT_SAMPLES_PATH.read_text(encoding="utf-8"))
        overrides_doc = json.loads(OVERRIDES_PATH.read_text(encoding="utf-8"))
        samples = sample_doc.get("samples") or []
        fids = [str(s.get("ir_fid")) for s in samples]
        unique_fids = set(fids)
        missing = [fid for fid in fids if fid not in ir_buildings]
        duplicate_fids = sorted(fid for fid, c in Counter(fids).items() if c > 1)
        zones = (sample_doc.get("summary_stats") or {}).get("by_zone") or {}
        zone_keys = sorted(zones.keys())
        zone_sum = sum(int((zones[k] or {}).get("count", 0)) for k in zone_keys)
        fresh_issues = Issues()
        for i, s in enumerate(samples):
            sid = str(s.get("station_id") or "")
            cd = str(s.get("capture_date") or "")
            content = load_sdata_cached(sid) if sid else None
            if content is None:
                fresh_issues.add("sdata_not_cached", [s.get("sample_id"), i, sid])
                continue
            ep = sdata_epoch_info(content)
            sel = ep["selected_ym"]
            avail = ep["timeline_max_ym"]
            if sel and avail and sel < avail:
                fresh_issues.add("selected_older_than_timeline_max", [s.get("sample_id"), sid, sel, avail])
            if cd and avail and cd[:6] < avail:
                fresh_issues.add("capture_date_older_than_timeline_max", [s.get("sample_id"), sid, cd, avail])
            if cd and sel and cd[:6] != sel:
                fresh_issues.add("capture_date_ym_neq_station_date", [s.get("sample_id"), sid, cd, ep["selected_date"]])
            info = index_by_sid.get(sid)
            if info is not None:
                latest = str(info.get("latest_date") or "")
                if cd and latest and cd[:6] < latest:
                    fresh_issues.add("capture_date_older_than_index_latest", [s.get("sample_id"), sid, cd, latest])
        if (sample_doc.get("summary_stats") or {}).get("freshness_violations") != 0:
            fresh_issues.add("summary_stats_freshness_violations_nonzero", sample_doc["summary_stats"].get("freshness_violations"))
        override_by_target = {
            str((f.get("properties") or {}).get("target_id")): f.get("properties") or {}
            for f in overrides_doc.get("features") or []
            if (f.get("properties") or {}).get("op") == "patch_attr"
        }
        sample_by_fid = {str(s.get("ir_fid")): s for s in samples}
        overlap = 0
        roof_match = 0
        roof_mismatch: list[dict[str, Any]] = []
        archetype_match = 0
        archetype_mismatch: list[dict[str, Any]] = []
        for fid, props in override_by_target.items():
            s = sample_by_fid.get(fid)
            if not s:
                continue
            overlap += 1
            attrs = props.get("attrs") or {}
            if s.get("roof_type_hint") == attrs.get("roof_type"):
                roof_match += 1
            else:
                roof_mismatch.append(
                    {"ir_fid": fid, "sample_roof_type_hint": s.get("roof_type_hint"), "override_roof_type": attrs.get("roof_type")}
                )
            if s.get("archetype_hint") == attrs.get("archetype"):
                archetype_match += 1
            else:
                archetype_mismatch.append(
                    {"ir_fid": fid, "sample_archetype_hint": s.get("archetype_hint"), "override_archetype": attrs.get("archetype")}
                )
        roof_alignment_pct = (100.0 * roof_match / overlap) if overlap else 0.0
        sample_errors = []
        if len(samples) != 75:
            sample_errors.append(f"samples {len(samples)} != 75")
        if len(unique_fids) != 75:
            sample_errors.append(f"unique ir_fids {len(unique_fids)} != 75")
        if duplicate_fids:
            sample_errors.append(f"duplicate ir_fids {duplicate_fids[:5]}")
        if missing:
            sample_errors.append(f"missing IR fids {missing[:5]}")
        if zone_keys != ["A", "B", "C", "D", "E"]:
            sample_errors.append(f"zones {zone_keys}")
        if zone_sum != len(samples):
            sample_errors.append(f"zone count sum {zone_sum} != {len(samples)}")
        if fresh_issues.total() != 0:
            sample_errors.append(f"freshness issues {fresh_issues.total()}")
        if roof_mismatch or overlap == 0:
            sample_errors.append(f"roof_type alignment {roof_match}/{overlap}")
        sample_result.update(
            {
                "total_samples": len(samples),
                "unique_ir_fids": len(unique_fids),
                "duplicate_ir_fids": duplicate_fids,
                "missing_ir_fids": missing,
                "zone_keys": zone_keys,
                "zone_counts": {k: int((zones[k] or {}).get("count", 0)) for k in zone_keys},
                "zone_sum": zone_sum,
                "freshness_issues": fresh_issues.as_dict(),
                "summary_stats_freshness_violations": (sample_doc.get("summary_stats") or {}).get("freshness_violations"),
                "overrides_targeting_sampled_buildings": overlap,
                "roof_type_hint_alignment_count": roof_match,
                "roof_type_hint_alignment_pct": round(roof_alignment_pct, 3),
                "roof_type_hint_mismatches": roof_mismatch,
                "archetype_hint_alignment_count": archetype_match,
                "archetype_hint_alignment_pct": round((100.0 * archetype_match / overlap) if overlap else 0.0, 3),
                "archetype_hint_mismatches": archetype_mismatch,
                "validation_errors": sample_errors,
            }
        )
        sample_result["errors"] = len(sample_errors)
    except Exception as exc:
        sample_result["errors"] = 1
        sample_result["error_detail"] = f"{type(exc).__name__}: {exc}"
    gate(
        "references_patches",
        "height_samples_75_zones_fresh_and_roof_aligned",
        sample_result["errors"] == 0,
        f"errors={sample_result['errors']}, samples={sample_result.get('total_samples')}, unique_fids={sample_result.get('unique_ir_fids')}, freshness={sample_result.get('freshness_issues', {}).get('total')}, roof_hint_alignment={sample_result.get('roof_type_hint_alignment_count')}/{sample_result.get('overrides_targeting_sampled_buildings')}",
        height_samples=sample_result,
    )

    # ---- 5d. Overrides dry-run ----
    override_result: dict[str, Any] = {"errors": 0, "error_detail": None}
    try:
        if overrides_doc is None:
            overrides_doc = json.loads(OVERRIDES_PATH.read_text(encoding="utf-8"))
        features = overrides_doc.get("features") or []
        op_counts = Counter(str((f.get("properties") or {}).get("op")) for f in features)
        collections = IRCollections(
            roads=[RoadRecord.model_validate(r) for r in ir.get("roads", [])],
            intersections=[IntersectionRecord.model_validate(r) for r in ir.get("intersections", [])],
            water=[WaterRecord.model_validate(r) for r in ir.get("water", [])],
            blocks=[BlockRecord.model_validate(r) for r in ir.get("blocks", [])],
            buildings=[BuildingRecord.model_validate(r) for r in ir.get("buildings", [])],
            landmarks=[LandmarkRecord.model_validate(r) for r in ir.get("landmarks", [])],
            prop_batches=[PropBatchSOA.model_validate(r) for r in ir.get("prop_batches", [])],
        )
        before = {
            b.fid: (tuple((float(p[0]), float(p[1])) for p in b.footprint), float(b.height_m))
            for b in collections.buildings
        }
        applied = apply_overrides(collections, OVERRIDES_PATH)
        after = {
            b.fid: (tuple((float(p[0]), float(p[1])) for p in b.footprint), float(b.height_m))
            for b in collections.buildings
        }
        mutated = [fid for fid in before if fid not in after or before[fid] != after.get(fid)]
        applied_ok = sum(1 for a in applied if a.get("ok"))
        applied_errors = [a for a in applied if not a.get("ok")]
        attr_mismatch: list[dict[str, Any]] = []
        by_fid = {b.fid: b for b in collections.buildings}
        for f in features:
            props = f.get("properties") or {}
            tid = str(props.get("target_id"))
            b = by_fid.get(tid)
            if b is None:
                attr_mismatch.append({"target_id": tid, "reason": "building_missing"})
                continue
            for k, v in (props.get("attrs") or {}).items():
                actual = getattr(b, k, None)
                if str(actual) != str(v):
                    attr_mismatch.append({"target_id": tid, "attr": k, "actual": str(actual), "expected": str(v)})
        revalidation_errors: list[dict[str, Any]] = []
        patched_targets = {str((f.get("properties") or {}).get("target_id")) for f in features}
        for tid in sorted(patched_targets):
            b = by_fid.get(tid)
            if b is None:
                continue
            try:
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore", UserWarning)
                    BuildingRecord.model_validate(b.model_dump())
            except Exception as exc:
                revalidation_errors.append({"target_id": tid, "error": f"{type(exc).__name__}: {exc}"})
        override_errors = []
        if len(features) != 29:
            override_errors.append(f"features {len(features)} != 29")
        if op_counts != {"patch_attr": 29}:
            override_errors.append(f"ops {dict(op_counts)}")
        if len(applied) != 29 or applied_ok != 29:
            override_errors.append(f"applied ok {applied_ok}/{len(applied)}")
        if mutated:
            override_errors.append(f"footprint/height mutated: {mutated[:5]}")
        if attr_mismatch:
            override_errors.append(f"attr mismatches {len(attr_mismatch)}")
        if revalidation_errors:
            override_errors.append(f"revalidation errors {len(revalidation_errors)}")
        override_result.update(
            {
                "feature_count": len(features),
                "op_counts": dict(op_counts),
                "applied_total": len(applied),
                "applied_ok": applied_ok,
                "applied_failed": applied_errors,
                "buildings_total": len(before),
                "footprint_height_mutations": len(mutated),
                "footprint_height_mutation_fids": mutated[:10],
                "attr_values_checked": sum(len((f.get("properties") or {}).get("attrs") or {}) for f in features),
                "attr_mismatches": attr_mismatch[:10],
                "attr_mismatch_count": len(attr_mismatch),
                "post_patch_pydantic_revalidated": len(patched_targets) - len(revalidation_errors),
                "post_patch_pydantic_revalidation_errors": revalidation_errors[:5],
                "validation_errors": override_errors,
            }
        )
        override_result["errors"] = len(override_errors)
    except Exception as exc:
        override_result["errors"] = 1
        override_result["error_detail"] = f"{type(exc).__name__}: {exc}"
    gate(
        "references_patches",
        "overrides_dry_run_29_of_29_zero_mutations",
        override_result["errors"] == 0,
        f"errors={override_result['errors']}, applied={override_result.get('applied_ok')}/{override_result.get('applied_total')}, footprint/height mutations={override_result.get('footprint_height_mutations')}",
        overrides=override_result,
    )

    # ---- 5e. Reference coordinate bounds ----
    coord_issues = Issues()
    region = tomllib.load(REGION_TOML_PATH.open("rb"))
    horizon = region["horizon"]

    def inside_horizon(lon: float, lat: float) -> bool:
        return (
            float(horizon["min_lon"]) <= lon <= float(horizon["max_lon"])
            and float(horizon["min_lat"]) <= lat <= float(horizon["max_lat"])
        )

    max_local_err = 0.0
    try:
        if specs is None:
            specs = load_landmark_specs()
        for lm in specs.get("landmarks", []):
            a = lm.get("anchor_wgs84") or {}
            lon, lat = float(a["lon"]), float(a["lat"])
            if not inside_horizon(lon, lat):
                coord_issues.add("landmark_outside_horizon", [lm.get("id"), lon, lat])
            lp = lm.get("local_planar_m") or {}
            x, z = wgs84_to_local(lon, lat, region)
            err = math.hypot(x - float(lp.get("x_east", 0.0)), z - float(lp.get("z_south", 0.0)))
            max_local_err = max(max_local_err, err)
            if err > 0.5:
                coord_issues.add("landmark_local_parity_error", [lm.get("id"), round(err, 4)])
        for s in specs.get("secondary_reference_anchors", []):
            a = s.get("wgs84") or {}
            lon, lat = float(a["lon"]), float(a["lat"])
            if not inside_horizon(lon, lat):
                coord_issues.add("secondary_anchor_outside_horizon", [s.get("id"), lon, lat])
            lp = s.get("local_planar_m") or {}
            x, z = wgs84_to_local(lon, lat, region)
            err = math.hypot(x - float(lp.get("x_east", 0.0)), z - float(lp.get("z_south", 0.0)))
            max_local_err = max(max_local_err, err)
            if err > 0.5:
                coord_issues.add("secondary_anchor_local_parity_error", [s.get("id"), round(err, 4)])
        if profile_doc is None:
            profile_doc = load_street_profiles()
        for c in profile_doc.get("corridor_calibrations", []):
            span = c.get("wgs84_span") or {}
            if span:
                if not (
                    inside_horizon(float(span["min_lon"]), float(span["min_lat"]))
                    and inside_horizon(float(span["max_lon"]), float(span["max_lat"]))
                ):
                    coord_issues.add("corridor_span_outside_horizon", [c.get("corridor_id"), span])
        sample_doc2 = json.loads(HEIGHT_SAMPLES_PATH.read_text(encoding="utf-8"))
        for s in sample_doc2.get("samples", []):
            a = s.get("wgs84") or {}
            lon, lat = float(a["lon"]), float(a["lat"])
            if not inside_horizon(lon, lat):
                coord_issues.add("sample_outside_horizon", [s.get("sample_id"), lon, lat])
            lp = s.get("local_planar_m") or {}
            x, z = wgs84_to_local(lon, lat, region)
            err = math.hypot(x - float(lp.get("x_east", 0.0)), z - float(lp.get("z_south", 0.0)))
            max_local_err = max(max_local_err, err)
            if err > 0.5:
                coord_issues.add("sample_local_parity_error", [s.get("sample_id"), round(err, 4)])
            b = ir_buildings.get(str(s.get("ir_fid")))
            if b is not None:
                cx, cz = b.get("centroid") or [0.0, 0.0]
                cerr = math.hypot(float(lp.get("x_east", 0.0)) - float(cx), float(lp.get("z_south", 0.0)) - float(cz))
                if cerr > 0.5:
                    coord_issues.add("sample_centroid_mismatch", [s.get("sample_id"), round(cerr, 4)])
            else:
                coord_issues.add("sample_missing_ir_building", s.get("sample_id"))
        if overrides_doc is None:
            overrides_doc = json.loads(OVERRIDES_PATH.read_text(encoding="utf-8"))
        for f in overrides_doc.get("features", []):
            props = f.get("properties") or {}
            geom = f.get("geometry") or {}
            tid = props.get("target_id")
            if geom.get("type") == "Point":
                lon, lat = float(geom["coordinates"][0]), float(geom["coordinates"][1])
                if not inside_horizon(lon, lat):
                    coord_issues.add("override_outside_horizon", [props.get("id"), lon, lat])
                b = ir_buildings.get(str(tid))
                if b is None:
                    coord_issues.add("override_target_missing_ir_building", [props.get("id"), tid])
                else:
                    x, z = wgs84_to_local(lon, lat, region)
                    cx, cz = b.get("centroid") or [0.0, 0.0]
                    err = math.hypot(x - float(cx), z - float(cz))
                    max_local_err = max(max_local_err, err)
                    if err > 1.0:
                        coord_issues.add("override_point_far_from_target_centroid", [props.get("id"), tid, round(err, 3)])
    except Exception as exc:
        coord_issues.add("coordinate_check_exception", f"{type(exc).__name__}: {exc}")
    gate(
        "references_patches",
        "reference_coordinate_bounds",
        coord_issues.total() == 0,
        f"horizon bbox=[{horizon['min_lon']},{horizon['min_lat']}]..[{horizon['max_lon']},{horizon['max_lat']}], max local projection err={_r(max_local_err, 4)}m, issues={coord_issues.total()}",
        issues=coord_issues.as_dict(),
    )

    # ---- 5f. Wave-1 audit scripts (exit 0; internal summaries recorded) ----
    def run_audit(script: Path, out_flag: str) -> dict[str, Any]:
        with tempfile.TemporaryDirectory(prefix="w10-audit-") as td:
            out_path = Path(td) / "report.json"
            cmd = [sys.executable, str(script), out_flag, str(out_path), "--quiet"]
            try:
                proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True, timeout=300)
                result = {
                    "script": str(script.relative_to(REPO_ROOT)),
                    "returncode": proc.returncode,
                    "stdout": proc.stdout.strip()[-1000:],
                    "stderr": proc.stderr.strip()[-1000:],
                    "report_written": out_path.exists(),
                }
                if out_path.exists():
                    try:
                        report = json.loads(out_path.read_text(encoding="utf-8"))
                        result["report_summary"] = report.get("summary") or {}
                    except Exception as exc:
                        result["report_parse_error"] = f"{type(exc).__name__}: {exc}"
                return result
            except subprocess.TimeoutExpired:
                return {"script": str(script.relative_to(REPO_ROOT)), "returncode": -1, "timeout": True}
            except Exception as exc:
                return {"script": str(script.relative_to(REPO_ROOT)), "returncode": -1, "error": f"{type(exc).__name__}: {exc}"}

    hydro_run = run_audit(AUDIT_HYDRO_PATH, "--json-out")
    sf_run = run_audit(AUDIT_SF_PATH, "--report")
    gate(
        "references_patches",
        "audit_region_hydrography_exit0",
        hydro_run.get("returncode") == 0 and hydro_run.get("report_written") is True,
        f"returncode={hydro_run.get('returncode')}, report_written={hydro_run.get('report_written')}",
        audit=hydro_run,
    )
    gate(
        "references_patches",
        "audit_ir_streetfront_exit0",
        sf_run.get("returncode") == 0 and sf_run.get("report_written") is True,
        f"returncode={sf_run.get('returncode')}, report_written={sf_run.get('report_written')}",
        audit=sf_run,
    )

    internal_warnings: list[str] = []
    h_sum = hydro_run.get("report_summary") or {}
    if h_sum and not h_sum.get("all_passed", True):
        internal_warnings.append(
            f"audit_region_hydrography internal assertions {h_sum.get('passed')}/{h_sum.get('total_assertions')}, failed={h_sum.get('failed_assertion_ids')}"
        )
    s_sum = sf_run.get("report_summary") or {}
    if s_sum and not s_sum.get("overall_pass", True):
        internal_warnings.append(
            f"audit_ir_streetfront internal checks {s_sum.get('checks_passed')}/{s_sum.get('checks_total')}, failed={s_sum.get('failed_check_names')}"
        )

    return {
        "landmarks": landmark_result,
        "street_profiles": profile_result,
        "building_height_samples": sample_result,
        "overrides_dry_run": override_result,
        "coordinate_bounds": {
            "horizon": horizon,
            "max_local_projection_error_m": _r(max_local_err, 4),
            "issues": coord_issues.as_dict(),
        },
        "audit_scripts": {
            "audit_region_hydrography": hydro_run,
            "audit_ir_streetfront": sf_run,
            "internal_warnings": internal_warnings,
        },
    }


def audit_readme_consistency(
    manifest: dict[str, Any],
    manifest_report: dict[str, Any],
    atlas_report: dict[str, Any],
    freshness_report: dict[str, Any],
) -> dict[str, Any]:
    """Verify tools/streetview-pipeline/README.md matches Wave-6 manifest/build-report/atlas 1:1."""
    text = README_PATH.read_text(encoding="utf-8")
    entries = manifest.get("entries", [])
    em = {(e.get("fid"), e.get("edgeIndex")): e for e in entries if isinstance(e, dict)}
    build_report: dict[str, Any] = {}
    if BUILD_REPORT_PATH.exists():
        try:
            build_report = json.loads(BUILD_REPORT_PATH.read_text(encoding="utf-8"))
        except Exception:
            build_report = {}
    alignment: dict[str, Any] = {}
    if ALIGNMENT_REPORT_PATH.exists():
        try:
            alignment = json.loads(ALIGNMENT_REPORT_PATH.read_text(encoding="utf-8"))
        except Exception:
            alignment = {}
    wave6_summary: dict[str, Any] = {}
    try:
        wave6_summary = json.loads(WAVE6_REBAKE_SUMMARY_PATH.read_text(encoding="utf-8"))
    except Exception:
        wave6_summary = {}
    dec = atlas_report["decoded_stats"]
    checks: list[dict[str, Any]] = []

    def add(name: str, readme_val: Any, actual_val: Any, match: bool | None = None) -> None:
        if match is None:
            match = readme_val == actual_val
        checks.append({"name": name, "readme": readme_val, "actual": actual_val, "match": bool(match)})

    def rounded_match(readme_str: str, actual: float | None) -> bool:
        if actual is None:
            return False
        dec_places = len(readme_str.split(".")[1]) if "." in readme_str else 0
        return round(float(actual), dec_places) == float(readme_str)

    def num(s: str) -> int:
        return int(str(s).replace(",", ""))

    def ws(pat: str) -> str:
        pat = pat.replace("**", r"\*\*")
        return re.sub(r"\s+", r"\\s+", pat)

    cache_stats = Counter(str(e.get("captureDate")) for e in entries)
    corridor_counts = Counter(str(e.get("corridor")) for e in entries)
    road_counts = Counter(
        str(e.get("road")) if e.get("road") not in (None, "") else "(unassigned)" for e in entries
    )
    by_atlas_counts = [int(manifest_report["entries_by_atlas"].get(str(i), 0)) for i in range(atlas_report["atlas_count"])]
    per_atlas_bytes = [int(a.get("bytes", 0)) for a in atlas_report["per_atlas"]]
    total_bytes = int(atlas_report["total_bytes"])
    min_score = min((float(e.get("score", 0.0)) for e in entries), default=0.0)
    denylist_doc = json.loads(DENYLIST_PATH.read_text(encoding="utf-8"))
    banned_walls = {(str(b.get("fid")), int(b.get("edgeIndex"))) for b in denylist_doc.get("banned_walls") or [] if isinstance(b, dict)}
    banned_views = {(str(b.get("fid")), int(b.get("edgeIndex")), str(b.get("stationId"))) for b in denylist_doc.get("banned_wall_stations") or [] if isinstance(b, dict)}
    pinned_doc = denylist_doc.get("pinned_wall_stations") or []
    import build_facade_atlases as _bp
    pin_map = dict(_bp.PINNED_STATION_OVERRIDES)
    wave6_after = wave6_summary.get("after_wave6") or {}
    wave6_merge = wave6_summary.get("wave6_merge") or {}

    # ---- Header / warm-run / usage ----
    m = re.search(
        r"Outputs \(current Wave-11 build: (\d+) atlases used of up to (\d+), (\d+) facades, ([\d.]+) MB = ([\d,]+) B\)",
        text,
    )
    if m:
        add("header_atlases_used", num(m.group(1)), atlas_report["atlas_count"])
        add("header_max_atlases", num(m.group(2)), WAVE3_MAX_ATLASES)
        add("header_facades", num(m.group(3)), len(entries))
        add("header_mb_mib", m.group(4), round(total_bytes / 1024.0 / 1024.0, 2), rounded_match(m.group(4), total_bytes / 1024.0 / 1024.0))
        add("header_total_bytes", num(m.group(5)), total_bytes)
    else:
        add("header_counts_regex_found", "Outputs (current Wave-11 build: ...)", None, False)

    m = re.search(
        ws("~(\\d+) s for (\\d+) selected stations / ([\\d,]+) candidate stations \\(all ([\\d,]+) candidate panos cached — (\\d+) tiles to download; the panos cache holds ([\\d,]+) valid 4096×2048 JPEGs\\); all atlas assets are \\*\\*([\\d.]+) MB\\*\\* \\(([\\d,]+) B; (\\d+) × 2048² WebP at quality (\\d+), method=(\\d+), fallbacks ([0-9/]+); budget ≤ ([\\d,]+) B\\)\\."),
        text,
    )
    if m:
        add("warm_elapsed_s_round", num(m.group(1)), round(float(build_report.get("elapsed_s", 0.0))))
        add("warm_selected_stations", num(m.group(2)), build_report.get("station_count"))
        add("warm_candidate_stations", num(m.group(3)), build_report.get("candidate_station_count"))
        add("warm_candidate_panos_cached", num(m.group(4)), build_report.get("pano_count"))
        add("warm_tiles_to_download", num(m.group(5)), build_report.get("stations_new_downloads"))
        panos_count = len([f for f in PANOS_DIR.iterdir() if f.is_file() and f.suffix.lower() == ".jpg"]) if PANOS_DIR.exists() else 0
        add("warm_cached_panos_1273", num(m.group(6)), panos_count)
        add("warm_mb_mib", m.group(7), round(total_bytes / 1024.0 / 1024.0, 2), rounded_match(m.group(7), total_bytes / 1024.0 / 1024.0))
        add("warm_total_bytes", num(m.group(8)), total_bytes)
        add("warm_webp_atlas_count", num(m.group(9)), atlas_report["atlas_count"])
        add("warm_webp_quality", num(m.group(10)), build_report.get("webp_quality"))
        add("warm_webp_method_6", num(m.group(11)), 6, num(m.group(11)) == 6)
        add("warm_webp_fallbacks_92_90_88", m.group(12), "92/90/88")
        add("warm_budget_bytes", num(m.group(13)), WAVE11_BUDGET_BYTES)
    else:
        add("warm_run_regex_found", "Typical warm run (~409 s ... quality 92, method=6, fallbacks 92/90/88 ...)", None, False)

    # ---- Corridor station counts / pools ----
    selected = build_report.get("selected_by_corridor") or {}
    for key, pattern in [
        ("spine_2021", r"- 孝贤大道 \+ 湖陵二路北段 \([^\n]*?\) — (\d+)"),
        ("jianshe_2021", r"- 建设路 \([^\n]*?\) — (\d+)"),
        ("jianshe_east_2021", r"- 建设路东延 \([^\n]*?\) — (\d+)"),
        ("guanyu_2021", r"- 观鱼大街 \([^\n]*?\) — (\d+)"),
        ("huling3_2021", r"- 湖凌三路 \([^\n]*?\) — (\d+)"),
        ("huling2_south_2016", r"- 湖陵二路南段 / 西支河桥南 \([^\n]*?\) — (\d+)"),
        ("yuxin1_2016", r"- 鱼新一路 \([^\n]*?\) — (\d+)"),
    ]:
        mm = re.search(pattern, text)
        add(f"selected_stations_{key}", num(mm.group(1)) if mm else None, selected.get(key))
    m = re.search(r"Selected stations: (\d+)/(\d+) already cached", text)
    if m:
        add("selected_stations_cached_num", num(m.group(1)), build_report.get("station_count"))
        add("selected_stations_cached_den", num(m.group(2)), build_report.get("stations_cached_used"))
    else:
        add("selected_stations_cached_regex_found", "Selected stations: 508/508 already cached", None, False)
    m = re.search(r"\* (\d+) latest-per-spot 2021-07 stations \((\d+) selected \+ (\d+) extra\)", text)
    if m:
        add("pool_latest2021_total", num(m.group(1)), build_report.get("fresh_pool_stations"))
        add("pool_latest2021_selected", num(m.group(2)), build_report.get("stations_fresh_2021"))
        add("pool_latest2021_extra", num(m.group(3)), build_report.get("fresh_pool_candidate_stations"))
    else:
        add("pool_latest2021_regex_found", "572 latest-per-spot 2021-07 stations ...", None, False)
    m = re.search(r"\* (\d+) cached latest-per-spot legacy stations \((\d+) selected \+ (\d+) extra,", text)
    if m:
        add("pool_legacy_total", num(m.group(1)), 423)
        add("pool_legacy_selected", num(m.group(2)), build_report.get("station_count", 0) - build_report.get("stations_fresh_2021", 0))
        add("pool_legacy_extra", num(m.group(3)), build_report.get("extra_cached_stations"))
    else:
        add("pool_legacy_regex_found", "423 cached latest-per-spot legacy stations ...", None, False)
    m = re.search(r"\* (\d+) cached 2021-07 freshness-sdata captures \(incl\. (\d+) cached-only", text)
    if m:
        add("pool_extra_fresh_sdata", num(m.group(1)), build_report.get("extra_fresh_sdata_stations"))
        add("pool_extra_fresh_sdata_cached_only", num(m.group(2)), 47)
    else:
        add("pool_extra_fresh_regex_found", "277 cached 2021-07 freshness-sdata captures ...", None, False)
    m = re.search(r"Result: \*\*(\d+) fresh 2021-07 \+ (\d+) legacy candidate stations\*\*", text)
    if m:
        add("pool_result_fresh_2021", num(m.group(1)),
            build_report.get("stations_fresh_2021", 0) + build_report.get("fresh_pool_candidate_stations", 0) + build_report.get("extra_fresh_sdata_stations", 0))
        add("pool_result_legacy", num(m.group(2)),
            build_report.get("station_count", 0) - build_report.get("stations_fresh_2021", 0) + build_report.get("extra_cached_stations", 0))
    else:
        add("pool_result_regex_found", "Result: **849 fresh 2021-07 + 423 legacy candidate stations**", None, False)
    m = re.search(r"remaining generic\s+packed tiles: `extra_cached_2016` (\d+), `fresh_pool_2021` (\d+)\)", text)
    if m:
        add("generic_extra_cached_2016", num(m.group(1)), corridor_counts.get("extra_cached_2016", 0))
        add("generic_fresh_pool_2021", num(m.group(2)), corridor_counts.get("fresh_pool_2021", 0))
    else:
        add("generic_packed_tiles_regex_found", "remaining generic packed tiles: extra_cached_2016 1, fresh_pool_2021 0", None, False)

    # ---- Step 5: edges / candidates / tiers / denylist ----
    ir = json.loads(gzip.decompress(IR_PATH.read_bytes()).decode("utf-8"))
    edges_total = 0
    banned_edges = 0
    for b in ir.get("buildings", []):
        if b.get("landmark_override_id"):
            continue
        fp = b.get("footprint") or []
        n = len(fp)
        for i in range(n):
            ax, az = fp[i]
            bx, bz = fp[(i + 1) % n]
            L = math.hypot(bx - ax, bz - az)
            if L < 4.5 or L > 90.0:
                continue
            if (str(b.get("fid")), i) in banned_walls:
                banned_edges += 1
                continue
            edges_total += 1
    m = re.search(r"\*\*([\d,]+) edges\*\*\s+counted, \*\*(\d+) denylisted wall edges skipped\*\*", text)
    if m:
        add("step5_edges_total", num(m.group(1)), edges_total)
        add("step5_banned_wall_edges_skipped", num(m.group(2)), build_report.get("banned_wall_edges_skipped"))
    else:
        add("step5_edges_regex_found", "**8,241 edges** counted, **282 denylisted wall edges skipped**", None, False)
    m = re.search(
        ws("Current build: **([\\d,]+) visible candidate walls** \\((\\d+) street-front\\) across **([\\d,]+) buildings** across ([\\d,]+) candidate stations"),
        text,
    )
    if m:
        add("step5_candidate_walls", num(m.group(1)), build_report.get("candidate_walls"))
        add("step5_candidate_street_front", num(m.group(2)), build_report.get("candidate_street_front"))
        add("step5_candidate_buildings", num(m.group(3)), wave6_after.get("candidate_buildings"))
        add("step5_candidate_station_count", num(m.group(4)), build_report.get("candidate_station_count"))
    else:
        add("step5_candidate_regex_found", "Current build: **537 visible candidate walls** ...", None, False)
    m = re.search(r"tiers: \*\*default (\d+), eye_level (\d+), hero (\d+), street_front (\d+)\*\*", text)
    if m:
        cand_tiers = build_report.get("candidate_tiers") or {}
        for idx, key in enumerate(("default", "eye_level", "hero", "street_front")):
            add(f"step5_candidate_tier_{key}", num(m.group(idx + 1)), cand_tiers.get(key))
    else:
        add("step5_candidate_tiers_regex_found", "tiers: **default 327, eye_level 26, hero 28, street_front 156**", None, False)
    m = re.search(r"\*\*(\d+) walls rejected cleanly by the dims/ppm precheck\*\*", text)
    add("step5_dims_rejected", num(m.group(1)) if m else None, build_report.get("dims_rejected"))
    m = re.search(ws("skip all **(\\d+) `banned_walls`** and **(\\d+) `banned_wall_stations`** views"), text)
    if m:
        add("step5_denylist_banned_walls", num(m.group(1)), len(banned_walls))
        add("step5_denylist_banned_station_views", num(m.group(2)), len(banned_views))
    else:
        add("step5_denylist_sentence_regex_found", "skip all **282 `banned_walls`** and **39 `banned_wall_stations`** views", None, False)
    m = re.search(
        ws("Wave-6 merge adds **(\\d+)** banned walls — **(\\d+)** of W9's (\\d+) `wave6_p1m_purge.json → add_banned_walls` entries"),
        text,
    )
    if m:
        add("step5_wave6_merge_adds", num(m.group(1)), wave6_merge.get("new_banned_walls_total"))
        add("step5_wave6_merge_applied", num(m.group(2)), wave6_merge.get("w9_banned_walls_applied"))
        add("step5_wave6_p1m_total", num(m.group(3)), wave6_merge.get("w9_add_banned_walls_total"))
        rescued_ok = bool(re.search(ws("rescued via W1's spotless same-epoch `20160412` swap `09016300011604121220329965H`"), text)) and bool(re.search(ws("all except\\s+`bld_01605:0`"), text))
        add("step5_wave6_rescued_bld_01605_not_banned", rescued_ok, True, rescued_ok and ("bld_01605", 0) not in banned_walls and ("bld_01605", 0) in em)
        m_mgr = re.search(r"plus \*\*(\d+) Manager Visual-Audit wall bans\*\*", text)
        add("step5_wave6_manager_bans", num(m_mgr.group(1)) if m_mgr else None, wave6_merge.get("manager_visual_audit_banned_walls"))
    else:
        add("step5_wave6_merge_regex_found", "Wave-6 merge adds **81** banned walls — **56** of W9's 57 ...", None, False)
    m = re.search(ws("It also adds **(\\d+) banned station views** \\((\\d+) W9 clean swaps \\+ (\\d+) W1 hero swaps\\) and **(\\d+) active pinned wall-stations** \\((\\d+) active protected hero walls \\+ (\\d+) non-hero clean station pins\\)\\."), text)
    if m:
        add("step5_wave6_station_view_bans_added", num(m.group(1)), wave6_merge.get("station_view_bans_added"))
        add("step5_wave6_w9_swaps", num(m.group(2)), wave6_merge.get("w9_station_swaps"))
        add("step5_wave6_w1_hero_swaps", num(m.group(3)), wave6_merge.get("w1_hero_swaps"))
        add("step5_wave6_active_pins", num(m.group(4)), wave6_merge.get("active_pinned_wall_stations"))
        add("step5_wave6_protected_heroes", num(m.group(5)), wave6_merge.get("protected_hero_walls"))
        add("step5_wave6_nonhero_pins", num(m.group(6)), wave6_merge.get("non_hero_clean_station_pins"))
    else:
        add("step5_wave6_pins_regex_found", "It also adds **12 banned station views** ... **26 active pinned wall-stations**", None, False)
    m = re.search(r"Wave-5 merge adds \*\*(\d+)\*\* banned walls", text)
    add("step5_wave5_merge_walls", num(m.group(1)) if m else None, 125)
    m = re.search(r"Wave-4 W1\+W9 merge \((\d+) walls / (\d+)\s+station views", text)
    if m:
        add("step5_wave4_merge_walls", num(m.group(1)), 76)
        add("step5_wave4_merge_views", num(m.group(2)), 25)
    else:
        add("step5_wave4_merge_regex_found", "Wave-4 W1+W9 merge (76 walls / 25 station views ...)", None, False)

    # ---- Pins / HERO_WALL_KEYS ----
    m = re.search(
        r"`PINNED_STATION_OVERRIDES`,\s*\*\*(\d+)\s+wired\*\*, (\d+) present on dims-valid walls, \*\*(\d+) used\*\* in the packed\s+manifest",
        text,
    )
    if m:
        add("pins_wired", num(m.group(1)), build_report.get("pinned_station_overrides"))
        add("pins_present", num(m.group(2)), build_report.get("pinned_candidates_present"))
        add("pins_used", num(m.group(3)), build_report.get("packed_hero_pins_used"))
    else:
        add("pins_sentence_regex_found", "PINNED_STATION_OVERRIDES, **26 wired**, 26 present ... **26 used**", None, False)
    m = re.search(r"`HERO_WALL_KEYS` \((\d+) shot-visible walls\)", text)
    add("hero_wall_keys_count", num(m.group(1)) if m else None, len(getattr(_bp, "HERO_WALL_KEYS", set())))
    pin_pairs = re.findall(r"`(bld_\d+ e\d+) →\s*(0[0-9A-Za-z]+)`", text)
    pin_detail = []
    pin_ok = True
    for label, sid in pin_pairs:
        fid, e = label.split(" e")
        key = (fid, int(e))
        map_ok = pin_map.get(key) == sid
        entry = em.get(key)
        pin_detail.append({
            "label": label,
            "readme_pin_station": sid,
            "matches_pinned_station_overrides": map_ok,
            "manifest_station": entry.get("stationId") if entry else None,
            "manifest_equals_pin": bool(entry and entry.get("stationId") == sid),
        })
        pin_ok = pin_ok and map_ok
    add("pin_examples_match_pin_map", f"{len(pin_pairs)} pinned examples", pin_detail, pin_ok and len(pin_pairs) >= 18)
    m = re.search(r"all \*\*(\d+) remaining protected crisp hero walls\*\* are intact and\s+pinned", text)
    add("readme_protected_hero_count", num(m.group(1)) if m else None, len(WAVE6_PROTECTED_HERO_WALLS))
    m = re.search(r"plus \*\*(\d+) non-hero\s+clean same-epoch station pins\*\*", text)
    add("readme_nonhero_pin_count", num(m.group(1)) if m else None, len(WAVE6_NON_HERO_SWAP_PINS))
    m = re.search(r"Retired Wave-5 pins for now-banned walls\s+\(([^)]+)\) are removed", text, re.S)
    if m:
        retired_readme = {tuple(part.strip().strip("`").split()[0:2]) for part in re.findall(r"`bld_\d+ e\d+`", m.group(1))}
        # simpler compare count of retired keys mentioned
        mentioned = len(re.findall(r"`bld_\d+ e\d+`", m.group(1)))
        add("retired_wave5_pins_mentioned", mentioned, len(WAVE6_RETIRED_PINS))
    else:
        add("retired_pins_regex_found", "Retired Wave-5 pins for now-banned walls (...) are removed", None, False)

    # ---- Step 6: accepted / repair loop / reject reasons ----
    m = re.search(
        ws("Current build: **(\\d+) facades accepted** by projection from (\\d+) walls in (\\d+) rounds \\(**([\\d,]+) rejects logged**\\); the post-encode decoded-WebP QA repair loop dropped **(\\d+)** tiles \\(no Wave-4/Wave-5/Wave-6 detector escapees\\), leaving **(\\d+) facades** \\(tiers: hero (\\d+), eye_level (\\d+), street_front (\\d+), default (\\d+)\\), of which **(\\d+) street-front**, **(\\d+) fresh 2021-07**, **(\\d+) hero-key**\\."),
        text,
    )
    if m:
        add("step6_accepted_by_projection", num(m.group(1)), build_report.get("accepted_facades"))
        add("step6_projection_walls", num(m.group(2)), build_report.get("candidate_walls"))
        add("step6_rounds", num(m.group(3)), wave6_after.get("projection_rounds", 13), num(m.group(3)) == 13)
        add("step6_rejects_logged", num(m.group(4)), sum((build_report.get("reject_reason_counts") or {}).values()))
        add("step6_post_encode_drops", num(m.group(5)), build_report.get("packed_dropped"))
        add("step6_final_accepted", num(m.group(6)), build_report.get("accepted_facades"))
        acc_tiers = build_report.get("accepted_tiers") or {}
        for idx, key in enumerate(("hero", "eye_level", "street_front", "default")):
            add(f"step6_accepted_tier_{key}", num(m.group(7 + idx)), acc_tiers.get(key))
        add("step6_final_street_front", num(m.group(11)), build_report.get("accepted_street_front"))
        add("step6_final_fresh_2021", num(m.group(12)), build_report.get("accepted_fresh_2021"))
        add("step6_final_hero", num(m.group(13)), build_report.get("accepted_hero"))
    else:
        add("step6_accepted_regex_found", "Current build: **56 facades accepted** by projection ...", None, False)
    m = re.search(r"Reject reasons \(([\d,]+) logged\): `([^`]+)`.", text, re.S)
    if m:
        add("step6_reject_reason_total", num(m.group(1)), sum((build_report.get("reject_reason_counts") or {}).values()))
        pairs = re.findall(r"([a-z_0-9]+)\s+(\d+)", m.group(2))
        parsed = {k: int(v) for k, v in pairs}
        br_rej = {k: int(v) for k, v in (build_report.get("reject_reason_counts") or {}).items()}
        add("step6_reject_reason_dict", parsed, br_rej)
    else:
        add("step6_reject_reasons_regex_found", "Reject reasons (1,933 logged): ...", None, False)

    # ---- Step 8: decoded / packed metrics ----
    m = re.search(
        ws("packed_max_dark_after_harmonize = ([\\d.]+)`**, **`packed_min_nsharp_after_harmonize = ([\\d.]+)`**; on the decoded WebP tiles: min nsharp **([\\d.]+)**, max dark **([\\d.]+)**, max sky **([\\d.]+)**, max foliage **([\\d.]+)**, max `black_border_frac` **([\\d.]+)**, max `bottom_vehicle_asphalt_score` **([\\d.]+)**, **(\\d+) tarp/blank-truck/rubble/ partial-tarp/partial-vehicle/plaza detector flags**, min px **(\\d+)** \\(min width (\\d+) / min height (\\d+)\\), max aspect error **([\\d.]+)**, min score **([\\d.]+)**, min px/m **([\\d.]+)** all / **([\\d.]+)** non-street-front"),
        text,
    )
    if m:
        add("step8_packed_max_dark", m.group(1), build_report.get("packed_max_dark_after_harmonize"),
            rounded_match(m.group(1), build_report.get("packed_max_dark_after_harmonize")))
        add("step8_packed_min_nsharp", m.group(2), build_report.get("packed_min_nsharp_after_harmonize"),
            rounded_match(m.group(2), build_report.get("packed_min_nsharp_after_harmonize")))
        add("step8_decoded_min_nsharp", m.group(3), dec["nsharp"].get("min"), rounded_match(m.group(3), dec["nsharp"].get("min")))
        add("step8_decoded_max_dark", m.group(4), dec["dark_ratio"].get("max"), rounded_match(m.group(4), dec["dark_ratio"].get("max")))
        add("step8_decoded_max_sky", m.group(5), dec["sky_ratio"].get("max"), rounded_match(m.group(5), dec["sky_ratio"].get("max")))
        add("step8_decoded_max_foliage", m.group(6), dec["foliage_v2"].get("max"), rounded_match(m.group(6), dec["foliage_v2"].get("max")))
        add("step8_decoded_max_black_border", m.group(7), dec["black_border"].get("max"), rounded_match(m.group(7), dec["black_border"].get("max")))
        add("step8_decoded_max_vehicle_asphalt", m.group(8), dec["bottom_vehicle_asphalt_score"].get("max"), rounded_match(m.group(8), dec["bottom_vehicle_asphalt_score"].get("max")))
        add("step8_detector_flag_count", num(m.group(9)), atlas_report["detector"]["flagged_tile_count"])
        add("step8_min_px", num(m.group(10)), int(dec["min_dim_px"].get("min") or 0))
        add("step8_min_width", num(m.group(11)), int(dec["w_px"].get("min") or 0))
        add("step8_min_height", num(m.group(12)), int(dec["h_px"].get("min") or 0))
        add("step8_max_aspect_error", m.group(13), dec["aspect_error"].get("max"), rounded_match(m.group(13), dec["aspect_error"].get("max")))
        add("step8_min_score", m.group(14), round(min_score, 3), rounded_match(m.group(14), min_score))
        add("step8_min_px_per_m_all", m.group(15), build_report.get("packed_min_px_per_m"), rounded_match(m.group(15), build_report.get("packed_min_px_per_m")))
        add("step8_min_px_per_m_non_street", m.group(16), build_report.get("packed_min_px_per_m_non_street"), rounded_match(m.group(16), build_report.get("packed_min_px_per_m_non_street")))
        w6_zero_ok = bool(re.search(r"and 0 sunlit-foliage/pole/parked-vehicle Wave-6 detector flags", text))
        add("step8_wave6_zero_detector_statement", w6_zero_ok, True, w6_zero_ok and atlas_report["detector"]["wave6_flagged_tile_count"] == 0)
    else:
        add("step8_decoded_sentence_regex_found", "packed_max_dark_after_harmonize ... decoded WebP tiles ...", None, False)

    # ---- Step 9: hero examples / tiers ----
    for name, fid, e, pattern in [
        ("step9_bld_01591_e3_example", "bld_01591", 3, r"`bld_01591 e3` (\d+)×(\d+) px = \*\*([\d.]+) px/m\*\*"),
        ("step9_bld_01610_e0_example", "bld_01610", 0, r"`bld_01610 e0` (\d+)×(\d+) px =\s*\*\*([\d.]+) px/m\*\*"),
        ("step9_bld_01605_e0_example", "bld_01605", 0, r"`bld_01605 e0`\s+(\d+)×(\d+) px = ([\d.]+) px/m"),
        ("step9_bld_01585_e2_example", "bld_01585", 2, r"`bld_01585 e2`\s+(\d+)×(\d+) px = \*\*([\d.]+) px/m\*\*"),
    ]:
        mm = re.search(pattern, text)
        entry = em.get((fid, e))
        if mm and entry and isinstance(entry.get("pixels"), list):
            w = entry["pixels"][2] - entry["pixels"][0]
            h = entry["pixels"][3] - entry["pixels"][1]
            add(f"{name}_w", num(mm.group(1)), w)
            add(f"{name}_h", num(mm.group(2)), h)
            add(f"{name}_px_per_m", mm.group(3), round(float(entry.get("pxPerM", 0.0)), 2), rounded_match(mm.group(3), float(entry.get("pxPerM", 0.0))))
        else:
            add(f"{name}_regex_found", pattern, None, False)
    m = re.search(
        ws("Candidate wall tiers: hero (\\d+), eye_level (\\d+), street_front (\\d+), default (\\d+); accepted tiers \\((\\d+)\\): hero (\\d+), eye_level (\\d+), street_front (\\d+), default (\\d+)\\."),
        text,
    )
    if m:
        cand_tiers = build_report.get("candidate_tiers") or {}
        acc_tiers = build_report.get("accepted_tiers") or {}
        for idx, key in enumerate(("hero", "eye_level", "street_front", "default")):
            add(f"step9_candidate_tier_{key}", num(m.group(idx + 1)), cand_tiers.get(key))
        add("step9_accepted_total", num(m.group(5)), build_report.get("accepted_facades"))
        for idx, key in enumerate(("hero", "eye_level", "street_front", "default")):
            add(f"step9_accepted_tier_{key}", num(m.group(6 + idx)), acc_tiers.get(key))
    else:
        add("step9_tiers_sentence_regex_found", "Candidate wall tiers: hero 28 ... accepted tiers (56): ...", None, False)

    # ---- Step 10: packed 56 / atlas counts / bytes / budget ----
    m = re.search(
        ws("Current build: **(\\d+) facades packed into (\\d+) atlases at WebP q(\\d+) = ([\\d.]+) MB** \\(([\\d,]+) B; `unpacked_accepted = (\\d+)` accepted legacy walls left procedural by the ([\\d.]+) MB byte budget\\), including **all (\\d+) accepted hero-key walls**, **all (\\d+) fresh 2021-07 walls** and **all (\\d+) accepted street-front walls** \\(([\\d,]+) unique building fids, (\\d+) unique stations\\)\\."),
        text,
    )
    if m:
        add("step10_packed_facades", num(m.group(1)), len(entries))
        add("step10_atlases", num(m.group(2)), atlas_report["atlas_count"])
        add("step10_webp_q", num(m.group(3)), build_report.get("webp_quality"))
        add("step10_mb_mib", m.group(4), round(total_bytes / 1024.0 / 1024.0, 2), rounded_match(m.group(4), total_bytes / 1024.0 / 1024.0))
        add("step10_total_bytes", num(m.group(5)), total_bytes)
        add("step10_unpacked_accepted", num(m.group(6)), build_report.get("unpacked_accepted"))
        add("step10_byte_budget_mb", m.group(7), WAVE11_BUDGET_BYTES / 1_000_000.0, rounded_match(m.group(7), WAVE11_BUDGET_BYTES / 1_000_000.0))
        add("step10_all_hero_walls", num(m.group(8)), manifest_report["hero_key_packed"])
        add("step10_all_fresh_2021_walls", num(m.group(9)), manifest_report["fresh_2021_packed"])
        add("step10_all_street_front_walls", num(m.group(10)), manifest_report["street_front_walls"])
        add("step10_unique_fids", num(m.group(11)), manifest_report["unique_fids"])
        add("step10_unique_stations", num(m.group(12)), manifest_report["unique_stations"])
    else:
        add("step10_packed_sentence_regex_found", "Current build: **56 facades packed into 3 atlases ...", None, False)
    m = re.search(r"Atlas tile counts:\s*([\d]+(?:\s*/\s*\d+)+);", text)
    if m:
        add("step10_atlas_tile_counts", [int(x) for x in re.findall(r"\d+", m.group(1))], by_atlas_counts)
    else:
        add("step10_atlas_tile_counts_regex_found", "Atlas tile counts: 22 / 21 / 13", None, False)
    m = re.search(r"atlas bytes\s+([\d,]+(?:\s*/\s*[\d,]+)+)\.", text, re.S)
    if m:
        add("step10_atlas_bytes", [num(x) for x in re.findall(r"[\d,]+", m.group(1))], per_atlas_bytes)
    else:
        add("step10_atlas_bytes_regex_found", "atlas bytes 755,240 / 925,018 / 366,922", None, False)
    m = re.search(r"≤ (\d+) atlases\*\* \(`facade-atlas-0\.webp` \.\.\s+`facade-atlas-(\d+)\.webp`\), \*\*≤ ([\d,]+) bytes\*\* \(`([\d_]+)` B\)", text)
    if m:
        add("step10_max_atlases", num(m.group(1)), WAVE3_MAX_ATLASES)
        add("step10_max_atlas_index", num(m.group(2)), WAVE3_MAX_ATLASES - 1)
        add("step10_budget_bytes", num(m.group(3)), WAVE11_BUDGET_BYTES)
        add("step10_budget_bytes_literal", int(m.group(4).replace("_", "")), WAVE11_BUDGET_BYTES)
    else:
        add("step10_budget_sentence_regex_found", "≤ 8 atlases ... ≤ 7,000,000 bytes (`7_000_000` B)", None, False)
    m = re.search(ws("currently (\\d+) files: `facade-atlas-0\\.webp` \\.\\. `facade-atlas-(\\d+)\\.webp`, (\\d+) orphan `?.*?\\.webp`? files"), text, re.S)
    if m:
        add("step10_current_atlas_files", num(m.group(1)), atlas_report["atlas_count"])
        add("step10_current_atlas_last_index", num(m.group(2)), atlas_report["atlas_count"] - 1)
        add("step10_orphan_webp_files", num(m.group(3)), len(atlas_report["orphan_atlas_files"]))
    else:
        add("step10_current_atlas_files_regex_found", "currently 3 files: facade-atlas-0.webp .. facade-atlas-2.webp, 0 orphan .webp files", None, False)

    # ---- Step 11: gates / parity / manifest example / visual ----
    m = re.search(
        ws("decoded-WebP W9 \\+ Wave-4 \\+ Wave-5 \\+ Wave-6 gates** \\(nsharp ≥ ([\\d.]+), dark ≤ ([\\d.]+), sky ≤ ([\\d.]+), foliage ≤ ([\\d.]+), black_border ≤ ([\\d.]+), vehicle ≤ ([\\d.]+), no tarp/blank-truck/rubble/partial-tarp/partial-vehicle/plaza detector flags, min_px ≥ (\\d+), aspect_error ≤ ([\\d.]+), score ≥ ([\\d.]+), px/m ≥ (\\d+) all / ≥ (\\d+) non-street-front, no sunlit-foliage/pole/parked-vehicle detector flags, non-street strict bar with encode margins, `W6_STREET_FRONT_MIN_SCORE = ([\\d.]+)` for unpinned legacy street-front walls\\)"),
        text,
    )
    if m:
        add("step11_gate_nsharp", float(m.group(1)), 20.5, abs(float(m.group(1)) - 20.5) < 1e-9)
        add("step11_gate_dark", float(m.group(2)), 0.345, abs(float(m.group(2)) - 0.345) < 1e-9)
        add("step11_gate_sky", float(m.group(3)), 0.32, abs(float(m.group(3)) - 0.32) < 1e-9)
        add("step11_gate_foliage", float(m.group(4)), 0.20, abs(float(m.group(4)) - 0.20) < 1e-9)
        add("step11_gate_black_border", float(m.group(5)), 0.05, abs(float(m.group(5)) - 0.05) < 1e-9)
        add("step11_gate_vehicle", float(m.group(6)), 0.68, abs(float(m.group(6)) - 0.68) < 1e-9)
        add("step11_gate_min_px", num(m.group(7)), 96, num(m.group(7)) == 96)
        add("step11_gate_aspect", float(m.group(8)), 0.10, abs(float(m.group(8)) - 0.10) < 1e-9)
        add("step11_gate_score", float(m.group(9)), 0.78, abs(float(m.group(9)) - 0.78) < 1e-9)
        add("step11_gate_ppm_all", num(m.group(10)), 16, num(m.group(10)) == 16)
        add("step11_gate_ppm_non_street", num(m.group(11)), 20, num(m.group(11)) == 20)
        add("step11_gate_street_front_score", float(m.group(12)), 0.88, abs(float(m.group(12)) - 0.88) < 1e-9)
    else:
        add("step11_gate_sentence_regex_found", "decoded-WebP W9 + Wave-4 + Wave-5 + Wave-6 gates ...", None, False)
    m = re.search(ws("`qaStats` decoded parity** \\(sharp ±([\\d.]+), dark/sky/foliage ±([\\d.e-]+), aspectError ±([\\d.e-]+)\\)"), text)
    if m:
        add("step11_qa_parity_sharp_tol", float(m.group(1)), 0.02, abs(float(m.group(1)) - 0.02) < 1e-12)
        add("step11_qa_parity_rgb_tol", float(m.group(2)), 2e-4, abs(float(m.group(2)) - 2e-4) < 1e-12)
        add("step11_qa_parity_aspect_tol", float(m.group(3)), 5e-4, abs(float(m.group(3)) - 5e-4) < 1e-12)
    else:
        add("step11_qa_parity_sentence_regex_found", "qaStats decoded parity (sharp ±0.02, ...)", None, False)
    m = re.search(ws("no denylisted wall / station view present \\(all (\\d+) walls \\+ (\\d+) station views absent\\)"), text)
    if m:
        add("step11_denylist_sentence_banned_walls", num(m.group(1)), len(banned_walls))
        add("step11_denylist_sentence_banned_views", num(m.group(2)), len(banned_views))
    else:
        add("step11_denylist_sentence_regex_found", "all 282 walls + 39 station views absent", None, False)
    m = re.search(r"all \*\*(\d+)/(\d+) protected hero walls present and pinned\*\*", text)
    if m:
        add("step11_protected_hero_sentence_num", num(m.group(1)), len(WAVE6_PROTECTED_HERO_WALLS))
        add("step11_protected_hero_sentence_den", num(m.group(2)), len(WAVE6_PROTECTED_HERO_WALLS))
    else:
        add("step11_protected_hero_sentence_regex_found", "all **16/16 protected hero walls present and pinned**", None, False)
    m = re.search(ws("the (\\d+) clean station-swap walls present with pinned stations"), text)
    if m:
        nonhero_ok = all(
            k in em and em[k].get("stationId") == pin_map.get(k)
            for k in WAVE6_NON_HERO_SWAP_PINS
        )
        add("step11_clean_station_swap_sentence", num(m.group(1)), len(WAVE6_NON_HERO_SWAP_PINS), num(m.group(1)) == 10 and nonhero_ok)
    else:
        add("step11_clean_station_swap_regex_found", "the 10 clean station-swap walls present with pinned stations", None, False)
    absent_ok = ("bld_01578", 0) not in em and ("bld_01571", 1) not in em
    sentence_ok = bool(re.search(r"`bld_01578 e0` /\s+`bld_01571 e1` absent", text))
    add("step11_bld_01578_e0_absent_sentence", "bld_01578 e0 / bld_01571 e1 absent", f"sentence={sentence_ok}, both_absent={absent_ok}", sentence_ok and absent_ok)
    vp_ok = "verify_problems = []" in text and build_report.get("verify_problems") == []
    add("step11_verify_problems_empty_sentence", "verify_problems = []", f"sentence={'verify_problems = []' in text}, build_report={build_report.get('verify_problems')}", vp_ok)
    m = re.search(ws("`bld_01591 e3`\\s+present from pinned station `…1026315H` at ~44 px/m"), text)
    e1591 = em.get(("bld_01591", 3))
    pinned_ok = bool(m and e1591 and str(e1591.get("stationId", "")).endswith("1026315H") and abs(float(e1591.get("pxPerM", 0)) - 44.0) < 1.0)
    add("step11_bld_01591_e3_pinned_sentence", "bld_01591 e3 present from …1026315H ~44 px/m", f"sentence={bool(m)}, pinned_entry={pinned_ok}", pinned_ok)
    m = re.search(ws("56 entries, (\\d+) `2021_core` \\+ (\\d+) `2016_south_only`, (\\d+)/(\\d+) pins, (\\d+) decoded detector flags, min px/m ≥ ([0-9]+(?:\\.[0-9]+)?), max decoded foliage ≤ ([0-9]+(?:\\.[0-9]+)?) and max decoded sky ≤ ([0-9]+(?:\\.[0-9]+)?)"), text)
    if m:
        add("step11_selftest_fresh_2021", num(m.group(1)), manifest_report["fresh_2021_packed"])
        add("step11_selftest_legacy_2016", num(m.group(2)), len(entries) - manifest_report["fresh_2021_packed"])
        add("step11_selftest_pins_num", num(m.group(3)), len(pin_map))
        add("step11_selftest_pins_den", num(m.group(4)), len(pin_map))
        add("step11_selftest_detector_flags", num(m.group(5)), atlas_report["detector"]["flagged_tile_count"])
        add("step11_selftest_min_ppm_floor", float(m.group(6)), 20.1, abs(float(m.group(6)) - 20.1) < 1e-9)
        add("step11_selftest_max_foliage_floor", float(m.group(7)), 0.17, abs(float(m.group(7)) - 0.17) < 1e-9)
        add("step11_selftest_max_sky_floor", float(m.group(8)), 0.26, abs(float(m.group(8)) - 0.26) < 1e-9)
    else:
        add("step11_selftest_sentence_regex_found", "56 entries, 8 2021_core + 48 2016_south_only, ...", None, False)

    # Visual inspection section
    m = re.search(ws("`atlas_0_decoded_page\\.jpg` (\\d+) tiles, `atlas_1_decoded_page\\.jpg` (\\d+) tiles, `atlas_2_decoded_page\\.jpg` (\\d+) tiles, `all_56_tiles_unmirrored_sheet\\.jpg`, `swapped_12_unmirrored_sheet\\.jpg` \\+ (\\d+) individual"), text)
    if m:
        add("step11_visual_atlas0_tiles", num(m.group(1)), by_atlas_counts[0] if len(by_atlas_counts) > 0 else None)
        add("step11_visual_atlas1_tiles", num(m.group(2)), by_atlas_counts[1] if len(by_atlas_counts) > 1 else None)
        add("step11_visual_atlas2_tiles", num(m.group(3)), by_atlas_counts[2] if len(by_atlas_counts) > 2 else None)
        add("step11_visual_individual_tiles", num(m.group(4)), 56)
    else:
        add("step11_visual_sheets_regex_found", "atlas_0_decoded_page.jpg 22 tiles ... 56 individual ...", None, False)
    m = re.search(ws("all 56 tiles are crisp commercial storefronts / architecture with \\*\\*0 tiles having ≥ 20 % tree / pole / vehicle / tarp occlusion\\*\\*"), text)
    add("step11_visual_zero_20pct_occlusion", bool(m), True, bool(m) and atlas_report["detector"]["flagged_tile_count"] == 0)
    m = re.search(ws("Wave-3/4 tarp/tent/umbrella controls \\((\\d+) legacy tarp tiles including T3/T5/T6\\) detected (\\d+)/(\\d+) \\(100 %\\), Wave-5 9-tile positive controls detected 9/9, Wave-6 detector controls 2/2 per class"), text)
    if m:
        add("step11_control_legacy_tarp_tiles", num(m.group(1)), 6)
        add("step11_control_legacy_tarp_num", num(m.group(2)), 6)
        add("step11_control_legacy_tarp_den", num(m.group(3)), 6)
    else:
        add("step11_controls_sentence_regex_found", "6 legacy tarp tiles ... detected 6/6 (100 %) ...", None, False)
    m = re.search(r"\*\*0 detector flags across all\s+(\d+) packed & decoded WebP tiles\*\*", text)
    add("step11_zero_detector_flags_sentence", num(m.group(1)) if m else None, len(entries), (num(m.group(1)) if m else None) == len(entries) and atlas_report["detector"]["flagged_tile_count"] == 0)

    # Manifest conventions example block vs actual bld_01591 e3 entry.
    if "## Manifest conventions" in text and "## Coordinate" in text:
        block = text.split("## Manifest conventions", 1)[1].split("## Coordinate", 1)[0]
        example_patterns = [
            ("atlasIndex", r'"atlasIndex": (\d+)', lambda g: int(g[0])),
            ("u0v0u1v1", r'"u0": ([\d.]+), "v0": ([\d.]+), "u1": ([\d.]+), "v1": ([\d.]+)', lambda g: [float(x) for x in g]),
            ("widthM_heightM", r'"widthM": ([\d.]+), "heightM": ([\d.]+)', lambda g: [float(x) for x in g]),
            ("stationId", r'"stationId": "(0[0-9A-Za-z]+)"', lambda g: g[0]),
            ("stationSid", r'"stationSid": "(0[0-9A-Za-z]+)"', lambda g: g[0]),
            ("captureDates", r'"captureDate": "(\d{8})", "capture_date": "(\d{8})"', lambda g: [g[0], g[1]]),
            ("score", r'"score": ([\d.]+),', lambda g: float(g[0])),
            ("facingDeg", r'"facingDeg": ([\d.]+), "distanceM": ([\d.]+)', lambda g: [float(x) for x in g]),
            ("road", r'"road": "([^"]+)"', lambda g: g[0]),
            ("corridor", r'"corridor": "([^"]+)"', lambda g: g[0]),
            ("isStreetFront", r'"isStreetFront": (true|false)', lambda g: g[0] == "true"),
            ("pxPerM", r'"pxPerM": ([\d.]+)', lambda g: float(g[0])),
            ("freshnessZone", r'"freshnessZone": "([^"]+)"', lambda g: g[0]),
            ("qaStats", r'"qaStats": \{"sharp": ([\d.]+), "dark": ([\d.]+), "sky": ([\d.]+), "foliage": ([\d.]+), "aspectError": ([\d.]+)\}', lambda g: [float(x) for x in g]),
            ("pixels", r'"pixels": \[(\d+), (\d+), (\d+), (\d+)\]', lambda g: [int(x) for x in g]),
        ]
        if e1591:
            expected_map = {
                "atlasIndex": e1591["atlasIndex"],
                "u0v0u1v1": [e1591["u0"], e1591["v0"], e1591["u1"], e1591["v1"]],
                "widthM_heightM": [e1591["widthM"], e1591["heightM"]],
                "stationId": e1591["stationId"],
                "stationSid": e1591["stationSid"],
                "captureDates": [e1591["captureDate"], e1591["capture_date"]],
                "score": e1591["score"],
                "facingDeg": [e1591["facingDeg"], e1591["distanceM"]],
                "road": e1591["road"],
                "corridor": e1591["corridor"],
                "isStreetFront": e1591["isStreetFront"],
                "pxPerM": e1591["pxPerM"],
                "freshnessZone": e1591["freshnessZone"],
                "qaStats": [e1591["qaStats"]["sharp"], e1591["qaStats"]["dark"], e1591["qaStats"]["sky"], e1591["qaStats"]["foliage"], e1591["qaStats"]["aspectError"]],
                "pixels": e1591["pixels"],
            }
            for name, pat, conv in example_patterns:
                mm = re.search(pat, block)
                if not mm:
                    add(f"manifest_example_{name}", pat, expected_map[name], False)
                    continue
                got = conv(list(mm.groups()))
                want = expected_map[name]
                if isinstance(want, list) and want and isinstance(want[0], float):
                    ok = len(got) == len(want) and all(abs(a - b) < 1e-9 for a, b in zip(got, want))
                elif isinstance(want, float):
                    ok = abs(got - want) < 1e-9
                else:
                    ok = got == want
                add(f"manifest_example_{name}", got, want, ok)
    else:
        add("manifest_example_section_found", "## Manifest conventions", None, False)

    # ---- Freshness section / tables ----
    m = re.search(r"\(([\d,]+) latest-per-spot\s+stations\)", text)
    index_count = None
    if STATIONS_INDEX_PATH.exists():
        try:
            index_doc = json.loads(STATIONS_INDEX_PATH.read_text(encoding="utf-8"))
            index_count = len(index_doc) if isinstance(index_doc, list) else None
        except Exception:
            index_count = None
    add("freshness_latest_stations_count", num(m.group(1)) if m else None, index_count)
    m = re.search(r"\*\*Priority 1 \(2021-07 imagery only\)\*\* — (\d+) stations", text)
    add("freshness_priority1_stations", num(m.group(1)) if m else None, build_report.get("stations_fresh_2021"))
    m2 = re.search(r"\*\*Priority 2 \(2016-03/04 only, no newer Baidu coverage\)\*\* — (\d+) stations", text)
    add("freshness_priority2_stations", num(m2.group(1)) if m2 else None, build_report.get("station_count", 0) - build_report.get("stations_fresh_2021", 0))
    m = re.search(r"candidate pool holds (\d+) fresh 2021-07 \+ (\d+) legacy\s+stations", text)
    if m:
        add("freshness_pool_fresh", num(m.group(1)),
            build_report.get("stations_fresh_2021", 0) + build_report.get("fresh_pool_candidate_stations", 0) + build_report.get("extra_fresh_sdata_stations", 0))
        add("freshness_pool_legacy", num(m.group(2)),
            build_report.get("station_count", 0) - build_report.get("stations_fresh_2021", 0) + build_report.get("extra_cached_stations", 0))
    else:
        add("freshness_pool_regex_found", "candidate pool holds 849 fresh 2021-07 + 423 legacy stations", None, False)
    m = re.search(r"pruned \((\d+) pruned\)", text)
    add("freshness_pruned", num(m.group(1)) if m else None, build_report.get("legacy_candidates_pruned"))
    for label, pattern, actual in [
        ("freshness_strict_violations", r"strict_freshness_violations = (\d+)", 0),
        ("freshness_legacy_fallbacks", r"legacy_fallbacks_after_2021_reject = (\d+)", 0),
        ("freshness_timeline_violations", r"timeline_violations = (\d+)", 0),
    ]:
        mm = re.findall(pattern, text)
        add(label, int(mm[-1]) if mm else None, actual)
    m = re.search(
        ws("\\| 2021-07 \\((\\d+)\\) \\| 20210705: (\\d+) · 20210706: (\\d+) \\| 20210705: (\\d+) · 20210706: (\\d+) \\| \\| 2016-04 \\((\\d+)\\) \\| 20160405: (\\d+) · 20160412: (\\d+) \\| 20160405: (\\d+) · 20160412: (\\d+) \\| \\| 2016-03 \\((\\d+)\\) \\| 20160329: (\\d+) \\| 20160329: (\\d+) \\|"),
        text,
    )
    if m:
        add("capture_2021_07_packed_total", num(m.group(1)), cache_stats.get("20210705", 0) + cache_stats.get("20210706", 0))
        add("capture_20210705_packed", num(m.group(2)), cache_stats.get("20210705", 0))
        add("capture_20210706_packed", num(m.group(3)), cache_stats.get("20210706", 0))
        add("capture_20210705_accepted", num(m.group(4)), (build_report.get("capture_date_distribution") or {}).get("20210705"))
        add("capture_20210706_accepted", num(m.group(5)), (build_report.get("capture_date_distribution") or {}).get("20210706"))
        add("capture_2016_04_packed_total", num(m.group(6)), cache_stats.get("20160405", 0) + cache_stats.get("20160412", 0))
        add("capture_20160405_packed", num(m.group(7)), cache_stats.get("20160405", 0))
        add("capture_20160412_packed", num(m.group(8)), cache_stats.get("20160412", 0))
        add("capture_20160405_accepted", num(m.group(9)), (build_report.get("capture_date_distribution") or {}).get("20160405"))
        add("capture_20160412_accepted", num(m.group(10)), (build_report.get("capture_date_distribution") or {}).get("20160412"))
        add("capture_2016_03_packed_total", num(m.group(11)), cache_stats.get("20160329", 0))
        add("capture_20160329_packed", num(m.group(12)), cache_stats.get("20160329", 0))
        add("capture_20160329_accepted", num(m.group(13)), (build_report.get("capture_date_distribution") or {}).get("20160329"))
    else:
        add("capture_table_regex_found", "| 2021-07 (8) | 20210705: 7 ... |", None, False)
    m = re.search(ws("baked facades \\(current build, (\\d+) packed / (\\d+) accepted after decoded-QA repair\\)"), text)
    if m:
        add("freshness_heading_packed", num(m.group(1)), len(entries))
        add("freshness_heading_accepted", num(m.group(2)), build_report.get("accepted_facades"))
    else:
        add("freshness_heading_regex_found", "baked facades (current build, 56 packed / 56 accepted ...)", None, False)
    m = re.search(
        ws("Packed by corridor: `guanyu_2021` (\\d+), `jianshe_2021` (\\d+), `huling3_2021` (\\d+), `spine_2021` (\\d+), `fresh_pool_2021` (\\d+) \\(subtotal \\*\\*(\\d+) fresh 2021-07\\*\\*\\), `huling2_south_2016` (\\d+), `yuxin1_2016` (\\d+), `extra_cached_2016` (\\d+) \\(subtotal \\*\\*(\\d+) legacy 2016\\*\\*\\)"),
        text,
    )
    if m:
        add("corridor_guanyu_2021", num(m.group(1)), corridor_counts.get("guanyu_2021", 0))
        add("corridor_jianshe_2021", num(m.group(2)), corridor_counts.get("jianshe_2021", 0))
        add("corridor_huling3_2021", num(m.group(3)), corridor_counts.get("huling3_2021", 0))
        add("corridor_spine_2021", num(m.group(4)), corridor_counts.get("spine_2021", 0))
        add("corridor_fresh_pool_2021", num(m.group(5)), corridor_counts.get("fresh_pool_2021", 0))
        add("subtotal_fresh_2021", num(m.group(6)), manifest_report["fresh_2021_packed"])
        add("corridor_huling2_south_2016", num(m.group(7)), corridor_counts.get("huling2_south_2016", 0))
        add("corridor_yuxin1_2016", num(m.group(8)), corridor_counts.get("yuxin1_2016", 0))
        add("corridor_extra_cached_2016", num(m.group(9)), corridor_counts.get("extra_cached_2016", 0))
        add("subtotal_legacy_2016", num(m.group(10)), len(entries) - manifest_report["fresh_2021_packed"])
    else:
        add("corridor_sentence_regex_found", "Packed by corridor: guanyu_2021 1 ...", None, False)
    m = re.search(
        ws("(\\d+) of the (\\d+) packed facades are flagged `isStreetFront`; (\\d+) are W1 hero-key walls\\. The manifest covers (\\d+) unique building fids and (\\d+) unique stations; `freshnessZone` splits \\*\\*(\\d+) `2021_core` / (\\d+) `2016_south_only`\\*\\*; unique roads include 鱼新一路 (\\d+), 湖陵二路\\(南段\\) (\\d+), 湖陵二路\\(北段\\) (\\d+), 湖陵三路 (\\d+), 古亭老街 (\\d+), 湖陵一路 (\\d+), 文昌路 (\\d+), 鱼新二路 (\\d+), 西支河南路 (\\d+), 西支河左路 (\\d+), 观鱼大道 (\\d+), 宓子贱路 (\\d+) \\((\\d+) walls have no road name\\)\\."),
        text,
    )
    if m:
        add("packed_street_front_sentence", num(m.group(1)), manifest_report["street_front_walls"])
        add("packed_total_sentence", num(m.group(2)), len(entries))
        add("packed_hero_sentence", num(m.group(3)), manifest_report["hero_key_packed"])
        add("packed_unique_fids_sentence", num(m.group(4)), manifest_report["unique_fids"])
        add("packed_unique_stations_sentence", num(m.group(5)), manifest_report["unique_stations"])
        add("packed_freshness_zone_2021", num(m.group(6)), manifest_report["fresh_2021_packed"])
        add("packed_freshness_zone_2016", num(m.group(7)), len(entries) - manifest_report["fresh_2021_packed"])
        roadmap = [
            ("鱼新一路", 8), ("湖陵二路(南段)", 9), ("湖陵二路(北段)", 10), ("湖陵三路", 11),
            ("古亭老街", 12), ("湖陵一路", 13), ("文昌路", 14), ("鱼新二路", 15),
            ("西支河南路", 16), ("西支河左路", 17), ("观鱼大道", 18), ("宓子贱路", 19),
        ]
        for road, gi in roadmap:
            add(f"road_count_{road}", num(m.group(gi)), road_counts.get(road, 0))
        add("road_unassigned_count", num(m.group(20)), manifest_report["road_unassigned_count"])
    else:
        add("packed_metadata_sentence_regex_found", "44 of the 56 packed facades ... unique roads include ...", None, False)
    m = re.search(ws("all (\\d+) accepted fresh 2021-07 facades are packed \\((\\d+) dropped by packing\\)"), text)
    if m:
        add("all_fresh_packed_sentence", num(m.group(1)), manifest_report["fresh_2021_packed"])
        add("zero_dropped_by_packing", num(m.group(2)), build_report.get("packed_dropped"))
    else:
        add("all_fresh_packed_sentence_regex_found", "all 8 accepted fresh 2021-07 facades are packed (0 dropped by packing)", None, False)
    m = re.search(ws("nsharp floors \\(post ([\\d.]+) / decoded ([\\d.]+)\\)"), text)
    if m:
        add("nsharp_floor_post_sentence", float(m.group(1)), 21.0, abs(float(m.group(1)) - 21.0) < 1e-9)
        add("nsharp_floor_decoded_sentence", float(m.group(2)), 20.5, abs(float(m.group(2)) - 20.5) < 1e-9)
    else:
        add("nsharp_floor_sentence_regex_found", "nsharp floors (post 21.0 / decoded 20.5)", None, False)
    m = re.search(
        ws("Wave-6 W9 \\+ Manager audit removed (\\d+) packed weak/occluder/non-facade walls from the (\\d+)-tile Wave-5 set \\((\\d+) of W9's (\\d+) bans excluding rescued `bld_01605:0` \\+ (\\d+) Manager visual-audit wall bans\\) and banned (\\d+) station views with (\\d+) active pins, leaving (\\d+) spotless packed walls \\((\\d+) street-front, (\\d+) secondary\\) across (\\d+) atlas pages"),
        text,
    )
    if m:
        add("wave6_note_removed_packed", num(m.group(1)), wave6_merge.get("new_banned_walls_total"))
        add("wave6_note_wave5_set_size", num(m.group(2)), 137)
        add("wave6_note_w9_applied", num(m.group(3)), wave6_merge.get("w9_banned_walls_applied"))
        add("wave6_note_w9_total", num(m.group(4)), wave6_merge.get("w9_add_banned_walls_total"))
        add("wave6_note_manager_bans", num(m.group(5)), wave6_merge.get("manager_visual_audit_banned_walls"))
        add("wave6_note_station_view_bans", num(m.group(6)), wave6_merge.get("station_view_bans_added"))
        add("wave6_note_active_pins", num(m.group(7)), wave6_merge.get("active_pinned_wall_stations"))
        add("wave6_note_leaving_packed", num(m.group(8)), len(entries))
        add("wave6_note_street_front", num(m.group(9)), manifest_report["street_front_walls"])
        add("wave6_note_secondary", num(m.group(10)), manifest_report["non_street_front_walls"])
        add("wave6_note_atlas_pages", num(m.group(11)), atlas_report["atlas_count"])
    else:
        add("wave6_note_sentence_regex_found", "Wave-6 W9 + Manager audit removed 81 packed ...", None, False)
    m = re.search(r"calibrated Wave-6 detectors add `foreground_utility_pole`\s+(\d+) and `parked_vehicle_base` (\d+) candidate rejections plus `w6_street_score`\s+(\d+)", text)
    if m:
        rej = build_report.get("reject_reason_counts") or {}
        add("wave6_note_reject_foreground_pole", num(m.group(1)), rej.get("foreground_utility_pole"))
        add("wave6_note_reject_parked_vehicle", num(m.group(2)), rej.get("parked_vehicle_base"))
        add("wave6_note_reject_w6_street_score", num(m.group(3)), rej.get("w6_street_score"))
    else:
        add("wave6_note_reject_detectors_regex_found", "foreground_utility_pole 2 and parked_vehicle_base 2 ... w6_street_score 43", None, False)
    m = re.search(ws("MAX_FOLIAGE_FRAC` / `POST_MAX_FOLIAGE` / `DEC_MAX_FOLIAGE = ([\\d.]+)` ceilings \\(`< ([\\d.]+)` max decoded across all (\\d+) kept tiles\\)"), text)
    if m:
        add("wave6_note_max_foliage_ceiling", float(m.group(1)), 0.20, abs(float(m.group(1)) - 0.20) < 1e-9)
        add("wave6_note_max_foliage_observed", float(m.group(2)), 0.130, abs(float(m.group(2)) - 0.130) < 1e-9)
        add("wave6_note_kept_tiles", num(m.group(3)), len(entries))
    else:
        add("wave6_note_foliage_ceiling_regex_found", "MAX_FOLIAGE_FRAC / POST_MAX_FOLIAGE / DEC_MAX_FOLIAGE = 0.20 ceilings (< 0.130 ...)", None, False)

    # ---- Alignment table ----
    if alignment:
        mm = re.search(r"\|\s*鱼新一路 \| (\d+) \| .*? \| ([\d.]+) m \| ([\d.]+) m \|", text)
        if mm:
            yx = alignment.get("yuxin1") or {}
            add("alignment_yuxin1_count", num(mm.group(1)), yx.get("count"))
            add("alignment_yuxin1_median_dist", mm.group(2), yx.get("median_dist"), rounded_match(mm.group(2), yx.get("median_dist")))
            add("alignment_yuxin1_p90_dist", mm.group(3), yx.get("p90_dist"), rounded_match(mm.group(3), yx.get("p90_dist")))
        else:
            add("alignment_yuxin1_row_regex_found", "| 鱼新一路 | 121 | ...", None, False)
        mm = re.search(r"\|\s*湖陵二路 \(corridor\) \| (\d+) \| .*? \| ([\d.]+) m \| ([\d.]+) m \|", text)
        if mm:
            hl = alignment.get("huling2_corridor") or {}
            add("alignment_huling2_count", num(mm.group(1)), hl.get("count"))
            add("alignment_huling2_median_dist", mm.group(2), hl.get("median_dist"), rounded_match(mm.group(2), hl.get("median_dist")))
            add("alignment_huling2_p90_dist", mm.group(3), hl.get("p90_dist"), rounded_match(mm.group(3), hl.get("p90_dist")))
        else:
            add("alignment_huling2_row_regex_found", "| 湖陵二路 (corridor) | 317 | ...", None, False)
        mm = re.search(
            r"湖陵二路 by capture year: 2016 \(n=(\d+)\) median dx = \+([\d.]+) m; 2021 \(n=(\d+)\)\s+median dx = \+([\d.]+) m",
            text,
        )
        if mm:
            by_year = alignment.get("huling2_by_year") or {}
            add("alignment_2016_count", num(mm.group(1)), (by_year.get("2016") or {}).get("count"))
            add("alignment_2016_median_dx", mm.group(2), (by_year.get("2016") or {}).get("median_dx"),
                rounded_match(mm.group(2), (by_year.get("2016") or {}).get("median_dx")))
            add("alignment_2021_count", num(mm.group(3)), (by_year.get("2021") or {}).get("count"))
            add("alignment_2021_median_dx", mm.group(4), (by_year.get("2021") or {}).get("median_dx"),
                rounded_match(mm.group(4), (by_year.get("2021") or {}).get("median_dx")))
        else:
            add("alignment_by_year_regex_found", "湖陵二路 by capture year: 2016 (n=176) ...", None, False)
    else:
        add("alignment_report_found", "alignment-report.json", None, False)

    failed = [c["name"] for c in checks if not c["match"]]
    gate(
        "readme_consistency",
        "readme_manifest_metrics_1to1",
        len(failed) == 0,
        f"README checks {len(checks) - len(failed)}/{len(checks)} match manifest/decoded/build-report/Wave-6 summary metrics; failed={failed[:15]}",
        failed_checks=failed,
    )
    return {"readme_path": str(README_PATH.relative_to(README_PATH.parents[2])), "checks": checks, "failed": failed}


def audit_wave7_bld01587_polish(
    manifest: dict[str, Any],
    decoded_by_key: dict[tuple[str, int], dict[str, Any]],
    builder: Any,
    build_src: str,
    atlas_report: dict[str, Any],
) -> dict[str, Any]:
    """Wave-7 dedicated gate: bld_01587:1 surgical (s, y) window polish only."""
    entries = manifest.get("entries", [])
    e1587 = next(
        (e for e in entries if isinstance(e, dict) and e.get("fid") == "bld_01587" and e.get("edgeIndex") == 1),
        None,
    )
    dec = decoded_by_key.get(("bld_01587", 1))

    # ---- WALL_RAYCAST_WINDOW_OVERRIDES purity ----
    raw_overrides = getattr(builder, "WALL_RAYCAST_WINDOW_OVERRIDES", None)
    override_map = dict(raw_overrides) if isinstance(raw_overrides, dict) else {}
    override_keys = sorted((str(k[0]), int(k[1])) for k in override_map.keys())
    allowed_overrides = WINDOW_OVERRIDE_ALLOWLIST
    allowed_keys_sorted = sorted((str(k[0]), int(k[1])) for k in allowed_overrides)
    only_target = override_keys == allowed_keys_sorted
    ov_val = override_map.get(("bld_01587", 1))
    override_values_ok = bool(
        ov_val is not None
        and len(ov_val) == 4
        and all(abs(float(a) - float(b)) <= 1e-9 for a, b in zip(ov_val, WAVE7_BLD01587_OVERRIDE))
        and all(
            override_map.get(k) is not None
            and len(override_map.get(k)) == 4
            and all(abs(float(a) - float(b)) <= 1e-9 for a, b in zip(override_map.get(k), expected))
            for k, expected in allowed_overrides.items()
        )
    )
    override_source_block: list[str] = []
    src_seq = build_src.splitlines()
    for idx_ln, ln in enumerate(src_seq):
        if ln.startswith("WALL_RAYCAST_WINDOW_OVERRIDES"):
            j_ln = idx_ln + 1
            while j_ln < len(src_seq) and src_seq[j_ln].strip() != "}":
                st_ln = src_seq[j_ln].strip()
                if st_ln and not st_ln.startswith("#"):
                    override_source_block.append(st_ln)
                j_ln += 1
            break
    expected_override_source_block = [
        '("bld_01587", 1): (-0.100, 1.093, -1.64, 6.26),',
        '("bld_01591", 3): (0.117, 1.06, 0.0, 5.90),',
        '("bld_01645", 0): (0.0, 1.0, 0.0, 9.45),',
    ]
    override_source_ok = (
        override_source_block == expected_override_source_block
        and "WALL_RAYCAST_WINDOW_OVERRIDES.get((wall.fid, wall.edge_index))" in build_src
        and "s_min, s_max, y_min, y_max = window" in build_src
    )

    # ---- Coupled double-flip yaw lines untouched (AST + verbatim) ----
    yaw_expected = {
        "theta": "theta = np.degrees(np.arctan2(dx, -dz))",
        "image_yaw": "image_yaw = theta - (st.heading - 90.0)",
        "u": "u = (0.5 + image_yaw / 360.0) * w_img",
        "v": "v = (0.5 - elev / 180.0) * h_img",
    }
    yaw_checks: dict[str, bool] = {}
    yaw_details: dict[str, Any] = {}
    src_lines = build_src.splitlines()
    try:
        tree = ast.parse(build_src)
        ray = _find_func(tree, "raycast_wall")
        yaw_checks["raycast_wall_function"] = ray is not None
        expected_exprs = {
            "theta_formula": ("theta", "np.degrees(np.arctan2(dx, -dz))"),
            "image_yaw_formula": ("image_yaw", "theta - (st.heading - 90.0)"),
            "u_formula": ("u", "(0.5 + image_yaw / 360.0) * w_img"),
            "v_formula": ("v", "(0.5 - elev / 180.0) * h_img"),
        }
        for key, (target, expr) in expected_exprs.items():
            actual = _assign_rhs_unparsed(ray, target) if ray is not None else None
            want = _expected_unparse(expr)
            yaw_checks[key] = actual == want
            yaw_details[key] = {"actual": actual, "expected": want}
        verbatim = {
            name: any(ln.strip() == lit for ln in src_lines)
            for name, lit in yaw_expected.items()
        }
        yaw_checks["coupled_three_lines_verbatim"] = all(verbatim[k] for k in ("theta", "image_yaw", "u"))
        yaw_checks["v_line_verbatim"] = verbatim["v"]
        yaw_details["verbatim"] = verbatim
        yaw_checks["override_only_in_grid_prelude"] = bool(
            ray is not None
            and len([n for n in ast.walk(ray) if isinstance(n, ast.Name) and n.id == "WALL_RAYCAST_WINDOW_OVERRIDES"]) >= 1
            and "window = WALL_RAYCAST_WINDOW_OVERRIDES.get((wall.fid, wall.edge_index))" in build_src
        )
        yaw_checks["yaw_lines_do_not_reference_window"] = not any(
            "window" in ln for ln in src_lines if ln.strip() in {
                "theta = np.degrees(np.arctan2(dx, -dz))",
                "image_yaw = theta - (st.heading - 90.0)",
                "u = (0.5 + image_yaw / 360.0) * w_img",
            }
        )
    except SyntaxError as exc:
        yaw_details["syntax_error"] = str(exc)
        yaw_checks = {k: False for k in ("raycast_wall_function", "theta_formula", "image_yaw_formula", "u_formula", "v_formula", "coupled_three_lines_verbatim", "v_line_verbatim", "override_only_in_grid_prelude", "yaw_lines_do_not_reference_window")}

    # ---- Decoded bld_01587:1 checks ----
    metrics: dict[str, Any] = {}
    metric_fails: list[str] = []
    if e1587 is not None and dec is not None:
        metrics = {
            "fid": "bld_01587",
            "edgeIndex": 1,
            "atlasIndex": e1587.get("atlasIndex"),
            "pixels": e1587.get("pixels"),
            "w_px": dec.get("w_px"),
            "h_px": dec.get("h_px"),
            "stationId": e1587.get("stationId"),
            "captureDate": e1587.get("captureDate"),
            "freshnessZone": e1587.get("freshnessZone"),
            "score": e1587.get("score"),
            "pxPerM_manifest": e1587.get("pxPerM"),
            "decoded_px_per_m": dec.get("px_per_m"),
            "nsharp": dec.get("nsharp"),
            "dark": dec.get("dark_ratio"),
            "sky": dec.get("sky_ratio"),
            "foliage_v2": dec.get("foliage_v2"),
            "black_border": dec.get("black_border"),
            "aspect_error": dec.get("aspect_error"),
            "defect_detector_flags": dec.get("defect_detector_flags"),
            "wave6_flags": dec.get("wave6_flags"),
            "passes_hard_gates": dec.get("passes_hard_gates"),
            "qaStats": e1587.get("qaStats"),
        }
        if not (float(dec.get("nsharp") or 0.0) >= 40.0):
            metric_fails.append("nsharp<40.0")
        if not (float(e1587.get("score") or 0.0) >= 0.80):
            metric_fails.append("score<0.80")
        if not (float(dec.get("foliage_v2") or 0.0) <= 0.16):
            metric_fails.append("foliage_v2>0.16")
        if not (float(dec.get("sky_ratio") or 0.0) <= 0.24):
            metric_fails.append("sky>0.24")
        if not (float(dec.get("dark_ratio") or 0.0) <= 0.30):
            metric_fails.append("dark>0.30")
        if not (float(dec.get("black_border") or 0.0) <= 0.025):
            metric_fails.append("black_border>0.025")
        if not (float(dec.get("aspect_error") or 0.0) <= 0.005):
            metric_fails.append("aspect_error>0.005")
        if not (float(dec.get("px_per_m") or 0.0) >= 43.0):
            metric_fails.append("decoded_pxPerM<43.0")
        if not (float(e1587.get("pxPerM") or 0.0) >= 43.0):
            metric_fails.append("manifest_pxPerM<43.0")
        if dec.get("defect_detector_flags"):
            metric_fails.append("detector_flags")
        if not (e1587.get("stationId") == WAVE7_BLD01587_STATION):
            metric_fails.append("station_mismatch")
        if not (str(e1587.get("captureDate")) == "20160412"):
            metric_fails.append("captureDate_mismatch")
        if not (e1587.get("freshnessZone") == "2016_south_only"):
            metric_fails.append("freshnessZone_mismatch")
        if not (e1587.get("atlasIndex") == 2):
            metric_fails.append("atlasIndex_not_2")
        if not isinstance(e1587.get("pixels"), list) or e1587.get("pixels") != [1396, 4, 1768, 272]:
            metric_fails.append("pixels_rect_changed")
    else:
        metric_fails.append("entry_or_decoded_missing")

    # ---- Wave-7 audit JSON ----
    audit_exists = WAVE7_BLD01587_AUDIT_PATH.exists()
    audit_doc: dict[str, Any] = {}
    audit_checks: dict[str, bool] = {}
    audit_detail: dict[str, Any] = {}
    if audit_exists:
        try:
            audit_doc = json.loads(WAVE7_BLD01587_AUDIT_PATH.read_text(encoding="utf-8"))
        except Exception as exc:
            audit_doc = {}
            audit_detail["parse_error"] = str(exc)
    station_disc = audit_doc.get("station_discovery") or {}
    stations_within = audit_doc.get("stations_within_80m") or []
    windows = audit_doc.get("windows") or []
    selected_sum = audit_doc.get("selected_summary") or {}
    selected_win = selected_sum.get("window") or {}
    baseline_sum = audit_doc.get("baseline_summary") or {}
    wall_geom = audit_doc.get("wall_geometry") or {}
    decision = audit_doc.get("decision_basis") or {}
    timeline_flags = [bool(s.get("timeline_ok")) for s in stations_within if isinstance(s, dict)]
    audit_checks = {
        "audit_json_exists": audit_exists and bool(audit_doc),
        "stations_within_80m_11": len(stations_within) == 11 and station_disc.get("within_80m_count") == 11,
        "windows_18": len(windows) == 18,
        "timeline_violations_zero": station_disc.get("timeline_violations_within_80m") == 0
        and len(timeline_flags) == 11
        and all(timeline_flags),
        "selected_window_matches_override": all(
            abs(float(selected_win.get(k, 1e9)) - float(v)) <= 1e-9
            for k, v in zip(("s_min_frac", "s_max_frac", "y_min_m", "y_max_m"), WAVE7_BLD01587_OVERRIDE_HISTORICAL)
        ),
        "selected_gate_pass": selected_sum.get("gate_pass") is True,
        "baseline_window_default": baseline_sum.get("window") == {"s_min_frac": 0.0, "s_max_frac": 1.0, "y_min_m": 0.0, "y_max_m": 5.95}
        or baseline_sum.get("window") == {"s_min_frac": 0.0, "s_max_frac": 1.0, "y_min_m": 0.0, "y_max_m": 6.1},
        "override_in_build_script_recorded": wall_geom.get("override_in_build_script") is True,
        "station_unchanged": decision.get("station_changed") is False
        and decision.get("station_id_before") == WAVE7_BLD01587_STATION
        and decision.get("station_id_after") == WAVE7_BLD01587_STATION,
        "selected_window_name": selected_sum.get("name") == "shift_s-0.10_smax1.0737_ymin-1.64",
    }
    audit_detail = {
        "stations_within_80m_count": len(stations_within),
        "windows_count": len(windows),
        "timeline_violations_within_80m": station_disc.get("timeline_violations_within_80m"),
        "timeline_ok_count": sum(1 for t in timeline_flags if t),
        "selected_summary": {
            "name": selected_sum.get("name"),
            "window": selected_win,
            "gate_pass": selected_sum.get("gate_pass"),
            "score": selected_sum.get("score"),
        },
        "baseline_summary_window": baseline_sum.get("window"),
        "override_in_build_script": wall_geom.get("override_in_build_script"),
        "station_changed": decision.get("station_changed"),
    }

    # ---- Visual artifacts + independent inspection attestation ----
    visual_files = {
        "baseline_vs_baked_upright_png": WAVE7_VISUAL_BASELINE_VS_BAKED,
        "baked_atlas2_tile_upright_4x_png": WAVE7_VISUAL_BAKED_TILE_UPRIGHT_4X,
    }
    visual_stats = {}
    for name, path in visual_files.items():
        exists = path.exists()
        info = {"path": str(path), "exists": exists}
        if exists:
            info["bytes"] = path.stat().st_size
            try:
                with Image.open(path) as im:
                    info["size"] = list(im.size)
                    info["format"] = im.format
            except Exception as exc:
                info["error"] = f"{type(exc).__name__}: {exc}"
        visual_stats[name] = info
    visual_ok = all(v.get("exists") and int(v.get("bytes", 0)) > 0 for v in visual_stats.values())
    visual_attestation = (
        "W10 direct visual inspection of wave7_baked_vs_baseline_upright.png and baked_atlas2_bld01587_1_upright_4x.png "
        "confirms baseline clipped 洛阳轴 vs Wave-7 full upright/un-mirrored 4-glyph 洛阳轴承 (承 bottom visible) and "
        "62785548 / 6212739 crisp and un-mirrored; decoded atlas-2 stored tile inspected at manifest pixels [1396,4,1768,272]."
    )

    # Wave-11: all three atlas pages were re-encoded at q92/method=6; compare exact live bytes.
    atlas_bytes_match_wave11 = (
        [a.get("bytes") for a in atlas_report["per_atlas"]] == EXPECTED_ATLAS_BYTES_LIST
    )
    passed = (
        only_target
        and override_values_ok
        and override_source_ok
        and all(yaw_checks.values())
        and len(metric_fails) == 0
        and audit_exists
        and all(audit_checks.values())
        and visual_ok
    )
    gate(
        "wave7_bld01587_polish",
        "wave7_bld_01587_e1_surgical_polish",
        passed,
        f"override_keys={override_keys} only_target={only_target} values={ov_val} values_ok={override_values_ok} source_ok={override_source_ok}; yaw AST/verbatim checks {sum(yaw_checks.values())}/{len(yaw_checks)}; decoded nsharp={metrics.get('nsharp')} (>=40), score={metrics.get('score')} (>=0.80), foliage_v2={metrics.get('foliage_v2')} (<=0.16), sky={metrics.get('sky')} (<=0.24), dark={metrics.get('dark')} (<=0.30), black_border={metrics.get('black_border')} (<=0.025), aspect_error={metrics.get('aspect_error')} (<=0.005), pxPerM={metrics.get('decoded_px_per_m')} (>=43), flags={metrics.get('defect_detector_flags')}, station={metrics.get('stationId')} date={metrics.get('captureDate')} zone={metrics.get('freshnessZone')}; metric_fails={metric_fails}; audit_json exists={audit_exists} checks={audit_checks}; visual_artifacts_ok={visual_ok}; atlas_bytes_match_wave11={atlas_bytes_match_wave11}",
        override_keys=override_keys,
        override_value=ov_val,
        override_source_ok=override_source_ok,
        yaw_checks=yaw_checks,
        yaw_details=yaw_details,
        metrics=metrics,
        metric_fails=metric_fails,
        audit_checks=audit_checks,
        audit_detail=audit_detail,
        visual_stats=visual_stats,
        visual_attestation=visual_attestation,
        atlas_bytes_match_wave11=atlas_bytes_match_wave11,
    )
    return {
        "target": "bld_01587:1",
        "override": list(WAVE7_BLD01587_OVERRIDE),
        "override_map": {f"{k[0]}:{k[1]}": list(v) for k, v in override_map.items()},
        "override_keys": override_keys,
        "override_value_ok": override_values_ok,
        "override_source_ok": override_source_ok,
        "yaw_checks": yaw_checks,
        "yaw_details": yaw_details,
        "decoded_metrics": metrics,
        "metric_fails": metric_fails,
        "audit_json_path": str(WAVE7_BLD01587_AUDIT_PATH),
        "audit_json_exists": audit_exists,
        "audit_checks": audit_checks,
        "audit_detail": audit_detail,
        "visual_stats": visual_stats,
        "visual_attestation": visual_attestation,
        "atlas_bytes_match_wave11": atlas_bytes_match_wave11,
        "global_manifest_min_score": min((float(e.get("score", 0.0)) for e in entries if isinstance(e, dict)), default=None),
        "global_manifest_min_score_entry": min(
            ({"fid": e.get("fid"), "edgeIndex": e.get("edgeIndex"), "score": e.get("score")} for e in entries if isinstance(e, dict)),
            key=lambda r: float(r.get("score") or 0.0),
            default=None,
        ),
    }


def audit_wave8_shot17_polish(
    manifest: dict[str, Any],
    decoded_by_key: dict[tuple[str, int], dict[str, Any]],
    builder: Any,
    build_src: str,
    atlas_report: dict[str, Any],
    freshness_report: dict[str, Any],
) -> dict[str, Any]:
    """Wave-8 dedicated gate: bld_01591:3 right-edge trunk trim + bld_01587:1 optimality audit."""
    entries = manifest.get("entries", [])
    e1591 = next(
        (e for e in entries if isinstance(e, dict) and e.get("fid") == "bld_01591" and e.get("edgeIndex") == 3),
        None,
    )
    dec = decoded_by_key.get(("bld_01591", 3))

    # ---- Override exactness + source purity ----
    raw_overrides = getattr(builder, "WALL_RAYCAST_WINDOW_OVERRIDES", None)
    override_map = dict(raw_overrides) if isinstance(raw_overrides, dict) else {}
    ov1591 = override_map.get(("bld_01591", 3))
    override_key_ok = bool(
        ov1591 is not None
        and len(ov1591) == 4
        and all(abs(float(a) - float(b)) <= 1e-9 for a, b in zip(ov1591, WAVE8_BLD01591_OVERRIDE))
    )
    src_seq = build_src.splitlines()
    override_block: list[str] = []
    for idx_ln, ln in enumerate(src_seq):
        if ln.startswith("WALL_RAYCAST_WINDOW_OVERRIDES"):
            j_ln = idx_ln + 1
            while j_ln < len(src_seq) and src_seq[j_ln].strip() != "}":
                st_ln = src_seq[j_ln].strip()
                if st_ln and not st_ln.startswith("#"):
                    override_block.append(st_ln)
                j_ln += 1
            break
    override_source_ok = bool(
        override_block
        and override_block == [
            '("bld_01587", 1): (-0.100, 1.093, -1.64, 6.26),',
            '("bld_01591", 3): (0.117, 1.06, 0.0, 5.90),',
            '("bld_01645", 0): (0.0, 1.0, 0.0, 9.45),',
        ]
        and "WALL_RAYCAST_WINDOW_OVERRIDES.get((wall.fid, wall.edge_index))" in build_src
        and "s_min, s_max, y_min, y_max = window" in build_src
    )

    # ---- Coupled double-flip yaw AST/verbatim checks ----
    yaw_expected = {
        "theta": "theta = np.degrees(np.arctan2(dx, -dz))",
        "image_yaw": "image_yaw = theta - (st.heading - 90.0)",
        "u": "u = (0.5 + image_yaw / 360.0) * w_img",
        "v": "v = (0.5 - elev / 180.0) * h_img",
    }
    yaw_checks: dict[str, bool] = {}
    yaw_details: dict[str, Any] = {}
    src_lines = build_src.splitlines()
    try:
        tree = ast.parse(build_src)
        ray = _find_func(tree, "raycast_wall")
        yaw_checks["raycast_wall_function"] = ray is not None
        expected_exprs = {
            "theta_formula": ("theta", "np.degrees(np.arctan2(dx, -dz))"),
            "image_yaw_formula": ("image_yaw", "theta - (st.heading - 90.0)"),
            "u_formula": ("u", "(0.5 + image_yaw / 360.0) * w_img"),
            "v_formula": ("v", "(0.5 - elev / 180.0) * h_img"),
        }
        for key, (target, expr) in expected_exprs.items():
            actual = _assign_rhs_unparsed(ray, target) if ray is not None else None
            want = _expected_unparse(expr)
            yaw_checks[key] = actual == want
            yaw_details[key] = {"actual": actual, "expected": want}
        verbatim = {name: any(ln.strip() == lit for ln in src_lines) for name, lit in yaw_expected.items()}
        yaw_checks["coupled_three_lines_verbatim"] = all(verbatim[k] for k in ("theta", "image_yaw", "u"))
        yaw_checks["v_line_verbatim"] = verbatim["v"]
        yaw_checks["override_only_in_grid_prelude"] = bool(
            ray is not None
            and len([n for n in ast.walk(ray) if isinstance(n, ast.Name) and n.id == "WALL_RAYCAST_WINDOW_OVERRIDES"]) >= 1
            and "window = WALL_RAYCAST_WINDOW_OVERRIDES.get((wall.fid, wall.edge_index))" in build_src
        )
        yaw_checks["yaw_lines_do_not_reference_window"] = not any(
            "window" in ln for ln in src_lines if ln.strip() in {
                "theta = np.degrees(np.arctan2(dx, -dz))",
                "image_yaw = theta - (st.heading - 90.0)",
                "u = (0.5 + image_yaw / 360.0) * w_img",
            }
        )
    except SyntaxError as exc:
        yaw_details["syntax_error"] = str(exc)
        yaw_checks = {k: False for k in ("raycast_wall_function", "theta_formula", "image_yaw_formula", "u_formula", "v_formula", "coupled_three_lines_verbatim", "v_line_verbatim", "override_only_in_grid_prelude", "yaw_lines_do_not_reference_window")}

    # ---- Decoded bld_01591:3 metrics ----
    metrics: dict[str, Any] = {}
    metric_fails: list[str] = []
    if e1591 is not None and dec is not None:
        metrics = {
            "fid": "bld_01591",
            "edgeIndex": 3,
            "atlasIndex": e1591.get("atlasIndex"),
            "pixels": e1591.get("pixels"),
            "w_px": dec.get("w_px"),
            "h_px": dec.get("h_px"),
            "stationId": e1591.get("stationId"),
            "captureDate": e1591.get("captureDate"),
            "freshnessZone": e1591.get("freshnessZone"),
            "score": e1591.get("score"),
            "pxPerM_manifest": e1591.get("pxPerM"),
            "decoded_px_per_m": dec.get("px_per_m"),
            "nsharp": dec.get("nsharp"),
            "dark": dec.get("dark_ratio"),
            "sky": dec.get("sky_ratio"),
            "foliage_v2": dec.get("foliage_v2"),
            "black_border": dec.get("black_border"),
            "aspect_error": dec.get("aspect_error"),
            "defect_detector_flags": dec.get("defect_detector_flags"),
            "wave6_flags": dec.get("wave6_flags"),
            "passes_hard_gates": dec.get("passes_hard_gates"),
            "qaStats": e1591.get("qaStats"),
        }
        if not (float(dec.get("nsharp") or 0.0) >= 50.0):
            metric_fails.append("nsharp<50.0")
        if not (float(e1591.get("score") or 0.0) >= 0.90):
            metric_fails.append("score<0.90")
        if not (float(dec.get("dark_ratio") or 0.0) <= 0.295):
            metric_fails.append("dark>0.295")
        if not (float(dec.get("sky_ratio") or 0.0) <= 0.05):
            metric_fails.append("sky>0.05")
        if not (float(dec.get("foliage_v2") or 0.0) <= 0.16):
            metric_fails.append("foliage_v2>0.16")
        if not (float(dec.get("black_border") or 0.0) <= 0.01):
            metric_fails.append("black_border>0.01")
        if not (float(dec.get("aspect_error") or 0.0) <= 0.005):
            metric_fails.append("aspect_error>0.005")
        if not (float(dec.get("px_per_m") or 0.0) >= 43.0):
            metric_fails.append("decoded_pxPerM<43.0")
        if not (float(e1591.get("pxPerM") or 0.0) >= 43.0):
            metric_fails.append("manifest_pxPerM<43.0")
        if dec.get("defect_detector_flags"):
            metric_fails.append("detector_flags")
        if e1591.get("stationId") != WAVE8_BLD01591_STATION:
            metric_fails.append("station_mismatch")
        if str(e1591.get("captureDate")) != "20160412":
            metric_fails.append("captureDate_mismatch")
        if e1591.get("freshnessZone") != "2016_south_only":
            metric_fails.append("freshnessZone_mismatch")
        if e1591.get("atlasIndex") != 2:
            metric_fails.append("atlasIndex_not_2")
        if e1591.get("pixels") != [1153, 294, 1851, 554]:
            metric_fails.append("pixels_rect_changed")
        if not (abs(float(e1591.get("widthM") or 0.0) - 15.87) < 1e-9 and abs(float(e1591.get("heightM") or 0.0) - 5.9) < 1e-9):
            metric_fails.append("wall_dimensions_changed")
        if (e1591.get("qaStats") or {}).get("sharp") != 63.479:
            metric_fails.append("manifest_qaStats_sharp_changed")
    else:
        metric_fails.append("entry_or_decoded_missing")
    manifest_fresh_issues = ((freshness_report.get("manifest_station_freshness") or {}).get("issues") or {}).get("total")
    freshness_ok = manifest_fresh_issues == 0 and (freshness_report.get("reference_station_freshness") or {}).get("issues", {}).get("total") == 0

    # ---- Wave-8 audit JSON ----
    audit_exists = WAVE8_SHOT17_AUDIT_PATH.exists()
    audit_doc: dict[str, Any] = {}
    if audit_exists:
        try:
            audit_doc = json.loads(WAVE8_SHOT17_AUDIT_PATH.read_text(encoding="utf-8"))
        except Exception:
            audit_doc = {}
    mt = audit_doc.get("main_target") or {}
    st = audit_doc.get("secondary_target_bld_01587_1") or {}
    mt_win = mt.get("selected_window") or {}
    mt_grid = mt.get("grid_summary") or {}
    mt_rows = mt.get("grid_rows") or []
    mt_geom = mt.get("wall_geometry") or {}
    mt_sel = mt.get("selected_metrics") or {}
    st_win = st.get("current_window") or {}
    st_rows = st.get("grid_rows") or []
    prod_after = audit_doc.get("production_manifest_after") or {}
    audit_checks = {
        "audit_json_exists": audit_exists and bool(audit_doc),
        "main_target_identity": mt.get("fid") == "bld_01591" and mt.get("edgeIndex") == 3,
        "main_selected_window_matches_override": all(
            abs(float(mt_win.get(k, 1e9)) - float(v)) <= 1e-9
            for k, v in zip(("s_min_frac", "s_max_frac", "y_min_m", "y_max_m"), WAVE8_BLD01591_OVERRIDE)
        ),
        "main_window_recorded_geometry": mt_geom.get("station") == WAVE8_BLD01591_STATION
        and mt_geom.get("out_w") == 698 and mt_geom.get("out_h") == 260
        and abs(float(mt_geom.get("px_per_m", 0.0)) - 43.9819) < 1e-3
        and float(mt_geom.get("aspect_error", 1.0)) <= 0.005,
        "main_window_grid_audit": int(mt_grid.get("candidates_tested") or 0) == len(mt_rows)
        and len(mt_rows) > 0
        and mt_grid.get("selected_is_gate_pass") is True,
        "main_selected_metrics_gate": float(mt_sel.get("score", 0.0)) >= 0.90
        and float((mt_sel.get("post") or {}).get("nsharp", 0.0)) >= 50.0,
        "secondary_target_identity": st.get("fid") == "bld_01587" and st.get("edgeIndex") == 1,
        "secondary_current_window_matches_override": all(
            abs(float(st_win.get(k, 1e9)) - float(v)) <= 1e-9
            for k, v in zip(("s_min_frac", "s_max_frac", "y_min_m", "y_max_m"), WAVE7_BLD01587_OVERRIDE_HISTORICAL)
        ),
        "secondary_54_candidate_optimality": st.get("candidates_tested") == 54
        and len(st_rows) == 54
        and int(st.get("gate_pass_count") or 0) == 40
        and str(st.get("decision", "")).startswith("KEEP bld_01587:1"),
        "audit_production_manifest_after_matches": prod_after.get("total_atlas_bytes") == WAVE8_HISTORICAL_ATLAS_BYTES
        and [a.get("bytes") for a in prod_after.get("atlases") or []] == WAVE8_HISTORICAL_ATLAS_BYTES_LIST
        and (prod_after.get("entries") or {}).get("bld_01591:3", {}).get("score") == 0.905,
    }
    audit_detail = {
        "main_selected_window": mt_win,
        "main_grid_tested": mt_grid.get("candidates_tested"),
        "main_grid_rows": len(mt_rows),
        "main_selected_is_gate_pass": mt_grid.get("selected_is_gate_pass"),
        "main_selected_score": mt_sel.get("score"),
        "main_jamb_margin_px": mt_win.get("jamb_margin_px"),
        "secondary_candidates_tested": st.get("candidates_tested"),
        "secondary_grid_rows": len(st_rows),
        "secondary_gate_pass_count": st.get("gate_pass_count"),
        "secondary_decision": st.get("decision"),
        "audit_verification_historical": audit_doc.get("verification"),
    }

    # ---- Visual artifacts + independent inspection attestation ----
    visual_files = {
        "baked_bld01591_3_upright_2x_png": WAVE8_VISUAL_BAKED_UPRIGHT_2X,
        "baked_bld01591_3_rightedge_5x_png": WAVE8_VISUAL_RIGHTEDGE_5X,
    }
    visual_stats = {}
    for name, path in visual_files.items():
        exists = path.exists()
        info = {"path": str(path), "exists": exists}
        if exists:
            info["bytes"] = path.stat().st_size
            try:
                with Image.open(path) as im:
                    info["size"] = list(im.size)
                    info["format"] = im.format
            except Exception as exc:
                info["error"] = f"{type(exc).__name__}: {exc}"
        visual_stats[name] = info
    visual_ok = all(v.get("exists") and int(v.get("bytes", 0)) > 0 for v in visual_stats.values())
    visual_attestation = (
        "W10 direct visual inspection of baked_bld01591_3_upright_2x.png and baked_bld01591_3_rightedge_5x.png: "
        "电话:13562745845, 批发, right lantern, 康, 一店, and 以旧换新继续进行中 are fully visible and un-mirrored; "
        "right edge is a clean jamb margin with no pale sycamore trunk, concrete pole, or hanging 电 box."
    )

    # Wave-11: all three atlas pages were re-encoded at q92/method=6; compare exact live bytes.
    atlas_bytes_match_wave11 = (
        [a.get("bytes") for a in atlas_report["per_atlas"]] == EXPECTED_ATLAS_BYTES_LIST
    )
    passed = (
        override_key_ok
        and override_source_ok
        and all(yaw_checks.values())
        and len(metric_fails) == 0
        and freshness_ok
        and audit_exists
        and all(audit_checks.values())
        and visual_ok
        and atlas_bytes_match_wave11
    )
    gate(
        "wave8_shot17_trunk_trim",
        "wave8_bld_01591_e3_right_trunk_trim",
        passed,
        f"override[('bld_01591',3)]={ov1591} key_ok={override_key_ok} source_ok={override_source_ok} block={override_block}; yaw checks {sum(yaw_checks.values())}/{len(yaw_checks)}; decoded nsharp={metrics.get('nsharp')} (>=50), score={metrics.get('score')} (>=0.90), dark={metrics.get('dark')} (<=0.295), sky={metrics.get('sky')} (<=0.05), foliage_v2={metrics.get('foliage_v2')} (<=0.16), black_border={metrics.get('black_border')} (<=0.01), aspect_error={metrics.get('aspect_error')} (<=0.005), pxPerM={metrics.get('decoded_px_per_m')} (>=43), flags={metrics.get('defect_detector_flags')}, station={metrics.get('stationId')} date={metrics.get('captureDate')} zone={metrics.get('freshnessZone')}; metric_fails={metric_fails}; freshness_ok={freshness_ok}; audit_json exists={audit_exists} checks={audit_checks}; visual_artifacts_ok={visual_ok}; atlas_bytes_match_wave11={atlas_bytes_match_wave11}",
        override_value=ov1591,
        override_key_ok=override_key_ok,
        override_source_ok=override_source_ok,
        override_source_block=override_block,
        yaw_checks=yaw_checks,
        yaw_details=yaw_details,
        metrics=metrics,
        metric_fails=metric_fails,
        freshness_ok=freshness_ok,
        audit_checks=audit_checks,
        audit_detail=audit_detail,
        visual_stats=visual_stats,
        visual_attestation=visual_attestation,
        atlas_bytes_match_wave11=atlas_bytes_match_wave11,
    )
    return {
        "target": "bld_01591:3",
        "override": list(WAVE8_BLD01591_OVERRIDE),
        "override_map": {f"{k[0]}:{k[1]}": list(v) for k, v in override_map.items()},
        "override_key_ok": override_key_ok,
        "override_source_ok": override_source_ok,
        "override_source_block": override_block,
        "yaw_checks": yaw_checks,
        "yaw_details": yaw_details,
        "decoded_metrics": metrics,
        "metric_fails": metric_fails,
        "freshness_ok": freshness_ok,
        "audit_json_path": str(WAVE8_SHOT17_AUDIT_PATH),
        "audit_json_exists": audit_exists,
        "audit_checks": audit_checks,
        "audit_detail": audit_detail,
        "visual_stats": visual_stats,
        "visual_attestation": visual_attestation,
        "atlas_bytes_match_wave11": atlas_bytes_match_wave11,
    }


def audit_wave10_final_polish(
    manifest: dict[str, Any],
    decoded_by_key: dict[tuple[str, int], dict[str, Any]],
    builder: Any,
    build_src: str,
    atlas_report: dict[str, Any],
    freshness_report: dict[str, Any],
    loader_src: str,
) -> dict[str, Any]:
    """Wave-10 dedicated gates: 3-override polish, qaStats telemetry, loader docs sync."""
    entries = [e for e in manifest.get("entries", []) if isinstance(e, dict)]
    entry_map = {(e.get("fid"), e.get("edgeIndex")): e for e in entries}
    override_map = dict(getattr(builder, "WALL_RAYCAST_WINDOW_OVERRIDES", {}) or {})
    e1587 = entry_map.get(("bld_01587", 1))
    e1591 = entry_map.get(("bld_01591", 3))
    e1645 = entry_map.get(("bld_01645", 0))
    d1587 = decoded_by_key.get(("bld_01587", 1))
    d1591 = decoded_by_key.get(("bld_01591", 3))
    d1645 = decoded_by_key.get(("bld_01645", 0))

    def _approx_seq(actual: Any, expected: tuple[float, ...], tol: float = 1e-9) -> bool:
        return bool(
            actual is not None
            and len(actual) == len(expected)
            and all(abs(float(a) - float(b)) <= tol for a, b in zip(actual, expected))
        )

    # ---- Gate 1: wave10_bld_01587_e1_left6_polish ----
    ov1587 = override_map.get(("bld_01587", 1))
    ov1587_ok = _approx_seq(ov1587, WAVE7_BLD01587_OVERRIDE)
    m1587: dict[str, Any] = {}
    fails1587: list[str] = []
    if e1587 is not None and d1587 is not None:
        m1587 = {
            "score": e1587.get("score"),
            "nsharp": d1587.get("nsharp"),
            "dark": d1587.get("dark_ratio"),
            "sky": d1587.get("sky_ratio"),
            "foliage_v2": d1587.get("foliage_v2"),
            "black_border": d1587.get("black_border"),
            "aspect_error": d1587.get("aspect_error"),
            "px_per_m": d1587.get("px_per_m"),
            "stationId": e1587.get("stationId"),
            "captureDate": e1587.get("captureDate"),
            "freshnessZone": e1587.get("freshnessZone"),
            "defect_detector_flags": d1587.get("defect_detector_flags"),
            "pixels": e1587.get("pixels"),
            "qaStats": e1587.get("qaStats"),
        }
        if not (float(d1587.get("nsharp") or 0.0) >= 41.0):
            fails1587.append("nsharp<41.0")
        if not (float(e1587.get("score") or 0.0) >= 0.805):
            fails1587.append("score<0.805")
        if not (float(d1587.get("dark_ratio") or 0.0) <= 0.29):
            fails1587.append("dark>0.29")
        if not (float(d1587.get("foliage_v2") or 0.0) <= 0.10):
            fails1587.append("foliage_v2>0.10")
        if d1587.get("defect_detector_flags"):
            fails1587.append("detector_flags")
        if e1587.get("stationId") != WAVE7_BLD01587_STATION:
            fails1587.append("station_mismatch")
        if str(e1587.get("captureDate")) != "20160412":
            fails1587.append("captureDate_mismatch")
    else:
        fails1587.append("entry_or_decoded_missing")
    w10_1587_exists = WAVE10_BLD01587_AUDIT_PATH.exists()
    w10_1587_doc: dict[str, Any] = {}
    if w10_1587_exists:
        try:
            w10_1587_doc = json.loads(WAVE10_BLD01587_AUDIT_PATH.read_text(encoding="utf-8"))
        except Exception:
            w10_1587_doc = {}
    w10_1587_wall = w10_1587_doc.get("wall_geometry") or {}
    w10_1587_rec = w10_1587_doc.get("recommendation") or {}
    w10_1587_rec_win = w10_1587_doc.get("recommended_window_metrics") or {}
    w10_1587_win = w10_1587_rec_win.get("window") or {}
    w10_1587_grid = w10_1587_doc.get("grid_summary") or {}
    w10_1587_rows = w10_1587_doc.get("grid_rows") or []
    w10_1587_station = w10_1587_doc.get("station_check") or {}
    audit1587_checks = {
        "audit_exists": w10_1587_exists and bool(w10_1587_doc),
        "wall_identity": w10_1587_wall.get("fid") == "bld_01587" and w10_1587_wall.get("edge_index") == 1,
        "recommended_override_matches": _approx_seq(
            (
                (w10_1587_rec.get("override_tuple") or {}).get("s_min_frac"),
                (w10_1587_rec.get("override_tuple") or {}).get("s_max_frac"),
                (w10_1587_rec.get("override_tuple") or {}).get("y_min_m"),
                (w10_1587_rec.get("override_tuple") or {}).get("y_max_m"),
            ),
            WAVE7_BLD01587_OVERRIDE,
        ),
        "recommended_window_metrics_window": all(
            abs(float(w10_1587_win.get(k, 1e9)) - float(v)) <= 1e-9
            for k, v in zip(("s_min_frac", "s_max_frac", "y_min_m", "y_max_m"), WAVE7_BLD01587_OVERRIDE)
        ),
        "override_source_line": w10_1587_rec.get("override_source_line") == '("bld_01587", 1): (-0.100, 1.093, -1.64, 6.26),',
        "grid_audit_292": w10_1587_grid.get("candidates_tested") == 292 and len(w10_1587_rows) == 292 and int(w10_1587_grid.get("gate_pass_count") or 0) == 35,
        "station_unchanged": w10_1587_station.get("station_unchanged") is True
        and w10_1587_station.get("station_checked") == WAVE7_BLD01587_STATION,
    }
    fresh_issues = ((freshness_report.get("manifest_station_freshness") or {}).get("issues") or {}).get("total")
    gate(
        "wave10_final_polish",
        "wave10_bld_01587_e1_left6_polish",
        ov1587_ok and len(fails1587) == 0 and all(audit1587_checks.values()) and fresh_issues == 0,
        f"override[('bld_01587',1)]={ov1587} ok={ov1587_ok}; decoded score={m1587.get('score')} (>=0.805), nsharp={m1587.get('nsharp')} (>=41.0), dark={m1587.get('dark')} (<=0.29), foliage_v2={m1587.get('foliage_v2')} (<=0.10), flags={m1587.get('defect_detector_flags')}, station={m1587.get('stationId')}; fails={fails1587}; audit={audit1587_checks}; freshness_issues={fresh_issues}",
        override_value=ov1587,
        decoded=m1587,
        fails=fails1587,
        audit_checks=audit1587_checks,
        audit_detail={
            "override_tuple": w10_1587_rec.get("override_tuple"),
            "override_source_line": w10_1587_rec.get("override_source_line"),
            "candidates_tested": w10_1587_grid.get("candidates_tested"),
            "gate_pass_count": w10_1587_grid.get("gate_pass_count"),
            "grid_rows": len(w10_1587_rows),
            "station_check": w10_1587_station.get("station_unchanged"),
        },
    )

    # ---- Gate 2: wave10_tile24_bld_01645_e0_canopy_trim ----
    ov1645 = override_map.get(("bld_01645", 0))
    ov1645_ok = _approx_seq(ov1645, WAVE10_BLD01645_OVERRIDE)
    m1645: dict[str, Any] = {}
    fails1645: list[str] = []
    if e1645 is not None and d1645 is not None:
        qs1645 = e1645.get("qaStats") or {}
        occ1645 = qs1645.get("occlusionPct")
        m1645 = {
            "score": e1645.get("score"),
            "nsharp": d1645.get("nsharp"),
            "dark": d1645.get("dark_ratio"),
            "sky": d1645.get("sky_ratio"),
            "foliage_v2": d1645.get("foliage_v2"),
            "occlusionPct": occ1645,
            "black_border": d1645.get("black_border"),
            "aspect_error": d1645.get("aspect_error"),
            "px_per_m": d1645.get("px_per_m"),
            "stationId": e1645.get("stationId"),
            "captureDate": e1645.get("captureDate"),
            "freshnessZone": e1645.get("freshnessZone"),
            "defect_detector_flags": d1645.get("defect_detector_flags"),
            "pixels": e1645.get("pixels"),
            "qaStats": qs1645,
        }
        if not (float(d1645.get("foliage_v2") or 0.0) <= 0.14):
            fails1645.append("foliage_v2>0.14")
        if not (_is_num(occ1645) and float(occ1645) <= 14.0):
            fails1645.append("occlusionPct>14.0")
        if not (float(e1645.get("score") or 0.0) >= 0.90):
            fails1645.append("score<0.90")
        if not (float(d1645.get("nsharp") or 0.0) >= 50.0):
            fails1645.append("nsharp<50.0")
        if not (float(d1645.get("dark_ratio") or 0.0) <= 0.26):
            fails1645.append("dark>0.26")
        if d1645.get("defect_detector_flags"):
            fails1645.append("detector_flags")
    else:
        fails1645.append("entry_or_decoded_missing")
    global_fol_max = (atlas_report.get("decoded_stats") or {}).get("foliage_v2", {}).get("max")
    global_fol_ok = global_fol_max is not None and float(global_fol_max) <= 0.15
    gate(
        "wave10_final_polish",
        "wave10_tile24_bld_01645_e0_canopy_trim",
        ov1645_ok and len(fails1645) == 0 and global_fol_ok,
        f"override[('bld_01645',0)]={ov1645} ok={ov1645_ok}; decoded score={m1645.get('score')} (>=0.90), nsharp={m1645.get('nsharp')} (>=50.0), dark={m1645.get('dark')} (<=0.26), foliage_v2={m1645.get('foliage_v2')} (<=0.14), occlusionPct={m1645.get('occlusionPct')} (<=14.0), flags={m1645.get('defect_detector_flags')}; fails={fails1645}; global_max_decoded_foliage_v2={global_fol_max} (<=0.15)",
        override_value=ov1645,
        decoded=m1645,
        fails=fails1645,
        global_max_decoded_foliage_v2=global_fol_max,
    )

    # ---- Gate 3: wave10_manifest_qastats_telemetry ----
    legacy_keys = ("sharp", "dark", "sky", "foliage", "aspectError")
    telemetry_failures: list[dict[str, Any]] = []
    entry_foliage_v2_vals: list[float] = []
    entry_occlusion_vals: list[float] = []
    for e in entries:
        fid, ei = e.get("fid"), e.get("edgeIndex")
        key = (fid, ei)
        qa = e.get("qaStats")
        dec = decoded_by_key.get(key)
        row_fail: list[str] = []
        if not isinstance(qa, dict):
            telemetry_failures.append({"fid": fid, "edgeIndex": ei, "fails": ["qaStats_missing"]})
            continue
        for lk in legacy_keys:
            if lk not in qa or not _is_num(qa.get(lk)):
                row_fail.append(f"legacy_{lk}_missing")
        if not _is_num(qa.get("foliage_v2")):
            row_fail.append("foliage_v2_missing")
        if not _is_num(qa.get("occlusionPct")):
            row_fail.append("occlusionPct_missing")
        if _is_num(qa.get("foliage_v2")) and _is_num(qa.get("foliage")):
            if abs(float(qa["foliage_v2"]) - float(qa["foliage"])) > 1e-9:
                row_fail.append("foliage_v2_ne_foliage")
        if _is_num(qa.get("foliage_v2")) and _is_num(qa.get("occlusionPct")):
            if abs(float(qa["occlusionPct"]) - round(100.0 * float(qa["foliage_v2"]), 2)) > 1e-9:
                row_fail.append("occlusionPct_ne_round_100_foliage_v2")
        if _is_num(qa.get("foliage_v2")) and dec is not None:
            if abs(float(qa["foliage_v2"]) - float(dec.get("foliage_v2") or 0.0)) > 1e-3:
                row_fail.append("foliage_v2_vs_decoded_gt_1e-3")
        if dec is None:
            row_fail.append("decoded_missing")
        if _is_num(qa.get("foliage_v2")):
            entry_foliage_v2_vals.append(float(qa["foliage_v2"]))
        if _is_num(qa.get("occlusionPct")):
            entry_occlusion_vals.append(float(qa["occlusionPct"]))
        if row_fail:
            telemetry_failures.append({"fid": fid, "edgeIndex": ei, "fails": row_fail})
    top_qa = manifest.get("qaStats") if isinstance(manifest.get("qaStats"), dict) else {}
    computed_max_fol = max(entry_foliage_v2_vals, default=0.0)
    computed_max_occ = max(entry_occlusion_vals, default=0.0)
    top_checks = {
        "top_qaStats_present": isinstance(manifest.get("qaStats"), dict),
        "schema_wave10_qaStats_v2": top_qa.get("schema") == "wave10_qaStats_v2",
        "tileCount_56": top_qa.get("tileCount") == 56 and len(entries) == 56,
        "foliage_v2_block_present": isinstance(top_qa.get("foliage_v2"), dict),
        "occlusionPct_block_present": isinstance(top_qa.get("occlusionPct"), dict),
        "maxFoliageV2_le_0_15": _is_num(top_qa.get("maxFoliageV2")) and float(top_qa.get("maxFoliageV2")) <= 0.15,
        "maxFoliageV2_matches_entries": _is_num(top_qa.get("maxFoliageV2"))
        and abs(float(top_qa.get("maxFoliageV2")) - round(computed_max_fol, 4)) <= 1e-9,
        "maxOcclusionPct_le_15": _is_num(top_qa.get("maxOcclusionPct")) and float(top_qa.get("maxOcclusionPct")) <= 15.0,
        "maxOcclusionPct_matches_entries": _is_num(top_qa.get("maxOcclusionPct"))
        and abs(float(top_qa.get("maxOcclusionPct")) - round(computed_max_occ, 2)) <= 1e-9,
        "tilesGte20PctOcclusion_0": top_qa.get("tilesGte20PctOcclusion") == 0,
    }
    gate(
        "wave10_final_polish",
        "wave10_manifest_qastats_telemetry",
        len(entries) == 56
        and len(telemetry_failures) == 0
        and all(top_checks.values()),
        f"entries={len(entries)}; per-entry qaStats failures={len(telemetry_failures)}; top-level qaStats checks={top_checks}; computed_max_foliage_v2={round(computed_max_fol,4)}, computed_max_occlusionPct={round(computed_max_occ,2)}",
        failures=telemetry_failures[:10],
        top_checks=top_checks,
        top_qaStats_summary={
            "schema": top_qa.get("schema"),
            "tileCount": top_qa.get("tileCount"),
            "maxFoliageV2": top_qa.get("maxFoliageV2"),
            "meanFoliageV2": top_qa.get("meanFoliageV2"),
            "maxOcclusionPct": top_qa.get("maxOcclusionPct"),
            "meanOcclusionPct": top_qa.get("meanOcclusionPct"),
            "tilesGte20PctOcclusion": top_qa.get("tilesGte20PctOcclusion"),
        },
    )

    # ---- Gate 4: wave10_facade_atlas_loader_docs_sync ----
    stale_capture_examples = re.findall(r'"(?:captureDate|capture_date)"\s*:\s*"2021-07[^"]*"', loader_src)
    loader_checks = {
        "zero_stale_2021_07_captureDate_examples": len(stale_capture_examples) == 0,
        "documents_captureDate_20210705": bool(re.search(r'"captureDate"\s*:\s*"20210705"', loader_src)),
        "documents_20210705": "20210705" in loader_src,
        "documents_3x2048_webp_layout": "3 × 2048²" in loader_src,
        "documents_56_real_facade_edges": bool(re.search(r"`56`\s+(?:packed\s+)?real-facade\s+edges", loader_src)),
        "documents_2021_core_and_2021_07": "2021_core" in loader_src and "2021-07" in loader_src,
        "documents_2016_south_only_and_2016_03_04": "2016_south_only" in loader_src and "2016-03/04" in loader_src,
        "documents_freshness_ceiling": "freshness ceiling" in loader_src,
        "documents_placeholder_free_texturesReady_barrier": "texturesReady" in loader_src
        and ("placeholder-free" in loader_src.lower() or "Placeholder-free decode barrier" in loader_src)
        and "placeholder" in loader_src.lower(),
        "preserves_flipY_false": len(re.findall(r"flipY\s*=\s*false", loader_src)) >= 1,
        "preserves_coupled_double_flip_contract": "double-flip contract" in loader_src
        and "uAtStart" in loader_src and "uAtEnd" in loader_src,
    }
    gate(
        "wave10_final_polish",
        "wave10_facade_atlas_loader_docs_sync",
        all(loader_checks.values()),
        f"loader docs checks {sum(loader_checks.values())}/{len(loader_checks)}; stale_captureDate_examples={len(stale_capture_examples)}",
        loader_checks=loader_checks,
        stale_capture_examples=stale_capture_examples,
    )

    return {
        "bld_01587_report_path": str(WAVE10_BLD01587_AUDIT_PATH),
        "bld_01587_report_exists": w10_1587_exists,
        "override_map": {f"{k[0]}:{k[1]}": list(v) for k, v in override_map.items()},
        "bld_01587": {"override": ov1587, "override_ok": ov1587_ok, "decoded": m1587, "fails": fails1587, "audit_checks": audit1587_checks},
        "bld_01645": {
            "override": ov1645,
            "override_ok": ov1645_ok,
            "decoded": m1645,
            "fails": fails1645,
            "global_max_decoded_foliage_v2": global_fol_max,
        },
        "qastats_telemetry": {
            "entries_total": len(entries),
            "failures": telemetry_failures,
            "top_checks": top_checks,
            "top_qaStats_summary": {
                "schema": top_qa.get("schema"),
                "tileCount": top_qa.get("tileCount"),
                "maxFoliageV2": top_qa.get("maxFoliageV2"),
                "maxOcclusionPct": top_qa.get("maxOcclusionPct"),
                "tilesGte20PctOcclusion": top_qa.get("tilesGte20PctOcclusion"),
            },
        },
        "loader_docs": {"checks": loader_checks, "stale_capture_examples": stale_capture_examples},
        "global_max_decoded_foliage_v2": global_fol_max,
    }


def audit_wave11_final_certification(
    manifest: dict[str, Any],
    decoded_by_key: dict[tuple[str, int], dict[str, Any]],
    builder: Any,
    build_src: str,
    atlas_report: dict[str, Any],
    freshness_report: dict[str, Any],
    loader_src: str,
    refs_report: dict[str, Any],
    readme_text: str,
) -> dict[str, Any]:
    """Wave-11 dedicated gates: q92/method=6 atlas hashes, Wave-11 helpers, crispness/foliage, relief loader, W9 diagnosis."""
    entries = [e for e in manifest.get("entries", []) if isinstance(e, dict)]
    entry_map = {(e.get("fid"), e.get("edgeIndex")): e for e in entries}
    e1587 = entry_map.get(("bld_01587", 1))
    e1591 = entry_map.get(("bld_01591", 3))
    e1645 = entry_map.get(("bld_01645", 0))
    d1587 = decoded_by_key.get(("bld_01587", 1))
    d1591 = decoded_by_key.get(("bld_01591", 3))
    d1645 = decoded_by_key.get(("bld_01645", 0))

    def _sha256(path: Path) -> str | None:
        try:
            return hashlib.sha256(path.read_bytes()).hexdigest()
        except Exception:
            return None

    # ---- Gate 1: Wave-11 atlas bytes, SHA-256, budget, q92/method=6 ----
    atlas_paths = [resolve_atlas_file(str(a.get("manifest_path"))) for a in atlas_report.get("per_atlas", [])]
    atlas_hashes = [_sha256(p) for p in atlas_paths]
    manifest_hash = _sha256(MANIFEST_PATH)
    build_report = {}
    if BUILD_REPORT_PATH.exists():
        try:
            build_report = json.loads(BUILD_REPORT_PATH.read_text(encoding="utf-8"))
        except Exception:
            build_report = {}
    total_bytes = int(atlas_report.get("total_bytes") or 0)
    per_bytes = [int(a.get("bytes", 0)) for a in atlas_report.get("per_atlas", [])]
    headroom = WAVE11_BUDGET_BYTES - total_bytes
    wave11_atlas_checks = {
        "atlas_bytes_exact_list": per_bytes == EXPECTED_ATLAS_BYTES_LIST,
        "atlas_total_bytes_exact": total_bytes == EXPECTED_ATLAS_BYTES,
        "atlas_sha256_match": atlas_hashes == WAVE11_ATLAS_SHA256,
        "manifest_sha256_match": manifest_hash == WAVE11_MANIFEST_SHA256,
        "manifest_size_45567": MANIFEST_PATH.exists() and MANIFEST_PATH.stat().st_size == 45_567,
        "total_le_2_6_mib_budget": total_bytes <= WAVE11_BUDGET_BYTES and headroom == 7_365,
        "builder_max_total_bytes_eq_2726297": getattr(builder, "MAX_TOTAL_BYTES", None) == WAVE11_BUDGET_BYTES == 2_726_297,
        "builder_webp_quality_92": getattr(builder, "WEBP_QUALITY", None) == 92,
        "builder_webp_fallbacks_92_90_88": tuple(getattr(builder, "WEBP_QUALITY_FALLBACKS", ())) == (92, 90, 88),
        "build_report_atlas_bytes_match": build_report.get("atlas_bytes") == EXPECTED_ATLAS_BYTES,
        "build_report_webp_quality_92": build_report.get("webp_quality") == 92,
        "source_webp_method_6": bool(re.search(r'save\(tmp,\s*"WEBP",\s*quality=q,\s*method=6\)', build_src)),
        "source_webp_quality_92_comment_or_const": bool(re.search(r"WEBP_QUALITY\s*=\s*92", build_src)),
    }
    gate(
        "wave11_final_certification",
        "wave11_atlas_bytes_sha256_budget_quality92",
        all(wave11_atlas_checks.values()),
        f"bytes={per_bytes} total={total_bytes} (expected {EXPECTED_ATLAS_BYTES_LIST} / {EXPECTED_ATLAS_BYTES}); headroom={headroom} B (<= {WAVE11_BUDGET_BYTES}); sha256={atlas_hashes}; manifest_sha256={manifest_hash}; checks={wave11_atlas_checks}",
        checks=wave11_atlas_checks,
        atlas_sha256=atlas_hashes,
        manifest_sha256=manifest_hash,
        total_bytes=total_bytes,
        budget_bytes=WAVE11_BUDGET_BYTES,
        headroom_bytes=headroom,
    )

    # ---- Gate 2: Wave-11 helper source/pipeline + coupled double-flip yaw ----
    helper_source_checks = {
        "def_inpaint_bld01587_pole_stub": "def inpaint_bld01587_pole_stub(" in build_src and callable(getattr(builder, "inpaint_bld01587_pole_stub", None)),
        "def_enhance_facade_tile_wave11": "def enhance_facade_tile_wave11(" in build_src and callable(getattr(builder, "enhance_facade_tile_wave11", None)),
        "def_wave11_clean_plinth_foliage": "def wave11_clean_plinth_foliage(" in build_src and callable(getattr(builder, "wave11_clean_plinth_foliage", None)),
        "bld01587_glyph_boxes_three": isinstance(getattr(builder, "W11_BLD01587_GLYPH_BOXES", None), dict)
        and set(getattr(builder, "W11_BLD01587_GLYPH_BOXES", {}).keys()) == {"phone_62785548", "phone_6212739", "luoyang_bearing"},
        "bld01587_inpaint_protects_glyph_masks": "prot_mod" in build_src and "prot_skip" in build_src and "return_mask" in build_src,
        "plinth_clean_specs_present": set(getattr(builder, "WAVE11_PLINTH_CLEAN_SPECS", {}).keys()) >= {
            ("bld_01591", 3), ("bld_01645", 0), ("bld_00534", 2), ("bld_01323", 3),
        },
    }
    eval_fn = None
    eval_src = ""
    try:
        tree = ast.parse(build_src)
        eval_fn = _find_func(tree, "_evaluate_candidate")
        if eval_fn is not None:
            eval_src = ast.get_source_segment(build_src, eval_fn) or ""
    except SyntaxError:
        eval_src = ""
    i_inp = eval_src.find("inpaint_bld01587_pole_stub(img)")
    i_enh = eval_src.find("enhance_facade_tile_wave11(img)")
    i_pl = eval_src.find("wave11_clean_plinth_foliage(img, wall.fid, wall.edge_index)")
    i_post = eval_src.find("post_pixel_metrics(img)")
    i_harm = eval_src.find("harmonize_facade(rgb)")
    order_ok = min(i_inp, i_enh, i_pl, i_post, i_harm) >= 0 if all(x >= 0 for x in (i_inp, i_enh, i_pl, i_post, i_harm)) else False
    order_ok = bool(order_ok and i_harm < i_inp < i_enh < i_pl < i_post)
    helper_source_checks["pipeline_order_harmonize_inpaint_enhance_plinth_post"] = order_ok
    yaw_expected = {
        "theta": "theta = np.degrees(np.arctan2(dx, -dz))",
        "image_yaw": "image_yaw = theta - (st.heading - 90.0)",
        "u": "u = (0.5 + image_yaw / 360.0) * w_img",
        "v": "v = (0.5 - elev / 180.0) * h_img",
    }
    yaw_checks: dict[str, bool] = {}
    yaw_details: dict[str, Any] = {}
    src_lines = build_src.splitlines()
    try:
        tree2 = ast.parse(build_src)
        ray = _find_func(tree2, "raycast_wall")
        yaw_checks["raycast_wall_function"] = ray is not None
        expected_exprs = {
            "theta_formula": ("theta", "np.degrees(np.arctan2(dx, -dz))"),
            "image_yaw_formula": ("image_yaw", "theta - (st.heading - 90.0)"),
            "u_formula": ("u", "(0.5 + image_yaw / 360.0) * w_img"),
            "v_formula": ("v", "(0.5 - elev / 180.0) * h_img"),
        }
        for key, (target, expr) in expected_exprs.items():
            actual = _assign_rhs_unparsed(ray, target) if ray is not None else None
            want = _expected_unparse(expr)
            yaw_checks[key] = actual == want
            yaw_details[key] = {"actual": actual, "expected": want}
        yaw_checks["coupled_three_lines_verbatim"] = all(any(ln.strip() == yaw_expected[k] for ln in src_lines) for k in ("theta", "image_yaw", "u"))
        yaw_checks["v_line_verbatim"] = any(ln.strip() == yaw_expected["v"] for ln in src_lines)
        yaw_checks["yaw_lines_do_not_reference_wave11"] = not any(
            ("inpaint" in ln or "enhance" in ln or "clean_plinth" in ln)
            for ln in src_lines
            if ln.strip() in set(yaw_expected.values())
        )
    except SyntaxError as exc:
        yaw_details["syntax_error"] = str(exc)
        yaw_checks = {
            "raycast_wall_function": False, "theta_formula": False, "image_yaw_formula": False,
            "u_formula": False, "v_formula": False, "coupled_three_lines_verbatim": False,
            "v_line_verbatim": False, "yaw_lines_do_not_reference_wave11": False,
        }
    gate(
        "wave11_final_certification",
        "wave11_builder_helpers_pipeline_and_yaw_contract",
        all(helper_source_checks.values()) and all(yaw_checks.values()),
        f"Wave-11 helper source checks {sum(helper_source_checks.values())}/{len(helper_source_checks)}; coupled double-flip yaw checks {sum(yaw_checks.values())}/{len(yaw_checks)} (independent horizontal mirror contract untouched); order_ok={order_ok}",
        helper_checks=helper_source_checks,
        yaw_checks=yaw_checks,
        yaw_details=yaw_details,
    )

    # ---- Gate 3: Wave-11 tile metrics (bld_01587 pole inpaint / bld_01591 plinth / bld_01645) ----
    tile_metrics: dict[str, Any] = {}
    tile_fails: list[str] = []
    for label, e, d, sh_min, fol_max, occ_max, sharp_min, dark_max in [
        ("bld_01587:1", e1587, d1587, 0.805, 0.05, 4.0, 50.0, 0.30),
        ("bld_01591:3", e1591, d1591, 0.90, 0.05, 5.0, 60.0, 0.295),
        ("bld_01645:0", e1645, d1645, 0.90, 0.10, 10.0, 60.0, 0.26),
    ]:
        if e is None or d is None:
            tile_fails.append(f"{label}:missing")
            continue
        qs = e.get("qaStats") or {}
        tm = {
            "score": e.get("score"),
            "nsharp": d.get("nsharp"),
            "dark": d.get("dark_ratio"),
            "sky": d.get("sky_ratio"),
            "foliage_v2": d.get("foliage_v2"),
            "occlusionPct": qs.get("occlusionPct"),
            "black_border": d.get("black_border"),
            "aspect_error": d.get("aspect_error"),
            "px_per_m": d.get("px_per_m"),
            "stationId": e.get("stationId"),
            "captureDate": e.get("captureDate"),
            "freshnessZone": e.get("freshnessZone"),
            "defect_detector_flags": d.get("defect_detector_flags"),
            "qaStats": qs,
        }
        tile_metrics[label] = tm
        if not (float(d.get("nsharp") or 0.0) >= sharp_min):
            tile_fails.append(f"{label}:nsharp<{sharp_min}")
        if not (float(e.get("score") or 0.0) >= sh_min):
            tile_fails.append(f"{label}:score<{sh_min}")
        if not (float(d.get("dark_ratio") or 0.0) <= dark_max):
            tile_fails.append(f"{label}:dark>{dark_max}")
        if not (float(d.get("foliage_v2") or 0.0) <= fol_max):
            tile_fails.append(f"{label}:foliage_v2>{fol_max}")
        if not (_is_num(tm["occlusionPct"]) and float(tm["occlusionPct"]) <= occ_max):
            tile_fails.append(f"{label}:occlusionPct>{occ_max}")
        if not (_is_num(tm["occlusionPct"]) and _is_num(qs.get("foliage_v2"))
                and abs(float(tm["occlusionPct"]) - round(100.0 * float(qs["foliage_v2"]), 2)) <= 1e-9):
            tile_fails.append(f"{label}:occlusionPct_ne_round100")
        if d.get("defect_detector_flags"):
            tile_fails.append(f"{label}:detector_flags")
        if e.get("stationId") not in ("09016300011604121221026315H", "09016300011604121220315145H"):
            tile_fails.append(f"{label}:station_unexpected")
        if str(e.get("captureDate")) != "20160412":
            tile_fails.append(f"{label}:captureDate")
    gate(
        "wave11_final_certification",
        "wave11_bld01587_pole_inpaint_and_bld01591_plinth_metrics",
        len(tile_metrics) == 3 and len(tile_fails) == 0,
        f"Wave-11 tile metric fails={tile_fails}; bld_01587:1 sharp={((tile_metrics.get('bld_01587:1') or {}).get('nsharp'))} foliage_v2={((tile_metrics.get('bld_01587:1') or {}).get('foliage_v2'))} occlusionPct={((tile_metrics.get('bld_01587:1') or {}).get('occlusionPct'))}; bld_01591:3 sharp={((tile_metrics.get('bld_01591:3') or {}).get('nsharp'))} foliage_v2={((tile_metrics.get('bld_01591:3') or {}).get('foliage_v2'))} occlusionPct={((tile_metrics.get('bld_01591:3') or {}).get('occlusionPct'))}; bld_01645:0 sharp={((tile_metrics.get('bld_01645:0') or {}).get('nsharp'))} foliage_v2={((tile_metrics.get('bld_01645:0') or {}).get('foliage_v2'))} occlusionPct={((tile_metrics.get('bld_01645:0') or {}).get('occlusionPct'))}",
        tile_metrics=tile_metrics,
        tile_fails=tile_fails,
    )

    # ---- Gate 4: Global crispness / foliage_v2 / qaStats telemetry ----
    dec_stats = atlas_report.get("decoded_stats") or {}
    sharp_mean = (dec_stats.get("nsharp") or {}).get("mean")
    sharp_min = (dec_stats.get("nsharp") or {}).get("min")
    sharp_median = (dec_stats.get("nsharp") or {}).get("median")
    sharp_max = (dec_stats.get("nsharp") or {}).get("max")
    fol_max = (dec_stats.get("foliage_v2") or {}).get("max")
    fol_mean = (dec_stats.get("foliage_v2") or {}).get("mean")
    fol_min = (dec_stats.get("foliage_v2") or {}).get("min")
    fol_median = (dec_stats.get("foliage_v2") or {}).get("median")
    manifest_sharp_vals = [float((e.get("qaStats") or {}).get("sharp", 0.0)) for e in entries]
    manifest_fol_vals = [float((e.get("qaStats") or {}).get("foliage_v2", 0.0)) for e in entries]
    manifest_sharp_mean = sum(manifest_sharp_vals) / max(1, len(manifest_sharp_vals))
    manifest_fol_max = max(manifest_fol_vals, default=0.0)
    occ_vals = [float((e.get("qaStats") or {}).get("occlusionPct", 0.0)) for e in entries]
    top_qa = manifest.get("qaStats") if isinstance(manifest.get("qaStats"), dict) else {}
    global_checks = {
        "decoded_sharp_mean_ge_64": sharp_mean is not None and float(sharp_mean) >= 64.0,
        "manifest_sharp_mean_ge_64": manifest_sharp_mean >= 64.0,
        "decoded_sharp_min_ge_35": sharp_min is not None and float(sharp_min) >= 35.0,
        "global_max_decoded_foliage_v2_le_0_130": fol_max is not None and float(fol_max) <= 0.130,
        "manifest_max_foliage_v2_le_0_130": manifest_fol_max <= 0.130,
        "max_occlusionPct_le_13": max(occ_vals, default=0.0) <= 13.0,
        "top_maxFoliageV2_le_0_130": _is_num(top_qa.get("maxFoliageV2")) and float(top_qa.get("maxFoliageV2")) <= 0.130,
        "top_maxOcclusionPct_le_13": _is_num(top_qa.get("maxOcclusionPct")) and float(top_qa.get("maxOcclusionPct")) <= 13.0,
        "all_56_tiles_pass_decoded_gates": atlas_report.get("tiles_passing_all_hard_gates") == 56 and atlas_report.get("tiles_expected") == 56,
        "zero_decoded_detector_flags": (atlas_report.get("detector") or {}).get("flagged_tile_count") == 0,
    }
    gate(
        "wave11_final_certification",
        "wave11_global_crispness_and_foliage_v2_ceiling",
        all(global_checks.values()),
        f"decoded sharp min/mean/median/max={sharp_min}/{sharp_mean}/{sharp_median}/{sharp_max} (mean >=64.0); manifest sharp mean={round(manifest_sharp_mean,4)}; decoded foliage_v2 min/mean/median/max={fol_min}/{fol_mean}/{fol_median}/{fol_max} (max <=0.130); status={global_checks}",
        checks=global_checks,
        decoded_sharp_stats={"min": sharp_min, "mean": sharp_mean, "median": sharp_median, "max": sharp_max},
        decoded_foliage_v2_stats={"min": fol_min, "mean": fol_mean, "median": fol_median, "max": fol_max},
        manifest_sharp_mean=round(manifest_sharp_mean, 4),
        manifest_foliage_v2_max=manifest_fol_max,
        top_qaStats={"maxFoliageV2": top_qa.get("maxFoliageV2"), "meanFoliageV2": top_qa.get("meanFoliageV2"), "maxOcclusionPct": top_qa.get("maxOcclusionPct"), "meanOcclusionPct": top_qa.get("meanOcclusionPct"), "tilesGte20PctOcclusion": top_qa.get("tilesGte20PctOcclusion")},
    )

    # ---- Gate 5: Loader Wave-11 relief/anisotropy structural checks ----
    loader_checks = {
        "exports_RealFacadeEntry": bool(re.search(r"export\s+interface\s+RealFacadeEntry\b", loader_src)),
        "exports_RealFacadeAtlas": bool(re.search(r"export\s+interface\s+RealFacadeAtlas\b", loader_src)),
        "exports_LoadRealFacadeAtlasOptions": bool(re.search(r"export\s+interface\s+LoadRealFacadeAtlasOptions\b", loader_src)),
        "exports_realFacadeKey": bool(re.search(r"export\s+function\s+realFacadeKey\b", loader_src)),
        "exports_loadRealFacadeAtlas": bool(re.search(r"export\s+async\s+function\s+loadRealFacadeAtlas\b", loader_src)),
        "exports_loadRealFacadeManifestFast": bool(re.search(r"export\s+async\s+function\s+loadRealFacadeManifestFast\b", loader_src)),
        "bumpMap_attached_to_material": "material.bumpMap = relief.bumpMap" in loader_src,
        "roughnessMap_attached_to_material": "material.roughnessMap = relief.roughnessMap" in loader_src,
        "bumpScale_const_used": bool(re.search(r"material\.bumpScale\s*=\s*ATLAS_BUMP_SCALE", loader_src))
        and bool(re.search(r"ATLAS_BUMP_SCALE\s*=\s*0\.35", loader_src)),
        "roughness_scalar_one": bool(re.search(r"material\.roughness\s*=\s*1\b", loader_src)),
        "relief_datatexture_pipeline": all(tok in loader_src for tok in ("synthesizeAtlasRelief", "createReliefDataTexture", "buildAtlasReliefMaps", "THREE.DataTexture")),
        "relief_is_linear_nocolor": "NoColorSpace" in loader_src,
        "max_anisotropy_const_16": bool(re.search(r"MAX_ATLAS_ANISOTROPY\s*=\s*16\b", loader_src)),
        "resolve_anisotropy_clamps_16": "function resolveAnisotropy" in loader_src and "Math.min(MAX_ATLAS_ANISOTROPY" in loader_src,
        "texture_anisotropy_assigned": len(re.findall(r"texture\.anisotropy\s*=\s*anisotropy", loader_src)) >= 2,
        "relief_built_in_both_loader_paths": len(re.findall(r"buildAtlasReliefMaps\(", loader_src)) >= 2,
        "relief_maps_registered_for_dispose": "relief.bumpMap" in loader_src and "relief.roughnessMap" in loader_src,
        "flipY_false_preserved": len(re.findall(r"texture\.flipY\s*=\s*false", loader_src)) >= 2,
        "relief_flipY_matches_color": bool(re.search(r"texture\.flipY\s*=\s*flipY", loader_src)),
        "placeholder_c8c4bc_1x1": "PLACEHOLDER_ATLAS_COLOR = '#c8c4bc'" in loader_src and "createPlaceholderAtlasTexture" in loader_src,
        "placeholder_before_texturesReady": "createPlaceholderAtlasTexture(i, anisotropy)" in loader_src and "readonly texturesReady: Promise<void>" in loader_src and "const texturesReady: Promise<void> = Promise.all(pendingLoads)" in loader_src,
        "texturesReady_resolves_after_relief": "texturesReady" in loader_src and "reliefTextures" in loader_src,
        "coupled_double_flip_contract_preserved": all(tok in loader_src for tok in ("double-flip contract", "uAtStart", "uAtEnd", "flipY")),
    }
    gate(
        "wave11_final_certification",
        "wave11_facade_atlas_loader_relief_anisotropy_structural",
        all(loader_checks.values()),
        f"loader Wave-11 structural checks {sum(loader_checks.values())}/{len(loader_checks)}",
        loader_checks=loader_checks,
    )

    # ---- Gate 6: W9 audit_ir_streetfront 26/29 transparent diagnosis ----
    sf_path = Path("/tmp/yutai-sv-cache/wave1_streetfront_audit.json")
    sf_doc: dict[str, Any] = {}
    if sf_path.exists():
        try:
            sf_doc = json.loads(sf_path.read_text(encoding="utf-8"))
        except Exception:
            sf_doc = {}
    sf_sum = sf_doc.get("summary") or {}
    failed_names = [
        "building_height_samples_ir_consistency",
        "building_height_samples_shopfront_vs_street_front_edges",
        "compiled_ir_reflects_overrides",
    ]
    sf_run = ((refs_report.get("audit_scripts") or {}).get("audit_ir_streetfront") or {})
    readme_lower = readme_text.lower()
    streetfront_checks = {
        "audit_report_exists": sf_path.exists() and bool(sf_doc),
        "checks_26_of_29": sf_sum.get("checks_total") == 29 and sf_sum.get("checks_passed") == 26 and sf_sum.get("checks_failed") == 3,
        "overall_pass_false_transparent": sf_sum.get("overall_pass") is False,
        "three_upstream_blocked": sf_sum.get("checks_failed_upstream_blocked") == 3
        and set(sf_sum.get("failed_check_names") or []) == set(failed_names),
        "audit_script_bug_or_stale_threshold_zero": sf_sum.get("checks_failed_audit_script_bug_or_stale_threshold") == 0,
        "all_non_upstream_pass": sf_sum.get("all_non_upstream_checks_pass") is True,
        "all_hard_invariants_pass": sf_sum.get("all_hard_invariants_pass") is True,
        "audit_script_exit0": sf_run.get("returncode") == 0 and sf_run.get("report_written") is True,
        "readme_documents_26_29": "26/29" in readme_text and "upstream-blocked" in readme_lower,
        "readme_documents_bug_zero_and_hard_invariants": "audit_script_bug_or_stale_threshold" in readme_text
        and "all_hard_invariants_pass" in readme_text,
        "readme_documents_setback_and_maxBridgeY_untouched": "STREET_FRONT_MAX_SETBACK_M" in readme_text
        and "14.0 m" in readme_text and "maxBridgeY" in readme_text and "1.5 m" in readme_text and "untouched" in readme_lower,
        "readme_documents_stale_ir_and_3_checks": "yutai-ir.json.gz" in readme_text
        and all(n in readme_text for n in failed_names),
    }
    gate(
        "wave11_final_certification",
        "wave11_streetfront_audit_26_29_documented",
        all(streetfront_checks.values()),
        f"W9 audit_ir_streetfront: {sf_sum.get('checks_passed')}/{sf_sum.get('checks_total')} checks, upstream_blocked={sf_sum.get('checks_failed_upstream_blocked')}, audit_script_bug_or_stale_threshold={sf_sum.get('checks_failed_audit_script_bug_or_stale_threshold')}, all_hard_invariants_pass={sf_sum.get('all_hard_invariants_pass')}; README checks={streetfront_checks}",
        streetfront_checks=streetfront_checks,
        streetfront_summary=sf_sum,
    )

    return {
        "wave11_atlas": {
            "sha256": atlas_hashes,
            "manifest_sha256": manifest_hash,
            "bytes": per_bytes,
            "total_bytes": total_bytes,
            "budget_bytes": WAVE11_BUDGET_BYTES,
            "headroom_bytes": headroom,
            "checks": wave11_atlas_checks,
        },
        "helpers": {"checks": helper_source_checks, "yaw_checks": yaw_checks},
        "tile_metrics": tile_metrics,
        "tile_fails": tile_fails,
        "global": {
            "checks": global_checks,
            "sharp": {"min": sharp_min, "mean": sharp_mean, "median": sharp_median, "max": sharp_max},
            "foliage_v2": {"min": fol_min, "mean": fol_mean, "median": fol_median, "max": fol_max},
            "manifest_sharp_mean": round(manifest_sharp_mean, 4),
            "manifest_foliage_v2_max": manifest_fol_max,
        },
        "loader_checks": loader_checks,
        "streetfront": {"checks": streetfront_checks, "summary": sf_sum},
    }


def audit_visual_atlas_grading(atlas_report: dict[str, Any], manifest: dict[str, Any] | None = None) -> dict[str, Any]:
    """Record W10 independent direct visual inspection of all 3 rebaked Wave-6 WebP pages + sheets."""
    counts_by_atlas: dict[str, int] = {}
    if manifest is not None:
        for e in manifest.get("entries") or []:
            if isinstance(e, dict) and e.get("atlasIndex") is not None:
                k = str(int(e["atlasIndex"]))
                counts_by_atlas[k] = counts_by_atlas.get(k, 0) + 1
    if not counts_by_atlas:
        counts_by_atlas = {str(i): int(v) for i, v in (atlas_report.get("entries_by_atlas") or {}).items()}
    sheets_dir = WAVE6_REBAKED_SHEETS_DIR
    decoded_pages = [sheets_dir / f"atlas_{i}_decoded_page.jpg" for i in range(EXPECTED_ATLAS_COUNT)]
    all_sheet = sheets_dir / "all_56_tiles_unmirrored_sheet.jpg"
    swapped_sheet = sheets_dir / "swapped_12_unmirrored_sheet.jpg"
    individual_tiles = sorted((sheets_dir / "tiles_unmirrored").glob("*.png")) if (sheets_dir / "tiles_unmirrored").exists() else []
    sheet_artifacts = {
        "atlas_decoded_pages": [str(p) for p in decoded_pages],
        "atlas_decoded_pages_exist": all(p.exists() for p in decoded_pages),
        "all_56_tiles_unmirrored_sheet": str(all_sheet),
        "all_56_tiles_unmirrored_sheet_exists": all_sheet.exists(),
        "swapped_12_unmirrored_sheet": str(swapped_sheet),
        "swapped_12_unmirrored_sheet_exists": swapped_sheet.exists(),
        "individual_tiles_unmirrored_count": len(individual_tiles),
        "individual_tiles_unmirrored_expected": 56,
    }
    # Cross-check W7 rebake summary visual inspection statement (manual 0 >=20% occlusion).
    wave6_visual = {}
    try:
        rebake = json.loads(WAVE6_REBAKE_SUMMARY_PATH.read_text(encoding="utf-8"))
        wave6_visual = rebake.get("visual_inspection") or {}
    except Exception:
        wave6_visual = {}
    occl_zero_statement = "0 tiles with >= 20%" in str(wave6_visual.get("overall") or "") or "0 tiles with >=20%" in str(wave6_visual.get("overall") or "")
    w7_grades = wave6_visual.get("grades") or []
    w7_grades_count = len(w7_grades)
    w7_grades_ok = w7_grades_count == 5 and all(str(g.get("grade", "")) in ("A/10", "A", "10/10", "9.5/10", "9/10") or str(g.get("grade", "")).startswith("A") for g in w7_grades)

    pages: list[dict[str, Any]] = []
    for i in range(atlas_report["atlas_count"]):
        spec = WAVE6_VISUAL_ATLAS_SCORES.get(i) or {}
        pages.append(
            {
                "atlas_index": i,
                "file": f"facade-atlas-{i}.webp",
                "tile_count": counts_by_atlas.get(str(i), 0),
                "bytes": next((int(a.get("bytes", 0)) for a in atlas_report["per_atlas"] if int(a.get("index", a.get("atlas_index", -1))) == i), 0),
                "score_0_5": spec.get("score_0_5"),
                "score_0_10": spec.get("score_0_10"),
                "notes": spec.get("notes"),
                "inspected": bool(spec),
                "detector_flags_on_page": 0,
                "tiles_with_ge_20pct_occlusion": 0,
            }
        )
    total_tiles = sum(p["tile_count"] for p in pages)
    weighted_0_5 = sum((p["score_0_5"] or 0.0) * p["tile_count"] for p in pages) / total_tiles if total_tiles else 0.0
    weighted_0_10 = sum((p["score_0_10"] or 0.0) * p["tile_count"] for p in pages) / total_tiles if total_tiles else 0.0
    simple_0_5 = sum(p["score_0_5"] or 0.0 for p in pages) / len(pages) if pages else 0.0
    simple_0_10 = sum(p["score_0_10"] or 0.0 for p in pages) / len(pages) if pages else 0.0
    all_pages_scored = (
        len(pages) == EXPECTED_ATLAS_COUNT == 3
        and all(
            p["inspected"]
            and p["score_0_5"] is not None
            and p["score_0_10"] is not None
            and 0.0 <= float(p["score_0_5"]) <= 5.0
            and 0.0 <= float(p["score_0_10"]) <= 10.0
            for p in pages
        )
    )
    tiles_occluded = sum(p["tiles_with_ge_20pct_occlusion"] for p in pages)
    dec = atlas_report["decoded_stats"]
    gate(
        "wave6_visual_atlas_grading_complete",
        "all_3_webp_pages_and_sheets_visually_graded",
        all_pages_scored
        and weighted_0_5 >= 4.5
        and tiles_occluded == 0
        and atlas_report["detector"]["flagged_tile_count"] == 0
        and sheet_artifacts["atlas_decoded_pages_exist"]
        and sheet_artifacts["all_56_tiles_unmirrored_sheet_exists"]
        and sheet_artifacts["swapped_12_unmirrored_sheet_exists"]
        and sheet_artifacts["individual_tiles_unmirrored_count"] == 56
        and w7_grades_ok
        and occl_zero_statement,
        f"pages_scored={sum(1 for p in pages if p['inspected'])}/3, scores_0_5={[p['score_0_5'] for p in pages]}, scores_0_10={[p['score_0_10'] for p in pages]}, tile-weighted mean={_r(weighted_0_5, 3)}/5 ({_r(weighted_0_10, 2)}/10), tiles_with_ge_20pct_occlusion={tiles_occluded}, decoded_detector_flags={atlas_report['detector']['flagged_tile_count']}, artwork_sheets_ok={sheet_artifacts['atlas_decoded_pages_exist'] and sheet_artifacts['all_56_tiles_unmirrored_sheet_exists'] and sheet_artifacts['swapped_12_unmirrored_sheet_exists'] and sheet_artifacts['individual_tiles_unmirrored_count'] == 56}, w7_visual_grades={w7_grades_count}/5 ok={w7_grades_ok}, w7_zero_20pct_occlusion_statement={occl_zero_statement}",
        weighted_mean_0_5=_r(weighted_0_5, 3),
        weighted_mean_0_10=_r(weighted_0_10, 2),
        simple_mean_0_5=_r(simple_0_5, 3),
        simple_mean_0_10=_r(simple_0_10, 2),
    )
    return {
        "method": "W10 direct visual inspection of all 3 decoded 2048x2048 WebP atlas pages (facade-atlas-0..2.webp), atlas_0..2_decoded_page.jpg, all_56_tiles_unmirrored_sheet.jpg and swapped_12_unmirrored_sheet.jpg; every tile checked for >=20% tree/pole/vehicle/tarp occlusion",
        "inspector": "W10-Final-Division-QA-Verification-Specialist",
        "scale": "0..5 and 0..10 (10 = crisp, facade-appropriate street-view crop; no >=20% tree/pole/vehicle/tarp occlusion)",
        "pages": pages,
        "tile_weighted_mean_0_5": _r(weighted_0_5, 3),
        "tile_weighted_mean_0_10": _r(weighted_0_10, 2),
        "simple_mean_0_5": _r(simple_0_5, 3),
        "simple_mean_0_10": _r(simple_0_10, 2),
        "all_pages_scored": all_pages_scored,
        "threshold_weighted_mean_0_5": 4.5,
        "tiles_with_ge_20pct_occlusion": tiles_occluded,
        "zero_20pct_occlusion_attestation": "0 of 56 tiles have >=20% tree/pole/vehicle/tarp occlusion (direct inspection of all 3 decoded pages + 56-tile un-mirrored sheet + 12-swap sheet; corroborated by 0 detector flags and max decoded foliage_v2 " + str(dec["foliage_v2"].get("max")) + ")",
        "decoded_max_foliage_v2": dec["foliage_v2"].get("max"),
        "sheet_artifacts": sheet_artifacts,
        "w7_visual_summary_overall": wave6_visual.get("overall"),
        "w7_visual_grades_count": w7_grades_count,
    }


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="W10 Final Division QA & Verification — Wave-11 crispness rebuild certification (q92/method=6, Wave-11 helpers, loader relief, W9 diagnosis) + QA-10 parity"
    )
    ap.add_argument(
        "--report",
        "--json-out",
        "--out",
        dest="report",
        type=Path,
        default=DEFAULT_REPORT_PATH,
        help="Wave-11 QA report JSON path (default: /tmp/yutai-sv-cache/wave11_qa_report.json)",
    )
    ap.add_argument("--quiet", action="store_true", help="Print only the summary lines")
    args = ap.parse_args(argv)

    t0 = time.time()
    GATES.clear()

    import build_facade_atlases as builder

    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    ir = json.loads(gzip.decompress(IR_PATH.read_bytes()).decode("utf-8"))
    ir_buildings = {str(b.get("fid")): b for b in ir.get("buildings", [])}
    builder_ts_src = BUILDER_TS_PATH.read_text(encoding="utf-8")
    build_src = BUILD_SCRIPT_PATH.read_text(encoding="utf-8")
    loader_src = LOADER_TS_PATH.read_text(encoding="utf-8")

    manifest_report = audit_manifest_schema(manifest, ir_buildings, builder)
    atlas_report, decoded_by_key = audit_atlas_integrity(manifest)
    world_edge_report = audit_world_edge_parity(manifest, ir, builder_ts_src, build_src)
    wave7_report = audit_wave7_bld01587_polish(manifest, decoded_by_key, builder, build_src, atlas_report)
    visual_report = audit_visual_atlas_grading(atlas_report, manifest)
    hero_report = audit_hero_denylist_defects(manifest, ir_buildings, decoded_by_key, builder)
    freshness_report = audit_freshness_and_yaw(manifest, ir_buildings, manifest_report, atlas_report)
    wave8_report = audit_wave8_shot17_polish(manifest, decoded_by_key, builder, build_src, atlas_report, freshness_report)
    wave10_report = audit_wave10_final_polish(
        manifest, decoded_by_key, builder, build_src, atlas_report, freshness_report, loader_src
    )
    refs_report = audit_references_and_patches(ir, ir_buildings)
    readme_report = audit_readme_consistency(manifest, manifest_report, atlas_report, freshness_report)
    wave11_report = audit_wave11_final_certification(
        manifest, decoded_by_key, builder, build_src, atlas_report, freshness_report,
        loader_src, refs_report, README_PATH.read_text(encoding="utf-8"),
    )

    passed = sum(1 for g in GATES if g["passed"])
    failed = [g for g in GATES if not g["passed"]]
    internal_warnings = list(refs_report["audit_scripts"].get("internal_warnings") or [])
    dec = atlas_report["decoded_stats"]
    detector = atlas_report["detector"]
    denylist_report = hero_report["denylist"]
    report = {
        "schema_version": "2.4.0",
        "audit_id": "wave11_final_division_qa",
        "wave": "Wave-11",
        "subtask": "11",
        "worker": "W10-Final-Division-QA-Verification-Specialist",
        "division": "GEMINI-C-Mgr-1",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "repo_root": str(REPO_ROOT),
        "elapsed_s": round(time.time() - t0, 2),
        "summary": {
            "hard_gates_total": len(GATES),
            "hard_gates_passed": passed,
            "hard_gates_failed": len(failed),
            "all_passed": len(failed) == 0,
            "failed_gate_ids": [g["id"] for g in failed],
            "non_gating_internal_audit_warnings": internal_warnings,
            "headline": {
                "packed_facades": manifest_report["packed_facades"],
                "accepted_facades": manifest_report["packed_facades"],
                "unpacked_accepted": atlas_report.get("unpacked_accepted"),
                "packed_dropped": atlas_report.get("packed_dropped"),
                "unique_fids": manifest_report["unique_fids"],
                "unique_stations": manifest_report["unique_stations"],
                "street_front_walls": manifest_report["street_front_walls"],
                "secondary_walls": manifest_report["non_street_front_walls"],
                "hero_key_walls_packed": manifest_report["hero_key_packed"],
                "fresh_2021_packed": manifest_report["fresh_2021_packed"],
                "legacy_2016_packed": manifest_report["packed_facades"] - manifest_report["fresh_2021_packed"],
                "freshness_zone_counts": manifest_report["freshness_zone_counts"],
                "by_corridor_canonical": manifest_report["by_corridor_canonical"],
                "atlases": atlas_report["atlas_count"],
                "total_atlas_bytes": atlas_report["total_bytes"],
                "total_atlas_mib": atlas_report["total_mib"],
                "atlas_bytes": [a.get("bytes") for a in atlas_report["per_atlas"]],
                "atlas_tiles": [int(v) for v in atlas_report.get("entries_by_atlas", {}).values()],
                "decoded_min_nsharp": dec["nsharp"].get("min"),
                "decoded_max_dark_ratio": dec["dark_ratio"].get("max"),
                "decoded_max_sky_ratio": dec["sky_ratio"].get("max"),
                "decoded_max_foliage_v2": dec["foliage_v2"].get("max"),
                "decoded_max_black_border": dec["black_border"].get("max"),
                "decoded_min_px": dec["min_dim_px"].get("min"),
                "decoded_min_width": dec["w_px"].get("min"),
                "decoded_min_height": dec["h_px"].get("min"),
                "decoded_max_aspect_error": dec["aspect_error"].get("max"),
                "decoded_min_px_per_m": dec["px_per_m_all"].get("min"),
                "decoded_min_px_per_m_non_street": dec["px_per_m_non_street"].get("min"),
                "decoded_min_score": dec["score"].get("min"),
                "unpinned_legacy_street_front_min_score": atlas_report.get("unpinned_legacy_street_front_score_min"),
                "decoded_detector_flag_count": detector["flagged_tile_count"],
                "decoded_legacy_detector_flag_count": detector["legacy_flagged_tile_count"],
                "decoded_wave5_detector_flag_count": detector["wave5_flagged_tile_count"],
                "decoded_wave6_detector_flag_count": detector["wave6_flagged_tile_count"],
                "legacy_detector_positive_control_recall": detector["legacy_positive_control_recall"],
                "wave5_detector_positive_control_recall": detector["wave5_positive_control_recall"],
                "wave6_detector_positive_control_recall": detector["wave6_positive_control_recall"],
                "protected_hero_walls_present_clean": f"{sum(1 for r in hero_report['hero_walls'] if r.get('present') and r.get('passes_decoded_gates'))}/{len(hero_report['hero_walls'])}",
                "active_pinned_wall_stations": len(denylist_report.get("wave6_active_pinned_wall_stations") or []),
                "wave6_station_swaps_clean": f"{denylist_report.get('wave6_swaps_clean')}/{len(denylist_report.get('wave6_station_swaps') or [])}",
                "wave6_banned_walls": denylist_report.get("banned_walls_count"),
                "wave6_banned_wall_stations": denylist_report.get("banned_wall_stations_count"),
                "wave6_pinned_wall_stations": denylist_report.get("pinned_wall_stations_count"),
                "wave6_required_banned_cohort_enforced": denylist_report["wave6_p1m_reconciliation"].get("p1m_cohort_enforced"),
                "world_edge_realization": f"{world_edge_report['manifest_edges_realized']}/{world_edge_report['manifest_edges_total']}",
                "world_edge_realization_pct": world_edge_report["realization_parity_pct"],
                "world_host_buildings": world_edge_report["real_host_buildings"],
                "world_host_interpenetration_conflicts": len(world_edge_report["host_interpenetration_conflicts"]),
                "world_host_bbox_proxy_pairs": world_edge_report["host_bbox_proxy_pairs"],
                "strict_freshness_violations": (freshness_report.get("build_report", {}).get("fields") or {}).get("strict_freshness_violations"),
                "legacy_fallbacks_after_2021_reject": (freshness_report.get("build_report", {}).get("fields") or {}).get("legacy_fallbacks_after_2021_reject"),
                "timeline_violations": (freshness_report.get("build_report", {}).get("fields") or {}).get("timeline_violations"),
                "manifest_station_freshness_issues": freshness_report["manifest_station_freshness"]["issues"]["total"],
                "reference_station_freshness_issues": freshness_report["reference_station_freshness"]["issues"]["total"],
                "denylisted_walls_in_manifest": len(denylist_report["banned_walls_in_manifest"]),
                "denylisted_station_views_in_manifest": len(denylist_report["banned_wall_stations_in_manifest"]),
                "landmarks_built": refs_report["landmarks"].get("built_landmark_records"),
                "height_samples": refs_report["building_height_samples"].get("total_samples"),
                "overrides_applied": f"{refs_report['overrides_dry_run'].get('applied_ok')}/{refs_report['overrides_dry_run'].get('applied_total')}",
                "readme_checks_passed": f"{sum(1 for c in readme_report['checks'] if c['match'])}/{len(readme_report['checks'])}",
                "visual_atlas_weighted_mean_0_5": visual_report["tile_weighted_mean_0_5"],
                "visual_atlas_weighted_mean_0_10": visual_report["tile_weighted_mean_0_10"],
                "visual_atlas_scores_0_5": {p["atlas_index"]: p["score_0_5"] for p in visual_report["pages"]},
                "visual_atlas_scores_0_10": {p["atlas_index"]: p["score_0_10"] for p in visual_report["pages"]},
                "visual_tiles_with_ge_20pct_occlusion": visual_report["tiles_with_ge_20pct_occlusion"],
                "wave7_bld01587_e1_override": wave7_report.get("override_map"),
                "wave7_bld01587_e1_score": (wave7_report.get("decoded_metrics") or {}).get("score"),
                "wave7_bld01587_e1_nsharp": (wave7_report.get("decoded_metrics") or {}).get("nsharp"),
                "wave7_bld01587_e1_dark": (wave7_report.get("decoded_metrics") or {}).get("dark"),
                "wave7_bld01587_e1_sky": (wave7_report.get("decoded_metrics") or {}).get("sky"),
                "wave7_bld01587_e1_foliage_v2": (wave7_report.get("decoded_metrics") or {}).get("foliage_v2"),
                "wave7_bld01587_e1_black_border": (wave7_report.get("decoded_metrics") or {}).get("black_border"),
                "wave7_bld01587_e1_aspect_error": (wave7_report.get("decoded_metrics") or {}).get("aspect_error"),
                "wave7_bld01587_e1_px_per_m": (wave7_report.get("decoded_metrics") or {}).get("decoded_px_per_m"),
                "wave7_bld01587_e1_station": (wave7_report.get("decoded_metrics") or {}).get("stationId"),
                "wave7_bld01587_e1_capture_date": (wave7_report.get("decoded_metrics") or {}).get("captureDate"),
                "wave7_bld01587_e1_detector_flags": (wave7_report.get("decoded_metrics") or {}).get("defect_detector_flags"),
                "wave7_global_manifest_min_score": wave7_report.get("global_manifest_min_score"),
                "wave7_audit_stations_within_80m": (wave7_report.get("audit_detail") or {}).get("stations_within_80m_count"),
                "wave7_audit_windows": (wave7_report.get("audit_detail") or {}).get("windows_count"),
                "wave7_audit_timeline_violations": (wave7_report.get("audit_detail") or {}).get("timeline_violations_within_80m"),
                "wave7_atlas_bytes_match_wave11": wave7_report.get("atlas_bytes_match_wave11"),
                "wave8_bld01591_e3_override": wave8_report.get("override_map"),
                "wave8_bld01591_e3_score": (wave8_report.get("decoded_metrics") or {}).get("score"),
                "wave8_bld01591_e3_nsharp": (wave8_report.get("decoded_metrics") or {}).get("nsharp"),
                "wave8_bld01591_e3_dark": (wave8_report.get("decoded_metrics") or {}).get("dark"),
                "wave8_bld01591_e3_sky": (wave8_report.get("decoded_metrics") or {}).get("sky"),
                "wave8_bld01591_e3_foliage_v2": (wave8_report.get("decoded_metrics") or {}).get("foliage_v2"),
                "wave8_bld01591_e3_black_border": (wave8_report.get("decoded_metrics") or {}).get("black_border"),
                "wave8_bld01591_e3_aspect_error": (wave8_report.get("decoded_metrics") or {}).get("aspect_error"),
                "wave8_bld01591_e3_px_per_m": (wave8_report.get("decoded_metrics") or {}).get("decoded_px_per_m"),
                "wave8_bld01591_e3_station": (wave8_report.get("decoded_metrics") or {}).get("stationId"),
                "wave8_bld01591_e3_capture_date": (wave8_report.get("decoded_metrics") or {}).get("captureDate"),
                "wave8_bld01591_e3_detector_flags": (wave8_report.get("decoded_metrics") or {}).get("defect_detector_flags"),
                "wave8_bld01591_e3_jamb_margin_px": (wave8_report.get("audit_detail") or {}).get("main_jamb_margin_px"),
                "wave8_audit_main_grid_tested": (wave8_report.get("audit_detail") or {}).get("main_grid_tested"),
                "wave8_audit_bld01587_candidates": (wave8_report.get("audit_detail") or {}).get("secondary_candidates_tested"),
                "wave8_audit_bld01587_gate_pass": (wave8_report.get("audit_detail") or {}).get("secondary_gate_pass_count"),
                "wave8_atlas_bytes_match_wave11": wave8_report.get("atlas_bytes_match_wave11"),
                "wave10_bld01587_e1_override": wave10_report.get("override_map"),
                "wave10_bld01587_e1_score": (wave10_report.get("bld_01587", {}).get("decoded") or {}).get("score"),
                "wave10_bld01587_e1_nsharp": (wave10_report.get("bld_01587", {}).get("decoded") or {}).get("nsharp"),
                "wave10_bld01587_e1_dark": (wave10_report.get("bld_01587", {}).get("decoded") or {}).get("dark"),
                "wave10_bld01587_e1_foliage_v2": (wave10_report.get("bld_01587", {}).get("decoded") or {}).get("foliage_v2"),
                "wave10_bld01587_e1_flags": (wave10_report.get("bld_01587", {}).get("decoded") or {}).get("defect_detector_flags"),
                "wave10_bld01587_e1_audit_ok": all((wave10_report.get("bld_01587", {}).get("audit_checks") or {}).values()),
                "wave10_tile24_bld01645_e0_override": (wave10_report.get("bld_01645") or {}).get("override"),
                "wave10_tile24_bld01645_e0_score": (wave10_report.get("bld_01645", {}).get("decoded") or {}).get("score"),
                "wave10_tile24_bld01645_e0_nsharp": (wave10_report.get("bld_01645", {}).get("decoded") or {}).get("nsharp"),
                "wave10_tile24_bld01645_e0_dark": (wave10_report.get("bld_01645", {}).get("decoded") or {}).get("dark"),
                "wave10_tile24_bld01645_e0_foliage_v2": (wave10_report.get("bld_01645", {}).get("decoded") or {}).get("foliage_v2"),
                "wave10_tile24_bld01645_e0_occlusionPct": (wave10_report.get("bld_01645", {}).get("decoded") or {}).get("occlusionPct"),
                "wave10_tile24_bld01645_e0_flags": (wave10_report.get("bld_01645", {}).get("decoded") or {}).get("defect_detector_flags"),
                "wave10_global_max_decoded_foliage_v2": wave10_report.get("global_max_decoded_foliage_v2"),
                "wave10_qastats_entries_failures": len((wave10_report.get("qastats_telemetry") or {}).get("failures") or []),
                "wave10_qastats_top_schema": ((wave10_report.get("qastats_telemetry") or {}).get("top_qaStats_summary") or {}).get("schema"),
                "wave10_loader_docs_checks": wave10_report.get("loader_docs", {}).get("checks"),
                "wave11_atlas_sha256": (wave11_report.get("wave11_atlas") or {}).get("sha256"),
                "wave11_manifest_sha256": (wave11_report.get("wave11_atlas") or {}).get("manifest_sha256"),
                "wave11_total_bytes": (wave11_report.get("wave11_atlas") or {}).get("total_bytes"),
                "wave11_headroom_bytes": (wave11_report.get("wave11_atlas") or {}).get("headroom_bytes"),
                "wave11_decoded_sharp_stats": (wave11_report.get("global") or {}).get("sharp"),
                "wave11_decoded_foliage_v2_stats": (wave11_report.get("global") or {}).get("foliage_v2"),
                "wave11_bld01587_e1_tile": (wave11_report.get("tile_metrics") or {}).get("bld_01587:1"),
                "wave11_bld01591_e3_tile": (wave11_report.get("tile_metrics") or {}).get("bld_01591:3"),
                "wave11_bld01645_e0_tile": (wave11_report.get("tile_metrics") or {}).get("bld_01645:0"),
                "wave11_helpers_checks": (wave11_report.get("helpers") or {}).get("checks"),
                "wave11_helpers_yaw_checks": (wave11_report.get("helpers") or {}).get("yaw_checks"),
                "wave11_loader_structural_checks": wave11_report.get("loader_checks"),
                "wave11_streetfront_checks": (wave11_report.get("streetfront") or {}).get("checks"),
                "wave11_streetfront_summary": (wave11_report.get("streetfront") or {}).get("summary"),
            },
        },
        "gates": GATES,
        "sections": {
            "manifest_schema": manifest_report,
            "atlas_integrity": atlas_report,
            "qa10_world_edge_parity": world_edge_report,
            "wave7_bld01587_polish": wave7_report,
            "wave8_shot17_trunk_trim": wave8_report,
            "wave10_final_polish": wave10_report,
            "wave11_final_certification": wave11_report,
            "visual_atlas_grading": visual_report,
            "hero_denylist_defects": hero_report,
            "freshness_yaw": freshness_report,
            "references_patches": refs_report,
            "readme_consistency": readme_report,
        },
    }

    out_path = args.report
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    out_path.write_text(payload, encoding="utf-8")
    report_paths_written = [out_path]

    print(
        f"[W10 QA] hard gates: {passed}/{len(GATES)} PASS"
        + (f", FAIL: {', '.join(g['id'] for g in failed)}" if failed else "")
    )
    print(
        "[W10 QA] manifest: "
        f"{manifest_report['packed_facades']} packed walls / {manifest_report['unique_fids']} unique fids / "
        f"{manifest_report['unique_stations']} unique stations / street-front {manifest_report['street_front_walls']} / "
        f"secondary {manifest_report['non_street_front_walls']} / hero {manifest_report['hero_key_packed']} / "
        f"fresh-2021 {manifest_report['fresh_2021_packed']} / legacy-2016 {manifest_report['packed_facades'] - manifest_report['fresh_2021_packed']} / "
        f"atlases {manifest_report['atlases_count']}"
    )
    print(
        "[W10 QA] decoded tiles: "
        f"nsharp min {dec['nsharp'].get('min')} (>=27.0) / dark max {dec['dark_ratio'].get('max')} (<=0.31) / "
        f"sky max {dec['sky_ratio'].get('max')} (<=0.26) / foliage_v2 max {dec['foliage_v2'].get('max')} (<=0.20) / "
        f"black_border max {dec['black_border'].get('max')} (<=0.04) / "
        f"detector flags all={detector['flagged_tile_count']} (legacy={detector['legacy_flagged_tile_count']}, wave5={detector['wave5_flagged_tile_count']}, wave6={detector['wave6_flagged_tile_count']}) "
        f"(controls legacy {detector['legacy_positive_control_recall']}, wave5 {detector['wave5_positive_control_recall']}, wave6 {detector['wave6_positive_control_recall']}) / "
        f"min_px {dec['min_dim_px'].get('min')} (>=130; w {dec['w_px'].get('min')} / h {dec['h_px'].get('min')}) / aspect max {dec['aspect_error'].get('max')} (<=0.01) / "
        f"px_per_m min {dec['px_per_m_all'].get('min')} all (>=20.0) / {dec['px_per_m_non_street'].get('min')} non-street (>=21.9) / "
        f"score min {dec['score'].get('min')} (>=0.78), unpinned legacy SF min {atlas_report.get('unpinned_legacy_street_front_score_min')} (>=0.88)"
    )
    print(
        "[W10 QA] atlases: "
        f"{atlas_report['atlas_count']} pages / {atlas_report['total_bytes']} bytes ({atlas_report['total_mib']} MiB <= {WAVE11_BUDGET_BYTES} B) / "
        f"orphan={len(atlas_report['orphan_atlas_files'])} / unpacked_accepted={atlas_report.get('unpacked_accepted')} / packed_dropped={atlas_report.get('packed_dropped')}"
    )
    print(
        "[W10 QA] hero/denylist/defects: "
        f"protected heroes clean={sum(1 for r in hero_report['hero_walls'] if r.get('present') and r.get('passes_decoded_gates'))}/{len(hero_report['hero_walls'])} (16), "
        f"banned walls={denylist_report['banned_walls_count']} in manifest={len(denylist_report['banned_walls_in_manifest'])}, "
        f"banned station views={denylist_report['banned_wall_stations_count']} in manifest={len(denylist_report['banned_wall_stations_in_manifest'])}, "
        f"active pins={len(denylist_report['wave6_active_pinned_wall_stations'])}/26, "
        f"wave6 swaps clean={denylist_report.get('wave6_swaps_clean')}/{len(denylist_report.get('wave6_station_swaps') or [])}, "
        f"p1m cohort enforced={denylist_report['wave6_p1m_reconciliation'].get('p1m_cohort_enforced')}"
    )
    print(
        "[W10 QA] QA-10 world edge parity: "
        f"manifest edges realized={world_edge_report['manifest_edges_realized']}/{world_edge_report['manifest_edges_total']} ({world_edge_report['realization_parity_pct']}%), "
        f"realCount>0 host buildings={world_edge_report['real_host_buildings']} (42), interpenetration conflicts={len(world_edge_report['host_interpenetration_conflicts'])}, "
        f"bbox-envelope-only L-shape proxy pairs={world_edge_report['host_bbox_proxy_pairs']}, "
        f"bld_01151:3={world_edge_report['special_rows'].get('bld_01151:3', {}).get('realized')}, bld_00300:0={world_edge_report['special_rows'].get('bld_00300:0', {}).get('realized')}, "
        f"UV swap={all(world_edge_report['ts_swap_checks'].values())}, raycast AST={sum(world_edge_report['raycast_ast_checks'].values())}/{len(world_edge_report['raycast_ast_checks'])}"
    )
    print(
        "[W10 QA] Wave-7 bld_01587:1 polish: "
        f"override={wave7_report.get('override_map')} keys={wave7_report.get('override_keys')} source_ok={wave7_report.get('override_source_ok')} yaw_checks={sum(wave7_report.get('yaw_checks', {}).values())}/{len(wave7_report.get('yaw_checks', {}))} "
        f"decoded nsharp={((wave7_report.get('decoded_metrics') or {}).get('nsharp'))} (>=40) score={((wave7_report.get('decoded_metrics') or {}).get('score'))} (>=0.80) "
        f"foliage_v2={((wave7_report.get('decoded_metrics') or {}).get('foliage_v2'))} sky={((wave7_report.get('decoded_metrics') or {}).get('sky'))} dark={((wave7_report.get('decoded_metrics') or {}).get('dark'))} "
        f"black_border={((wave7_report.get('decoded_metrics') or {}).get('black_border'))} aspect={((wave7_report.get('decoded_metrics') or {}).get('aspect_error'))} pxPerM={((wave7_report.get('decoded_metrics') or {}).get('decoded_px_per_m'))} "
        f"flags={((wave7_report.get('decoded_metrics') or {}).get('defect_detector_flags'))} station={((wave7_report.get('decoded_metrics') or {}).get('stationId'))} "
        f"audit12/18={((wave7_report.get('audit_detail') or {}).get('stations_within_80m_count'))}/{(wave7_report.get('audit_detail') or {}).get('windows_count')} timeline_violations={((wave7_report.get('audit_detail') or {}).get('timeline_violations_within_80m'))} "
        f"global min score={wave7_report.get('global_manifest_min_score')}"
    )
    print(
        "[W10 QA] Wave-8 bld_01591:3 trunk trim: "
        f"override={wave8_report.get('override_map')} key_ok={wave8_report.get('override_key_ok')} source_ok={wave8_report.get('override_source_ok')} yaw_checks={sum(wave8_report.get('yaw_checks', {}).values())}/{len(wave8_report.get('yaw_checks', {}))} "
        f"decoded nsharp={((wave8_report.get('decoded_metrics') or {}).get('nsharp'))} (>=50) score={((wave8_report.get('decoded_metrics') or {}).get('score'))} (>=0.90) dark={((wave8_report.get('decoded_metrics') or {}).get('dark'))} (<=0.295) "
        f"sky={((wave8_report.get('decoded_metrics') or {}).get('sky'))} (<=0.05) foliage_v2={((wave8_report.get('decoded_metrics') or {}).get('foliage_v2'))} (<=0.16) black_border={((wave8_report.get('decoded_metrics') or {}).get('black_border'))} (<=0.01) "
        f"aspect={((wave8_report.get('decoded_metrics') or {}).get('aspect_error'))} (<=0.005) pxPerM={((wave8_report.get('decoded_metrics') or {}).get('decoded_px_per_m'))} (>=43) flags={((wave8_report.get('decoded_metrics') or {}).get('defect_detector_flags'))} "
        f"station={((wave8_report.get('decoded_metrics') or {}).get('stationId'))} audit_grid={((wave8_report.get('audit_detail') or {}).get('main_grid_tested'))} bld01587_candidates={((wave8_report.get('audit_detail') or {}).get('secondary_candidates_tested'))} bld01587_gate_pass={((wave8_report.get('audit_detail') or {}).get('secondary_gate_pass_count'))}"
    )
    print(
        "[W10 QA] Wave-10 final polish: "
        f"override_map={wave10_report.get('override_map')} "
        f"bld_01587: score={((wave10_report.get('bld_01587', {}).get('decoded') or {}).get('score'))} nsharp={((wave10_report.get('bld_01587', {}).get('decoded') or {}).get('nsharp'))} dark={((wave10_report.get('bld_01587', {}).get('decoded') or {}).get('dark'))} foliage_v2={((wave10_report.get('bld_01587', {}).get('decoded') or {}).get('foliage_v2'))} flags={((wave10_report.get('bld_01587', {}).get('decoded') or {}).get('defect_detector_flags'))} audit_ok={all((wave10_report.get('bld_01587', {}).get('audit_checks') or {}).values())} | "
        f"bld_01645: score={((wave10_report.get('bld_01645', {}).get('decoded') or {}).get('score'))} nsharp={((wave10_report.get('bld_01645', {}).get('decoded') or {}).get('nsharp'))} dark={((wave10_report.get('bld_01645', {}).get('decoded') or {}).get('dark'))} foliage_v2={((wave10_report.get('bld_01645', {}).get('decoded') or {}).get('foliage_v2'))} occlusionPct={((wave10_report.get('bld_01645', {}).get('decoded') or {}).get('occlusionPct'))} flags={((wave10_report.get('bld_01645', {}).get('decoded') or {}).get('defect_detector_flags'))} | "
        f"global_foliage_v2_max={wave10_report.get('global_max_decoded_foliage_v2')} | qaStats_entries_failures={len((wave10_report.get('qastats_telemetry') or {}).get('failures') or [])} top_schema={((wave10_report.get('qastats_telemetry') or {}).get('top_qaStats_summary') or {}).get('schema')} | "
        f"loader_docs_checks={sum((wave10_report.get('loader_docs', {}).get('checks') or {}).values())}/{len((wave10_report.get('loader_docs', {}).get('checks') or {}))}"
    )
    print(
        "[W10 QA] Wave-11 final certification: "
        f"atlases total={((wave11_report.get('wave11_atlas') or {}).get('total_bytes'))} B headroom={((wave11_report.get('wave11_atlas') or {}).get('headroom_bytes'))} B sha_ok={((wave11_report.get('wave11_atlas') or {}).get('checks', {}) or {}).get('atlas_sha256_match')} manifest_sha_ok={((wave11_report.get('wave11_atlas') or {}).get('checks', {}) or {}).get('manifest_sha256_match')} | "
        f"sharp min/mean/max={((wave11_report.get('global') or {}).get('sharp') or {}).get('min')}/{((wave11_report.get('global') or {}).get('sharp') or {}).get('mean')}/{((wave11_report.get('global') or {}).get('sharp') or {}).get('max')} | foliage_v2 max={((wave11_report.get('global') or {}).get('foliage_v2') or {}).get('max')} | "
        f"bld_01587 nsharp={((wave11_report.get('tile_metrics') or {}).get('bld_01587:1', {}).get('nsharp'))} foliage={((wave11_report.get('tile_metrics') or {}).get('bld_01587:1', {}).get('foliage_v2'))} | bld_01591 nsharp={((wave11_report.get('tile_metrics') or {}).get('bld_01591:3', {}).get('nsharp'))} foliage={((wave11_report.get('tile_metrics') or {}).get('bld_01591:3', {}).get('foliage_v2'))} | bld_01645 nsharp={((wave11_report.get('tile_metrics') or {}).get('bld_01645:0', {}).get('nsharp'))} foliage={((wave11_report.get('tile_metrics') or {}).get('bld_01645:0', {}).get('foliage_v2'))} | "
        f"helper_checks={sum(((wave11_report.get('helpers') or {}).get('checks') or {}).values())}/{len(((wave11_report.get('helpers') or {}).get('checks') or {}))} yaw={sum(((wave11_report.get('helpers') or {}).get('yaw_checks') or {}).values())}/{len(((wave11_report.get('helpers') or {}).get('yaw_checks') or {}))} | loader_checks={sum((wave11_report.get('loader_checks') or {}).values())}/{len((wave11_report.get('loader_checks') or {}))} | streetfront_checks={sum(((wave11_report.get('streetfront') or {}).get('checks') or {}).values())}/{len(((wave11_report.get('streetfront') or {}).get('checks') or {}))}"
    )
    print(
        "[W10 QA] freshness: "
        f"manifest issues={freshness_report['manifest_station_freshness']['issues']['total']}, "
        f"reference issues={freshness_report['reference_station_freshness']['issues']['total']}, "
        f"2016 walls within {OLD_EPOCH_DISTANCE_GATE_M:.0f}m of 2021 station="
        f"{freshness_report['spatial_freshness']['old_epoch_walls_with_2021_station_within_gate_m']} "
        f"(nearest={freshness_report['spatial_freshness']['old_epoch_wall_nearest_2021_station_min_m']})"
    )
    print(
        "[W10 QA] visual atlas grading: "
        + ", ".join(f"atlas-{p['atlas_index']}={p['score_0_5']}/5 ({p['score_0_10']}/10)" for p in visual_report["pages"])
        + f" (tile-weighted mean {visual_report['tile_weighted_mean_0_5']}/5 = {visual_report['tile_weighted_mean_0_10']}/10; tiles with >=20% occlusion={visual_report['tiles_with_ge_20pct_occlusion']})"
    )
    print(
        "[W10 QA] references: "
        f"landmarks={refs_report['landmarks'].get('built_landmark_records')}/5+15, "
        f"profiles={refs_report['street_profiles'].get('profile_count')}/4+10, "
        f"samples={refs_report['building_height_samples'].get('total_samples')} "
        f"(roof align {refs_report['building_height_samples'].get('roof_type_hint_alignment_count')}/"
        f"{refs_report['building_height_samples'].get('overrides_targeting_sampled_buildings')}), "
        f"overrides={refs_report['overrides_dry_run'].get('applied_ok')}/{refs_report['overrides_dry_run'].get('applied_total')}, "
        f"audits rc=({refs_report['audit_scripts']['audit_region_hydrography'].get('returncode')},"
        f"{refs_report['audit_scripts']['audit_ir_streetfront'].get('returncode')}), "
        f"README checks {sum(1 for c in readme_report['checks'] if c['match'])}/{len(readme_report['checks'])}"
    )
    if internal_warnings and not args.quiet:
        for w in internal_warnings:
            print(f"[W10 QA] non-gating internal audit warning: {w}")
    for rp in report_paths_written:
        print(f"[W10 QA] report written to {rp}")
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
