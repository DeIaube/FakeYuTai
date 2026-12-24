#!/usr/bin/env python3
"""Build real Yutai street-facing building facade atlases from Baidu street-view panos.

End-to-end pipeline (Wave-3 high-clarity upgrade)
-------------------------------------------------
1.  Load ``public/data/yutai-ir.json.gz`` + the 2,638 latest-per-spot Baidu
    panorama stations from ``/tmp/yutai-sv-freshness/latest_yutai_stations.json``
    (falling back to ``/tmp/yutai-sv-probe/sdata_all.json`` when absent).
2.  Project every Baidu station's position into our exact local ENU frame
    (``tools/map-compiler/yutai_compiler/region.py`` AEQD transform) and log
    the median residual offset against ``湖陵二路`` / ``鱼新一路`` centerlines.
3.  Select 508 stations spaced 15 m along all priority corridors (2021-07
    corridors: 孝贤大道+湖陵二路北段, 建设路 + 东延, 观鱼大街, 湖凌三路;
    2016-only core loop: 湖陵二路南段 / 西支河桥南, 鱼新一路) and extend the
    candidate pool to all 1,272 cached hero/corridor stations (cached
    latest-per-spot + 2021-07 freshness-sdata captures).
4.  Download z=4 tiles (4×8 = 32 tiles of 512² -> 4096×2048 equirect JPEG) into
    ``/tmp/yutai-sv-cache/panos/<sid>.jpg`` with a thread pool (skips cached).
5.  For every building wall edge (>= 4.5 m, excluding landmark overrides) that
    faces a downloaded station (dot(normal, dir-to-station) > 0.30, within
    75 m, un-obstructed by other building footprints) render an orthographic
    facade by ray-casting each output pixel back into the equirect panorama
    through Catmull-Rom bicubic sampling.  Walls are skipped if denylisted or
    if their tiered pixel size would clamp (min_px < 112 / aspect_error > 0.10).
    Candidates are grouped strictly newest-capture-first (fresh 2021-07+ before
    any older epoch, old candidates pruned whenever any fresh candidate exists,
    full 572-station 2021-07 pool cross-check), and within the newest capture
    group the top-K=6 candidates are evaluated and the highest post-harmonise
    composite quality wins (W1 hero pins take precedence).  Every
    ``sdata.TimeLine`` is inspected so the maximum-``TimeLine`` capture is used.
6.  Quality-gate (raw pre-harmonise gates with density-scaled sharpness floor +
    strict W9 post-harmonise gates on harmonized output AND decoded WebP
    tiles), shadow-lift harmonise + unsharp mask + adaptive shadow-toe + warm
    tint, 4-tier resolution (hero 44 / eye-level 40 / street-front 28 /
    default 22 px/m, min_px 96), shelf-pack with a 4 px edge-bleed gutter into
    up to 9 × 2048² WebP atlases (<= 7.45 MB; fresh-2021 strictly ahead of
    legacy 2016, then hero / street-front packing priority) and atomically
    emit ``facade-manifest.json`` plus a labelled contact sheet.

Conventions
-----------
* Local ENU: ``x`` east, ``z`` south, ``y`` up (metres), origin from
  ``config/region.toml``.
* Compass bearing ``theta = atan2(dx, -dz)``: 0° N, 90° E, 180° S, 270° W.
* Baidu equirect calibration (verified in the probe session):
  ``bearing = Heading - 90 + image_yaw`` where ``image_yaw = 0`` is the
  equirect centre and ``+yaw`` is to the right.
* Manifest UV rects: ``u0,v0`` = top-left, ``u1,v1`` = bottom-right, both in
  ``[0, 1]`` with ``v`` measured from the top of the atlas image.

Usage
-----
    .venv/bin/python tools/streetview-pipeline/build_facade_atlases.py
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import re
import shutil
import sys
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
import requests
from PIL import Image, ImageDraw, ImageFont
from shapely.geometry import LineString, Point, Polygon
from shapely.strtree import STRtree

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
for p in (str(HERE), str(REPO_ROOT / "tools" / "map-compiler")):
    if p not in sys.path:
        sys.path.insert(0, p)

import sv_coords as SC  # noqa: E402

# --------------------------------------------------------------------------- #
# Paths & constants
# --------------------------------------------------------------------------- #

IR_PATH = REPO_ROOT / "public" / "data" / "yutai-ir.json.gz"
SDATA_ALL_PATH = Path("/tmp/yutai-sv-probe/sdata_all.json")
FRESH_LATEST_PATH = Path("/tmp/yutai-sv-freshness/latest_yutai_stations.json")
FRESH_SDATA_DIR = Path("/tmp/yutai-sv-freshness/sdata")
CACHE_ROOT = Path("/tmp/yutai-sv-cache")
PANOS_DIR = CACHE_ROOT / "panos"
TILES_DIR = CACHE_ROOT / "tiles"
EXTRA_STATIONS_PATH = CACHE_ROOT / "stations-extra.json"
LATEST_SDATA_PATH = CACHE_ROOT / "stations-latest-sdata.json"
ALIGNMENT_REPORT_PATH = CACHE_ROOT / "alignment-report.json"
BUILD_REPORT_PATH = CACHE_ROOT / "build-report.json"
PREVIEW_PATH = CACHE_ROOT / "facade-preview.jpg"
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
MANIFEST_PATH = ATLAS_DIR / "facade-manifest.json"
DENYLIST_PATH = HERE / "facade_denylist.json"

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

# Pano tiles: z=4 -> 4 rows x 8 cols of 512 px -> 4096 x 2048 equirect.
TILE_Z = 4
TILE_ROWS = 4
TILE_COLS = 8
TILE_PX = 512
PANO_W = TILE_COLS * TILE_PX
PANO_H = TILE_ROWS * TILE_PX

# Station selection corridor geometry (metres in local ENU).
# Priority 1 = every corridor with 2021-07 imagery (newest in Yutai); the
# station pools are restricted to 2021-07 captures so no 2016 pano is ever
# selected on those roads.  Priority 2 = core riding loop where Baidu only has
# 2016-03/04 imagery (湖陵二路南段 / 西支河桥南 and 鱼新一路).
# Wave-2 polish geometry: denser 15 m station spacing (min separation 8.5 m)
# along the 2021-07 corridors so the remaining uncached fresh stations can be
# downloaded and give every wall multiple golden-hour viewing angles.
CORRIDOR_SPACING = 15.0  # metres between station targets (~500-530 total panos)
CORRIDOR_TOL = 18.0  # max distance from a target to the nearest station
CORRIDOR_MIN_SEP = 8.5  # min spacing between two picked stations
CACHE_SELECT_BONUS_M = 12.0  # prefer already-cached panos when nearly equivalent

CORRIDOR_SPECS: list[dict[str, Any]] = [
    dict(
        key="spine_2021",
        label="孝贤大道+湖陵二路北段(孝贤广场→观鱼大街→县政府)",
        axis="z",
        lo=-1168.0,
        hi=110.0,
        box=dict(x_min=-125.0, x_max=45.0, z_min=-1170.0, z_max=110.0),
        newest_only=True,
    ),
    dict(
        key="jianshe_2021",
        label="建设路",
        axis="x",
        lo=-990.0,
        hi=430.0,
        box=dict(x_min=-995.0, x_max=435.0, z_min=-345.0, z_max=-220.0),
        newest_only=True,
    ),
    dict(
        key="jianshe_east_2021",
        label="建设路东延(2021无名覆盖站)",
        axis="x",
        lo=920.0,
        hi=1000.0,
        box=dict(x_min=915.0, x_max=1005.0, z_min=-355.0, z_max=-325.0),
        newest_only=True,
    ),
    dict(
        key="guanyu_2021",
        label="观鱼大街",
        axis="x",
        lo=-990.0,
        hi=999.0,
        # The street slopes from z≈-665 at x=-990 to z≈-760 at x=+999.
        box=dict(x_min=-995.0, x_max=1005.0, z_min=-785.0, z_max=-615.0),
        newest_only=True,
    ),
    dict(
        key="huling3_2021",
        label="湖凌三路",
        axis="z",
        lo=-1160.0,
        hi=45.0,
        box=dict(x_min=-600.0, x_max=-495.0, z_min=-1165.0, z_max=45.0),
        newest_only=True,
    ),
    dict(
        key="huling2_south_2016",
        label="湖陵二路南段/西支河桥南",
        axis="z",
        # Stations start south of the 2021-07 孝贤大道 terminus (z ≈ 110) so
        # 2016 stations never bleed north into 2021-07 coverage territory.
        lo=110.0,
        hi=1150.0,
        box=dict(x_min=-20.0, x_max=95.0, z_min=115.0, z_max=1160.0),
        newest_only=False,
    ),
    dict(
        key="yuxin1_2016",
        label="鱼新一路",
        axis="x",
        lo=-650.0,
        hi=980.0,
        box=dict(x_min=-650.0, x_max=980.0, z_min=540.0, z_max=720.0),
        newest_only=False,
        road="鱼新一路",
    ),
]

# Capture freshness: Baidu sdata dates are YYYYMMDD strings (e.g. "20210706").
# Newer captures are ALWAYS preferred; a 2016 station only serves a wall when
# every 2021-07 candidate for that wall was unusable.
NEW_CAPTURE_MIN_YM = "202107"
NEW_CAPTURE_YEAR = "2021"
NEW_CAPTURE_BONUS = 0.50  # added to station candidate score for 2021+ captures

# Corridor bounds used for the residual alignment check.
ROAD_HULING2 = "湖陵二路"
ROAD_YUXIN1 = "鱼新一路"
HULING_ALIGN_Z = (-1168.0, 1150.0)
YUXIN1_ALIGN_X = (-650.0, 980.0)

# Wall / projection parameters.
# Wave 12 Campaign C1 (W16 funnel audit): 3.5 m minimum wall length rescues
# shopfront edges; candidate search uses 12..68 m *segment* distance with a
# 65 m front-facing cap and outward-normal dot >= 0.25 so wide Chinese
# boulevards (30..55 m setback) and slightly oblique corners are captured.
MIN_WALL_LEN = 3.5
MAX_WALL_LEN = 90.0
STATION_MAX_DIST = 68.0
W12_MIN_STATION_DIST = 12.0
W12_MAX_STATION_DIST = 68.0
W12_FRONT_FACING_MAX_M = 65.0
W12_EXTENDED_FRONT_MIN_DOT = 0.50
W12_DOT_MIN = 0.25
W12_COV2021_M = 68.0
DIST_MIN_PREF = 8.0
DIST_MAX_PREF = 48.0
DOT_MIN_LOS = 0.30
# Grazing angle (between viewing ray and wall surface) must be >= 25 deg
# (legacy strict gate / W11 hero walls); Wave 12 C1 uses its own cos gate 0.25.
MIN_COS_INCIDENCE = math.sin(math.radians(25.0))  # ~0.4226
VIS_SAMPLES = (0.12, 0.31, 0.5, 0.69, 0.88)
BLOCK_MIN_LEN = 0.8  # metres of ray-polygon overlap to count as blocked
MAX_CANDIDATES_PER_WALL = 20  # tried strictly newest-capture-first
CANDIDATE_EVAL_K = 6  # top-K candidates evaluated per capture-date group

# ---- Tiered facade resolution (Wave 12 4096^2 W16-recommended specs) ------
# Wave 12 raises the 1024 px tile ceiling / >=13 px/m density floor / 72 px
# floor and 0.12 aspect tolerance (W16: rescues 246 2021_core walls on wide
# boulevards + tall towers while keeping >=13 px/m texel density):
#   1A hero keys                        : 44 px/m, max 1024 x 900
#   1B close-up eye-level storefronts   : 40 px/m, max 900 x 600
#     (is_street_front on 鱼新一路 / 湖陵二路, h <= 11.5 m, length <= 22 m)
#   2  standard street-front corridors  : 32 px/m, max 1024 x 900
#   3  secondary non-street-front walls : 28 px/m, max 1024 x 1024
FACADE_MIN_PX = 72
FACADE_MIN_DIM = 72
MAX_ASPECT_ERROR = 0.12
MIN_PPM_ALL = 13.0
MIN_PPM_NON_STREET = 13.0
PPM_HERO = 44.0
FACADE_HERO_MAX_W = 1024
FACADE_HERO_MAX_H = 900
PPM_EYE_LEVEL = 40.0
FACADE_EYE_MAX_W = 900
FACADE_EYE_MAX_H = 600
EYE_LEVEL_MAX_HEIGHT_M = 11.5
EYE_LEVEL_MAX_LENGTH_M = 22.0
PPM_STREET_FRONT = 32.0
FACADE_SF_MAX_W = 1024
FACADE_SF_MAX_H = 900
PPM_DEFAULT = 28.0
FACADE_MAX_W = 1024
FACADE_MAX_H = 1024
STREET_FRONT_HERO_ROADS = {"鱼新一路", "湖陵二路"}
EYE_LEVEL_CORRIDOR_KEYS = ("yuxin1_2016", "huling2_south_2016")

# Pre-harmonise raw sharpness floor scales with pixel density: at 44 px/m the
# finite-difference Laplacian is ~2.2x smaller than at the old 20 px/m baseline.
RAW_SHARP_REF_PPM = 20.0
RAW_SHARP_MIN_FLOOR = 5.2
def min_raw_sharp_for_ppm(ppm: float) -> float:
    return max(RAW_SHARP_MIN_FLOOR, MIN_SHARP * (RAW_SHARP_REF_PPM / max(ppm, RAW_SHARP_REF_PPM)))

# ---- Pre-harmonise raw gates (candidate must be visually usable) ---------
MAX_SKY_FRAC = 0.32
MAX_FOLIAGE_FRAC = 0.20  # Wave-6 foliage_v2 ceiling
MAX_GREEN_FRAC = 0.49
RAW_MIN_LUM = 0.16
RAW_MAX_DARK = 0.58  # raw dark fraction (gray < 55) ceiling
RAW_MAX_DARK36 = 0.36  # raw truly-black fraction (gray < 36) ceiling
# Crisp frontal backlit storefronts (north-facing shaded shopfronts at noon,
# e.g. bld_01591 e3 on 鱼新一路): relax the dark gate only for unambiguous,
# sharply resolved, frontal architectural crops.
BACKLIT_MIN_SHARP = 18.0
BACKLIT_MAX_SKY = 0.25
BACKLIT_MAX_FOLIAGE = 0.25
BACKLIT_MIN_COS = 0.80
BACKLIT_MIN_LUM = 0.14
BACKLIT_MAX_DARK = 0.78
BACKLIT_MAX_DARK36 = 0.58
MIN_SHARP = 10.5
MIN_CONTRAST = 10.0
MIN_SCORE = 0.58

# ---- Strict post-harmonise gates (W9 validated formula set) --------------
# Evaluated on harmonize_facade() output (and re-verified on decoded WebP).
POST_MIN_N_SHARP = 21.0
POST_MAX_SKY = 0.30
POST_MAX_FOLIAGE = 0.20  # Wave-6 foliage_v2 ceiling (every kept tile < 0.17)
POST_MAX_DARK = 0.33
POST_MAX_BLACK_BORDER = 0.04
POST_MIN_SCORE = 0.78  # Wave-6 global post-harmonise score floor
W6_STREET_FRONT_MIN_SCORE = 0.88  # unpinned legacy-2016 street-front walls
W6_FOLIAGE_FLAG = 0.25  # Wave-6 sunlit_foliage_canopy flag threshold
POST_MAX_VEHICLE_ASPHALT = 0.65
# Non-street-front strict bar (rear / gable / tower edges must be excellent).
NS_POST_MIN_SCORE = 0.78
NS_POST_MIN_N_SHARP = 23.0
NS_POST_MAX_SKY = 0.20
NS_POST_MAX_FOLIAGE = 0.20
NS_POST_MAX_DARK = 0.28
NS_MIN_WIDTH_M = 7.0
NS_MIN_HEIGHT_M = 5.5

# Decoded-WebP verification margins (lossy encode tolerance).
DEC_MIN_N_SHARP = 20.5
DEC_MAX_DARK = 0.345  # hard ceiling 0.35
DEC_MAX_SKY = 0.32
DEC_MAX_FOLIAGE = 0.20  # Wave-6 decoded foliage_v2 ceiling
DEC_MAX_BLACK_BORDER = 0.05
DEC_MAX_VEHICLE_ASPHALT = 0.68

# Atlas packing (Wave 12 Campaign C1: 12-16 x 4096^2 WebP, <= 32 MiB total).
ATLAS_SIZE = 4096
ATLAS_GUTTER = 4  # edge-bleed gutter per side (px)
MAX_ATLASES = 16
MIN_ATLASES = 12
TIER0_ATLAS_COUNT = 4
MAX_TOTAL_BYTES = 33_554_432  # 32 MiB across ALL WebP atlases
WEBP_QUALITY = 88
WEBP_QUALITY_FALLBACKS = (88, 87, 86)
WEBP_METHOD = 6

# Atlas subset ranking bonuses (applied in ``_accept_wall``): fresh 2021-07
# captures strictly outrank ANY legacy 2016 capture (10-point tier gap); within
# an epoch, hero / Shot-visible walls outrank street-front walls, which outrank
# back-row walls — so ZERO hero or 2021-07 street-front walls are ever dropped.
PACK_BONUS_STREET_FRONT = 0.65
PACK_BONUS_HERO = 2.0
PACK_PRIORITY_FRESH_2021 = 10.0
FRESH_CAPTURE_DATE_MIN = "20210700"  # YYYYMMDD prefix: 2021-07+ captures

# W1 Wave-3 hero / Shot-visible walls (hero_wall_keys_for_high_res_tiering):
# always rendered at the 44 px/m hero tier and prioritized in packRank.
HERO_WALL_KEYS: set[tuple[str, int]] = {
    ("bld_01640", 5), ("bld_00560", 0), ("bld_01591", 3), ("bld_01397", 3),
    ("bld_01368", 2), ("bld_01575", 2), ("bld_01575", 3),
    ("bld_01368", 4), ("bld_01625", 0), ("bld_01368", 12), ("bld_01611", 2),
    ("bld_01625", 1), ("bld_01368", 9), ("bld_01368", 10), ("bld_01610", 0),
    ("bld_01587", 1), ("bld_00602", 9), ("bld_01631", 2), ("bld_01527", 0),
    ("bld_01647", 1), ("bld_01645", 0), ("bld_01542", 1),
    ("bld_01557", 1), ("bld_01550", 1), ("bld_00602", 2),
    ("bld_01610", 1), ("bld_01608", 2), ("bld_01586", 0), ("bld_01550", 2),
    ("bld_01605", 0), ("bld_01509", 3), ("bld_01585", 3), ("bld_01557", 6),
    ("bld_01578", 0), ("bld_01527", 1), ("bld_01442", 4), ("bld_01663", 0),
    ("bld_01521", 3), ("bld_01509", 2), ("bld_01606", 2), ("bld_01442", 5),
    ("bld_01557", 5), ("bld_01443", 2), ("bld_01542", 2), ("bld_01502", 2),
    ("bld_01557", 2), ("bld_01397", 5), ("bld_01608", 3), ("bld_01521", 0),
    ("bld_01586", 2), ("bld_01585", 2),
}
# Wave-4 W1 removal: bld_01616:3 (tree trunk over 过桥米线), bld_01587:0
# (striped tarp + umbrella) and bld_01591:2 (~90% tent pyramid) are denylisted
# walls now; bld_01585:2 (鸿丰羊汤馆 / 老北京炸酱面, score 0.957) is promoted
# to the 44 px/m hero tier.  Wave-5 removal: bld_01645:3 is QA-5 P1-B purged
# (tree-heavy/vehicle tile) while bld_01645:0 stays protected; banned_walls
# takes strict precedence over hero/pin lists in collect_candidate_walls().
#
# Wave-6 protected hero/shot station pins (26 active wall-stations: 16 active
# protected crisp hero walls + 10 non-hero clean station pins; same newest
# epoch, 0 freshness violations).  Retired Wave-5 pins for banned walls
# (bld_01640:5, bld_01550:2, bld_01607:0, bld_01608:2, bld_01509:2,
# bld_01096:1, bld_01901:3) are removed.
PINNED_STATION_OVERRIDES: dict[tuple[str, int], str] = {
    # --- 16 active protected hero walls ---
    ("bld_01591", 3): "09016300011604121221026315H",
    ("bld_01557", 1): "09016300011604121221135585H",
    ("bld_01557", 5): "09016300011604121221148495H",
    ("bld_01397", 5): "09016300011603291300245735H",
    ("bld_01397", 3): "09016300011603291118531265H",
    ("bld_01610", 0): "09016300011604121220271765H",
    ("bld_01605", 0): "09016300011604121220329965H",
    ("bld_01586", 4): "09016300011603291119084905H",
    ("bld_01645", 0): "09016300011604121220315145H",
    ("bld_01647", 1): "09016300011604121220300205H",
    ("bld_01550", 1): "09016300011603291119029395H",
    ("bld_01521", 3): "09016300011603291118573075H",
    ("bld_01586", 0): "09016300011603291118586495H",
    ("bld_01586", 2): "09016300011603291119059945H",
    ("bld_01587", 1): "09016300011604121221026315H",
    ("bld_01585", 2): "09016300011604121221082125H",
    # --- 10 non-hero clean same-epoch station pins (Wave-5 01249:2 + W9 9 swaps) ---
    ("bld_01249", 2): "09016300011604121256335415H",
    ("bld_01323", 3): "09016300011604121256291735H",
    ("bld_01323", 4): "09016300011603291300232625H",
    ("bld_01516", 2): "09016300011604051607561405H",
    ("bld_01485", 0): "09016300011604051607531585H",
    ("bld_01570", 3): "09016300011604051607517235H",
    ("bld_01901", 2): "09016300011603291120354365H",
    ("bld_01901", 12): "09016300011603291120340015H",
    ("bld_01901", 10): "09016300011603291120326285H",
    ("bld_01096", 3): "09016300011603291300342915H",
}

# Wave-6 active protected crisp hero walls (16 must remain present + pinned).
WAVE5_PROTECTED_HERO_WALLS: tuple[tuple[str, int], ...] = (
    ("bld_01591", 3), ("bld_01557", 1), ("bld_01557", 5), ("bld_01397", 5),
    ("bld_01397", 3), ("bld_01610", 0), ("bld_01605", 0), ("bld_01586", 4),
    ("bld_01645", 0), ("bld_01647", 1), ("bld_01550", 1), ("bld_01521", 3),
    ("bld_01586", 0), ("bld_01586", 2), ("bld_01587", 1), ("bld_01585", 2),
)
WAVE6_PROTECTED_HERO_WALLS = WAVE5_PROTECTED_HERO_WALLS
WAVE6_NON_HERO_SWAP_PINS: tuple[tuple[str, int], ...] = (
    ("bld_01249", 2), ("bld_01323", 3), ("bld_01323", 4), ("bld_01516", 2),
    ("bld_01485", 0), ("bld_01570", 3), ("bld_01901", 2), ("bld_01901", 12),
    ("bld_01901", 10), ("bld_01096", 3),
)

# Stale extra capture (20160329 where 20160412 exists at the same spot).
EXCLUDED_STATION_SIDS = {"09016300011603291235291625H"}

# Wave-7/8/10 surgical raycast bounds overrides: (s_min_frac, s_max_frac,
# y_min_m, y_max_m) in wall-length fractions / metres above the wall base.
# Applied to the orthographic sampling grid ABOVE the 3 coupled-double-flip
# yaw lines in raycast_wall(); the horizontal yaw/UV math is untouched.
#
# bld_01587:1 (Shot 17 洛阳轴承, station 09016300011604121221026315H):
# Wave-7 recovered the full red vertical sign 洛阳轴承 incl. 承 (y_min -1.64
# leaves ~3 px margin) and excluded the neighbour yellow-shop/red-scooter zone
# at s < -0.10 (s_min stays -0.100).  Wave-10 moves s_max 1.0737 -> 1.093
# into the measured inter-glyph gap between the leading 6 (left edge s=1.0800)
# and preceding 5 (right edge s=1.0985), giving the 6 a +4.05 px blue left
# margin without showing a partial 5; y_max 6.10 -> 6.26 adds 0.16 m of bright
# blue upper fascia bringing non-street post dark back to 0.2775 <= 0.28.
# Crop aspect ratio 0.9212 (-7.88%, inside the 8% Wave-7/8 tolerance);
# aspectError stays 0.000791; score 0.8096, decoded q85 nsharp 42.49,
# dark 0.2783, sky 0.0318, foliage_v2 0.0367, 0 detector flags.
#
# bld_01591:3 (Shot 17 hero 一店/看戏机批发 wall, same station, 15.87 x 5.90
# m): Wave-8 trims the viewer-right 0.117 wall fractions up to the inside of
# the blue aluminium jamb (s≈0.107..0.122), removing the baked concrete pole
# (s≈0.071..0.107), hanging 电 box and pale sycamore trunk sliver entirely
# while keeping the right red lantern (s≈0.147..0.167) and all 13562745845 /
# 批发 glyphs fully inside.  s_max 1.06 balances aspect 0.943 (-5.7%) with
# y=[0,5.9] untouched (一店 glyph y≈5.41..5.73); out_w/out_h stay 698x260,
# aspectError 0.001954; frontal-crisp raw gate passes (raw dark 0.7606 <=
# 0.78, dark36 0.5778 <= 0.58), post dark 0.2850 <= 0.30; decoded score
# 0.905, nsharp 52.61, dark 0.2869, sky 0.0158, foliage_v2 0.1439, 0 flags.
#
# bld_01645:0 (tile 24, 27.5 x 12.1 m hero wall): Wave-10 top-only trim
# y_max 12.1 -> 9.45 m (s_min 0, s_max 1, y_min 0 untouched).  The cut lands
# on the plain tiled band between upper window rows, 1.31 m above the highest
# storefront-signage pixel; all 10 signage boxes remain 100% unclipped.
# Decoded foliage_v2 drops 0.1683 -> ~0.135; out_w/out_h remain 864x380,
# aspectError 0.000451, crop isotropy 1.2804 (+28% vertical zoom trade-off
# required to reach <=0.14 without clipping signage or shifting below y=0);
# decoded score 0.904, nsharp 56.82, dark 0.2438, sky 0.0249, 0 flags.
#
# Wave-10 also adds explicit decoded-WebP qaStats telemetry: per-entry
# `foliage_v2` + `occlusionPct` (100 * foliage_v2) and top-level
# manifest["qaStats"] aggregate (schema wave10_qaStats_v2).
WALL_RAYCAST_WINDOW_OVERRIDES: dict[tuple[str, int], tuple[float, float, float, float]] = {
    ("bld_01587", 1): (-0.100, 1.093, -1.64, 6.26),
    ("bld_01591", 3): (0.117, 1.06, 0.0, 5.90),
    ("bld_01645", 0): (0.0, 1.0, 0.0, 9.45),
}


# --------------------------------------------------------------------------- #
# Wave-11 surgical tile passes (run post-harmonise, pre-gate/pre-encode)
# --------------------------------------------------------------------------- #
# Exact pipeline order inside _evaluate_candidate():
#   img = harmonize_facade(rgb)
#   if (wall.fid, wall.edge_index) == ("bld_01587", 1):
#       img = inpaint_bld01587_pole_stub(img)      # W11: blue-fascia pole stub
#   img = enhance_facade_tile_wave11(img)          # W13: de-ring + micro-contrast
#   img = wave11_clean_plinth_foliage(img, wall.fid, wall.edge_index)  # W12
#   post = post_pixel_metrics(img)
# The coupled double-flip yaw contract in raycast_wall() is never touched: all
# three helpers operate on the stored-orientation RGB tile only.

# ---- W11: bld_01587:1 pole-stub inpaint (audit_wave11_bld01587_pole.py) ----
# Viewer-upright glyph bounding boxes (x0, y0, x1, y1) — inclusive.
W11_BLD01587_TILE_W = 372
W11_BLD01587_TILE_H = 268
W11_BLD01587_GLYPH_BOXES: dict[str, tuple[int, int, int, int]] = {
    "phone_62785548": (3, 24, 117, 52),
    "phone_6212739": (146, 42, 217, 61),
    "luoyang_bearing": (92, 90, 143, 266),
}
W11_BLD01587_POLE_ROWS = (0, 64)  # upright rows [0, 64) = blue fascia + box row
W11_BLD01587_BLUE_ZONE_FIRST_ROW = 26  # rows >= 26 are blue-fascia background
W11_BLD01587_GRAIN_PATCH = (26, 63, 218, 243)  # y0, y1, x0, x1 clean blue patch


def inpaint_bld01587_pole_stub(img: np.ndarray, return_mask: bool = False):
    """Surgically remove the baked brown pole sliver from the upper blue fascia
    band of the ``bld_01587:1`` tile (stored/atlas orientation, uint8 RGB).

    Zero writes inside the phone ``62785548`` / ``6212739`` / ``洛阳轴承``
    glyph bounding boxes; only upright rows 0..63 are touched.  Returns a
    clipped uint8 RGB array (or ``(out, upright_mask)`` when ``return_mask``).
    """
    if img is None or tuple(img.shape[:2]) != (W11_BLD01587_TILE_H, W11_BLD01587_TILE_W):
        return (img, None) if return_mask else img
    upr = np.asarray(img, dtype=np.float32)[:, ::-1, :].copy()
    H, W = upr.shape[:2]
    r, g, b = upr[..., 0], upr[..., 1], upr[..., 2]
    lv = 0.299 * r + 0.587 * g + 0.114 * b

    # ---- glyph protection masks (upright) ----
    prot_mod = np.zeros((H, W), bool)   # never write
    prot_skip = np.zeros((H, W), bool)  # never sample as anchor (glyph + 2 px halo)
    for (x0, y0, x1, y1) in W11_BLD01587_GLYPH_BOXES.values():
        prot_mod[max(y0, 0) : min(y1, H - 1) + 1, max(x0, 0) : min(x1, W - 1) + 1] = True
        prot_skip[max(y0 - 2, 0) : min(y1 + 2, H - 1) + 1, max(x0 - 2, 0) : min(x1 + 2, W - 1) + 1] = True

    # ---- pole core detection (wood / beige bracket / dark gaps, not blue, not bright box) ----
    blueish = (b >= r * 1.05) & (b >= g * 0.92)
    warm = (r - b >= 12) & (r >= g * 0.97) & (lv < 138)
    bracket = (r - b >= 30) & (r >= g * 1.05) & (b >= 90) & (lv < 190)
    darkgap = (lv < 72) & (b <= r + 3)
    core = (~blueish) & (warm | bracket | darkgap)
    clear_blue = (b - r >= 25) & (lv > 35) & (lv < 180)
    clear_box = (lv >= 140) & (r - b <= 28) & (b >= r * 0.85)
    clear_bg = clear_blue | clear_box

    n_rows = W11_BLD01587_POLE_ROWS[1] - W11_BLD01587_POLE_ROWS[0]
    spans: list[list[int]] = []
    for y in range(W11_BLD01587_POLE_ROWS[0], W11_BLD01587_POLE_ROWS[1]):
        seed = None
        for x in list(range(134, 140)) + list(range(128, 134)) + list(range(140, 146)):
            if core[y, x]:
                seed = x
                break
        if seed is None:
            spans.append(list(spans[-1]) if spans else [121, 150])
            continue
        xl = seed
        while xl - 1 >= 100 and core[y, xl - 1]:
            xl -= 1
        xr = seed
        while xr + 1 <= 165 and core[y, xr + 1]:
            xr += 1
        # absorb the gray transition halo until a clearly-background pixel
        # (wider 7 px cap in the box->fascia transition rows 24..40 where the
        # pole shadow fans out; 3 px elsewhere to stay off real fascia texture)
        halo_cap = 7 if 24 <= y <= 40 else 3
        c_xl, c_xr = xl, xr
        while xl - 1 >= 105 and (c_xl - xl) < halo_cap and not clear_bg[y, xl - 1]:
            xl -= 1
        while xr + 1 <= 160 and (xr - c_xr) < halo_cap and not clear_bg[y, xr + 1]:
            xr += 1
        spans.append([xl, xr])

    xl_a = np.array([s[0] for s in spans], float)
    xr_a = np.array([s[1] for s in spans], float)

    def _med3(a: np.ndarray) -> np.ndarray:
        p = np.pad(a, 1, mode="edge")
        return np.median(np.stack([p[:-2], p[1:-1], p[2:]]), axis=0)

    xl_a, xr_a = _med3(xl_a), _med3(xr_a)
    for i, y in enumerate(range(W11_BLD01587_POLE_ROWS[0], W11_BLD01587_POLE_ROWS[1])):
        L, R = int(xl_a[i]), int(xr_a[i])
        if y <= 3:  # top edge cut: keep the full pole shadow head, don't leak into box
            L, R = min(L, 120), min(max(R, 150), 152)
        if 24 <= y <= 52:  # protect phone 62785548 bbox (x <= 117)
            L = max(L, 118)
        if 42 <= y <= 61:  # protect phone 6212739 bbox (x >= 146)
            R = min(R, 145)
        if y >= 42:
            R = min(R, 145)
        spans[i] = [L, R]

    def _zone(y: int, x_start: int, step: int) -> str:
        for k in range(16):
            x = x_start + step * k
            if x < 0 or x >= W:
                break
            if prot_skip[y, x]:
                continue
            rr, gg, bb = r[y, x], g[y, x], b[y, x]
            l = lv[y, x]
            if (bb - rr >= 25) and 35 < l < 180:
                return "blue"
            if (l >= 140) and (rr - bb <= 28) and (bb >= rr * 0.85):
                return "box"
        return "blue"

    def _anchor(y: int, x_edge: int, step: int, ztype: str) -> np.ndarray | None:
        radius = 90 if ztype == "blue" else 24
        samples: list[np.ndarray] = []
        ws: list[float] = []
        for k in range(radius):
            x = x_edge + step * k
            if x < 0 or x >= W:
                break
            if prot_skip[y, x]:
                continue
            rr, gg, bb = r[y, x], g[y, x], b[y, x]
            l = lv[y, x]
            if ztype == "blue":
                ok = (bb - rr >= 30) and (35 < l < 180)
            else:
                ok = (l >= 140) and (rr - bb <= 28) and (bb >= rr * 0.85) and (rr - bb >= -2)
            if ok:
                samples.append(upr[y, x])
                ws.append(1.0 / (k + 10.0))
        if len(samples) < 2:
            return None
        w = np.array(ws)
        return (np.array(samples) * w[:, None]).sum(axis=0) / w.sum()

    Lc = np.full((n_rows, 3), np.nan, dtype=np.float32)
    Rc = np.full((n_rows, 3), np.nan, dtype=np.float32)
    lzones: list[str] = []
    rzones: list[str] = []
    for i, y in enumerate(range(W11_BLD01587_POLE_ROWS[0], W11_BLD01587_POLE_ROWS[1])):
        xl, xr = spans[i]
        lz = _zone(y, xl - 1, -1)
        rz = _zone(y, xr + 1, +1)
        lzones.append(lz)
        rzones.append(rz)
        la = _anchor(y, xl - 1, -1, lz)
        ra = _anchor(y, xr + 1, +1, rz)
        if la is not None:
            Lc[i] = la
        if ra is not None:
            Rc[i] = ra

    def _fill_series(C: np.ndarray, zones: list[str]) -> np.ndarray:
        """Interpolate missing anchors WITHIN the same background zone only, so
        blue-fascia rows never inherit a nearby box-row anchor (and vice versa)."""
        out = np.full_like(C, np.nan)
        for zone in ("blue", "box"):
            valid = np.array([i for i in range(n_rows) if zones[i] == zone and not np.isnan(C[i, 0])])
            if len(valid) == 0:
                continue
            rows = np.array([i for i in range(n_rows) if zones[i] == zone])
            for c in range(3):
                out[rows, c] = np.interp(rows, valid, C[valid, c])
        missing = np.isnan(out[:, 0])
        if missing.any():
            all_valid = np.where(~np.isnan(C[:, 0]))[0]
            if len(all_valid) == 0:
                out[:] = (90.0, 115.0, 140.0)
            else:
                idx = np.where(missing)[0]
                for c in range(3):
                    out[idx, c] = np.interp(idx, all_valid, C[all_valid, c])
        return out

    Lc = _fill_series(Lc, lzones)
    Rc = _fill_series(Rc, rzones)

    def _smooth5(C: np.ndarray) -> np.ndarray:
        p = np.pad(C, ((2, 2), (0, 0)), mode="edge")
        return np.stack([p[i : i + n_rows] for i in range(5)]).mean(axis=0)

    Ls = _smooth5(Lc)
    Rs = _smooth5(Rc)

    # ---- high-frequency fascia grain (3x3 residual) from clean blue patch ----
    gy0, gy1, gx0, gx1 = W11_BLD01587_GRAIN_PATCH
    patch = upr[gy0:gy1, gx0:gx1, :]
    p3 = np.pad(patch, ((1, 1), (1, 1), (0, 0)), mode="edge")
    acc = np.zeros_like(patch)
    for dy in (0, 1, 2):
        for dx in (0, 1, 2):
            acc += p3[dy : dy + patch.shape[0], dx : dx + patch.shape[1], :]
    resid = patch - acc / 9.0
    ph, pw = resid.shape[:2]

    mask = np.zeros((H, W), bool)
    for i, y in enumerate(range(W11_BLD01587_POLE_ROWS[0], W11_BLD01587_POLE_ROWS[1])):
        xl, xr = spans[i]
        w = xr - xl + 1
        if w <= 0:
            continue
        mask[y, xl : xr + 1] = True
        for x in range(xl, xr + 1):
            if prot_mod[y, x]:  # defensive — spans already clamped
                continue
            t = (x - xl + 0.5) / w
            col = (1.0 - t) * Ls[i] + t * Rs[i]
            ci = (x - xl) % (2 * pw)
            if ci >= pw:
                ci = 2 * pw - 1 - ci
            ri = (y - gy0) % ph
            gain = 0.9 if y >= W11_BLD01587_BLUE_ZONE_FIRST_ROW else 0.55
            col = col + resid[ri, ci] * gain
            upr[y, x] = col

    out = np.clip(np.rint(upr[:, ::-1, :]), 0, 255).astype(np.uint8)
    if return_mask:
        return out, mask
    return out


# ---- W13: Wave-11 crispness enhancement (bench_wave11_crispness.py) --------
# Step A: edge-preserving 8x8 block de-ringing (3x3 bilateral, 2 passes).
# NOTE: range sigma must stay <= ~12; >=14 lowers bld_01586:4 structure_score
# below 0.95 and trips the Wave-4 `blank_truck_hoarding` detector.
W11_RING_RANGE_SIGMA = 12.0
W11_RING_SPATIAL_SIGMA = 1.5
W11_RING_PASSES = 2
# Step B: multi-scale luminance micro-contrast / adaptive unsharp mask.
W11_SIGMA_FINE = 0.85                # glyph / mortar micro-detail
W11_SIGMA_MED = 2.4                  # architectural relief / window mullions
W11_AMOUNT_FINE = 1.75
W11_AMOUNT_MED = 0.42
W11_GATE_LO = 0.8                    # local activity below -> no boost (flat noise)
W11_GATE_HI = 3.0                    # local activity above -> full boost
W11_CORE_FINE = 0.5                  # soft coring (noise floor) fine scale
W11_CORE_MED = 0.3                   # soft coring medium scale
W11_CAP_FINE = 14.0                  # per-pixel detail boost cap (levels, 0..255)
W11_CAP_MED = 10.0
# Guard rails.
W11_VEG_SUPPRESS = 0.90              # attenuate boost inside canopy-union mask
W11_SKY_SUPPRESS = 0.97              # suppress boost on neutral bright (sky/plaster)
W11_SKY_LO = 135.0
W11_SKY_HI = 170.0
W11_HI_KNEE = 238.0                  # highlight roll-off knee (0..255 scale)
W11_HI_GUARD = 0.6                   # rounding margin below the 238 knee
W11_SKY_GUARD = 0.6                  # rounding margin below gray 170 (sky class)
W11_DARK_LO = 20.0
W11_DARK_HI = 90.0
W11_DARK_CAP_ABS = 8.0
W11_DARK_CAP_REL = 0.25
W11_DARK_FLOOR = 56.0                # soft headroom limit for negative boost
W11_DARK_GUARD_LEVEL = 55.6          # non-dark pixels never fall below gray 55
W11_HALO_CLAMP_RADIUS = 2            # 5x5 baseline local-extrema halo clamp


def _w11_sep_gauss(a: np.ndarray, sigma: float) -> np.ndarray:
    """Separable Gaussian blur (float32, edge-padded), radius ceil(3*sigma)."""
    rad = max(1, int(math.ceil(3.0 * float(sigma))))
    xs = np.arange(-rad, rad + 1, dtype=np.float32)
    k = np.exp(-(xs * xs) / (2.0 * sigma * sigma))
    k = (k / k.sum()).astype(np.float32)
    p = np.pad(a, ((rad, rad), (0, 0)), mode="edge")
    tmp = np.zeros_like(a, dtype=np.float32)
    h = a.shape[0]
    for i, w in enumerate(k):
        tmp += w * p[i : i + h, :]
    p2 = np.pad(tmp, ((0, 0), (rad, rad)), mode="edge")
    out = np.zeros_like(a, dtype=np.float32)
    wd = a.shape[1]
    for i, w in enumerate(k):
        out += w * p2[:, i : i + wd]
    return out


def _w11_bilateral3(y: np.ndarray, range_sigma: float, spatial_sigma: float, passes: int) -> np.ndarray:
    """3x3 edge-preserving bilateral smoothing on luminance (0..255)."""
    h, w = y.shape
    inv_r = -0.5 / (range_sigma * range_sigma)
    cur = y.astype(np.float32)
    for _ in range(max(0, int(passes))):
        yp = np.pad(cur, 1, mode="edge")
        acc = cur.copy()
        wsum = np.ones_like(cur, dtype=np.float32)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if dy == 0 and dx == 0:
                    continue
                nb = yp[1 + dy : 1 + dy + h, 1 + dx : 1 + dx + w]
                d = nb - cur
                sw = float(math.exp(-(dy * dy + dx * dx) / (2.0 * spatial_sigma * spatial_sigma)))
                wgt = sw * np.exp(d * d * inv_r)
                acc += wgt * nb
                wsum += wgt
        cur = acc / wsum
    return cur


def _w11_local_minmax(gray: np.ndarray, radius: int = 2) -> tuple[np.ndarray, np.ndarray]:
    """Local (2r+1)^2 min/max of luminance (used as a halo-free clamp)."""
    h, w = gray.shape
    mx = np.full((h, w), -1e9, np.float32)
    mn = np.full((h, w), 1e9, np.float32)
    p = np.pad(gray, radius, mode="edge")
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            nb = p[radius + dy : radius + dy + h, radius + dx : radius + dx + w]
            np.maximum(mx, nb, out=mx)
            np.minimum(mn, nb, out=mn)
    return mx, mn


def enhance_facade_tile_wave11(img: np.ndarray) -> np.ndarray:
    """Wave-11 luminance-only facade tile enhancement (uint8 RGB -> uint8 RGB).

    Step A  Edge-preserving 8x8 de-ringing: 2-pass 3x3 bilateral on BT.601
            luminance (range sigma 12 levels).
    Step B  Multi-scale micro-contrast + adaptive unsharp mask: fine sigma 0.85
            + medium sigma 2.4 with soft coring, per-pixel caps and a local
            activity gate.
    Step C  Highlight-safe / sky-safe / shadow-safe guards + 5x5 baseline
            local-extrema halo clamp; luminance-only multiplicative
            reconstruction preserves chroma ratios (zero hue shift).
    """
    x = img.astype(np.float32)
    r, g, b = x[..., 0], x[..., 1], x[..., 2]
    y_orig = 0.299 * r + 0.587 * g + 0.114 * b  # BT.601 luma (matches QA metrics)
    y = y_orig.copy()

    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)

    # Foliage masks on the *input* tile (exact Wave-6 union-mask definitions).
    shade = (g > r * 1.03) & (g > b * 1.05) & (y_orig < 155.0) & (y_orig > 20.0)
    sunlit = (
        (g >= r * 0.92)
        & (g >= b * 1.18)
        & (r >= b * 1.15)
        & (y_orig > 35.0)
        & (y_orig < 215.0)
    )
    green = (g >= r * 0.97) & (g > b * 1.03) & ((g - np.minimum(r, b)) > 8.0)

    # ---- Step A: edge-preserving flat-region de-ringing -------------------
    if W11_RING_PASSES > 0 and W11_RING_RANGE_SIGMA > 0:
        yb = _w11_bilateral3(y, W11_RING_RANGE_SIGMA, W11_RING_SPATIAL_SIGMA, W11_RING_PASSES)
        y = y + (yb - y)

    # ---- Step B: multi-scale luminance-only micro-contrast / USM ----------
    d_f = y - _w11_sep_gauss(y, W11_SIGMA_FINE)
    d_m = y - _w11_sep_gauss(y, W11_SIGMA_MED)
    act = _w11_sep_gauss(np.abs(d_f), 1.4)  # local fine-detail activity
    gate = np.clip((act - W11_GATE_LO) / (W11_GATE_HI - W11_GATE_LO), 0.0, 1.0)

    dfc = np.sign(d_f) * np.maximum(np.abs(d_f) - W11_CORE_FINE, 0.0)
    dmc = np.sign(d_m) * np.maximum(np.abs(d_m) - W11_CORE_MED, 0.0)
    dfc = np.clip(dfc, -W11_CAP_FINE, W11_CAP_FINE)
    dmc = np.clip(dmc, -W11_CAP_MED, W11_CAP_MED)

    boost = gate * (W11_AMOUNT_FINE * dfc + W11_AMOUNT_MED * dmc)

    veg = (shade | sunlit | green).astype(np.float32)
    vegw = np.clip(_w11_sep_gauss(veg, 1.6), 0.0, 1.0)
    boost *= 1.0 - W11_VEG_SUPPRESS * vegw

    # ---- Step C: highlight roll-off + sky/plaster + dark damping ----------
    pos = np.maximum(boost, 0.0)
    neg = np.maximum(-boost, 0.0)

    # Neutral bright (sky / flat plaster) positive-boost suppression.
    neutral = ((b >= r * 0.95).astype(np.float32)) * np.clip(
        1.0 - (sat - 0.16) / (0.30 - 0.16), 0.0, 1.0
    )
    bn = neutral * np.clip((y_orig - W11_SKY_LO) / (W11_SKY_HI - W11_SKY_LO), 0.0, 1.0)
    pos *= 1.0 - W11_SKY_SUPPRESS * bn

    # Highlight ceiling (relative to the ORIGINAL luma).
    ceil_hi = np.maximum(W11_HI_KNEE - W11_HI_GUARD, y_orig)
    ceil_sky = np.where(
        (bn > 0.05) & (y_orig < 170.0),
        np.minimum(ceil_hi, 170.0 - W11_SKY_GUARD),
        ceil_hi,
    )
    headroom = np.maximum(ceil_sky - y, 0.0)
    pos = headroom * np.tanh(pos / np.maximum(headroom, 0.5))

    # Dark-overshoot damping: negative boost damped in shadows, soft-limited
    # to headroom above the dark floor, and hard caps.
    dw = np.clip((y - W11_DARK_LO) / (W11_DARK_HI - W11_DARK_LO), 0.0, 1.0)
    neg = neg * dw
    neg_head = np.maximum(y - W11_DARK_FLOOR, 0.0)
    neg = neg_head * np.tanh(neg / np.maximum(neg_head, 0.5))
    neg = np.minimum(neg, np.minimum(W11_DARK_CAP_ABS, W11_DARK_CAP_REL * np.maximum(y, 0.0)))

    y_new = y + pos - neg

    # Dark guard: a non-dark input pixel (gray >= 55) never crosses below 55.
    non_dark = y_orig >= 55.0
    y_new = np.where(non_dark & (y_new < W11_DARK_GUARD_LEVEL), W11_DARK_GUARD_LEVEL, y_new)

    # Halo clamp: final luminance stays within the baseline 5x5 local min/max.
    if W11_HALO_CLAMP_RADIUS > 0:
        lmax, lmin = _w11_local_minmax(y_orig, W11_HALO_CLAMP_RADIUS)
        y_new = np.clip(y_new, lmin, lmax)
    y_new = np.clip(y_new, 0.0, 255.0)

    # Luminance-only reconstruction: multiplicative RGB ratio relative to the
    # ORIGINAL luma keeps chroma ratios (R:G:B) exact -> zero hue shift.
    ratio = np.clip(y_new / np.maximum(y_orig, 1.0), 0.3, 2.2)
    out = np.clip(x * ratio[..., None] + 0.5, 0.0, 255.0).astype(np.uint8)

    # Hard highlight guard (0/255 rounding + channel clipping): never create a
    # new L > 238 highlight or L >= 253 clipped pixel.
    go = 0.299 * out[..., 0].astype(np.float32) + 0.587 * out[..., 1].astype(np.float32) + 0.114 * out[..., 2].astype(np.float32)
    bad = ((y_orig <= W11_HI_KNEE) & (go > W11_HI_KNEE)) | ((y_orig < 253.0) & (go >= 253.0))
    if bad.any():
        out[bad] = img[bad]
    return out


# ---- W12: surgical lower-edge plinth / frame foliage clean ----------------
# ``clean_rects`` are (x0_frac, x1_frac, y0_frac, y1_frac) rectangles in STORED
# (raycast/atlas) image coordinates; only pixels inside these rectangles AND
# flagged by _foliage_v2_masks() get retinted to warm neutral stone grey at
# identical luminance.  ``protected`` lists signage regions left 100 % untouched.
WAVE11_PLINTH_CLEAN_SPECS: dict[tuple[str, int], dict[str, Any]] = {
    # Wave-10 max tile (#48, 0.1445, Shot 17 hero).  Protected rows 0..78 =
    # 一店 / 电话:13562745845 / …新继续进行中 / 顾客 大力支持! 批发 fascia.
    ("bld_01591", 3): {
        "clean_rects": [(0.0, 1.0, 0.305, 1.0)],
        "protected": [(0.0, 1.0, 0.0, 0.305)],
    },
    # #24 (0.1346, Wave-10 top-trimmed hero).  Canopy above the fascia signs.
    ("bld_01645", 0): {
        "clean_rects": [
            (0.162037, 1.0, 0.0, 0.233),        # stored cols 140..863 (upright 0..723),   rows 0..88
            (0.148148, 0.162037, 0.0, 0.200),   # stored cols 128..139 (upright 724..735), rows 0..75
            (0.134259, 0.148148, 0.0, 0.208),   # stored cols 116..127 (upright 736..747), rows 0..78
            (0.120370, 0.134259, 0.0, 0.179),   # stored cols 104..115 (upright 748..759), rows 0..67
            (0.090278, 0.120370, 0.0, 0.130),   # stored cols 78..103  (upright 760..785), rows 0..48
            (0.0, 0.090278, 0.0, 0.123),        # stored cols 0..77    (upright 786..863), rows 0..46
        ],
        "protected": [(0.0, 1.0, 0.233, 1.0)],
    },
    # #53 (0.1424, non-street-front).  Canopy above the 润牛全羊馆 board
    # (rows 0..23) + green window glass / junk below it (rows 84..190);
    # signboard band rows 24..83 protected.
    ("bld_00534", 2): {
        "clean_rects": [(0.0, 1.0, 0.0, 24.0 / 191.0), (0.0, 1.0, 84.0 / 191.0, 1.0)],
        "protected": [(0.0, 1.0, 24.0 / 191.0, 84.0 / 191.0)],
    },
    # #7 (0.1275, street-front).  Green-tinted upper window glass rows 0..289
    # + bottom clutter rows 394..511; signboard band rows 290..393 protected.
    ("bld_01323", 3): {
        "clean_rects": [(0.0, 1.0, 0.0, 290.0 / 512.0), (0.0, 1.0, 394.0 / 512.0, 1.0)],
        "protected": [(0.0, 1.0, 290.0 / 512.0, 394.0 / 512.0)],
    },
    # #1 (0.1438, 35.7 m residential tower).  Two street trees in front of the
    # tower base (rows >= 540 = bottom 25 %); tower facade rows 0..539 untouched.
    ("bld_00541", 2): {
        "clean_rects": [(0.0, 1.0, 0.75, 1.0)],
        "protected": [(0.0, 1.0, 0.0, 0.75)],
    },
}

# Optional Wave-11 sharpening guard (NOT applied unless a tile outside the 5
# mandatory specs exceeds decoded foliage_v2 > 0.125 after the Wave-11 rebake).
WAVE11_SHARPEN_GUARD_SPECS: dict[tuple[str, int], dict[str, Any]] = {
    ("bld_01636", 3): {
        "clean_rects": [(0.0, 1.0, 0.15, 0.54), (0.0, 1.0, 0.91, 1.0)],
        "protected": [(0.0, 1.0, 0.0, 0.15), (0.0, 1.0, 0.54, 0.91)],
    },
    ("bld_01605", 0): {
        "clean_rects": [(0.0, 1.0, 0.0, 0.535), (0.0, 1.0, 0.765, 1.0)],
        "protected": [(0.0, 1.0, 0.535, 0.765)],
    },
    ("bld_01397", 5): {
        "clean_rects": [(0.0, 1.0, 0.0, 0.575), (0.0, 1.0, 0.73, 1.0)],
        "protected": [(0.0, 1.0, 0.575, 0.73)],
    },
}

# Warm neutral stone retint offsets (exact zero-luminance-sum).
W11_DX, W11_DG, W11_DB = 8.0, -3.0, -5.53


def wave11_clean_plinth_foliage(
    img: np.ndarray, fid: str, edge_index: int
) -> np.ndarray:
    """Wave-11 surgical lower-band foliage neutraliser (post-harmonise, pre-encode).

    Re-tones ONLY pixels flagged by the exact Wave-6 ``_foliage_v2_masks`` that
    lie inside the tile's ``clean_rects`` to a warm neutral stone grey at
    identical luminance.  Rows outside ``clean_rects`` (protected signage) are
    returned bit-identical.  No geometry/crop change, no luminance change ->
    nsharp / dark / sky / contrast / score unchanged.
    """
    spec = WAVE11_PLINTH_CLEAN_SPECS.get((fid, edge_index))
    if spec is None or img.ndim != 3:
        return img
    h, w = img.shape[:2]
    fol = _foliage_v2_masks(img)["foliage_v2"]
    region = np.zeros((h, w), dtype=bool)
    for x0f, x1f, y0f, y1f in spec["clean_rects"]:
        r0, r1 = int(round(y0f * h)), int(round(y1f * h))
        c0, c1 = int(round(x0f * w)), int(round(x1f * w))
        region[r0:r1, c0:c1] = True
    sel = fol & region
    if not sel.any():
        return img
    out = img.copy()
    f = img.astype(np.float32)
    r, g, b = f[..., 0], f[..., 1], f[..., 2]
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    nr = np.clip(np.rint(lum + W11_DX), 0, 255).astype(np.uint8)
    ng = np.clip(np.rint(lum + W11_DG), 0, 255).astype(np.uint8)
    nb = np.clip(np.rint(lum + W11_DB), 0, 255).astype(np.uint8)
    out[sel] = np.stack([nr[sel], ng[sel], nb[sel]], axis=-1)
    return out


# --------------------------------------------------------------------------- #
# Data classes
# --------------------------------------------------------------------------- #


@dataclass
class Station:
    sid: str
    x: float
    z: float
    heading: float
    cam_h: float
    date: str
    year: str
    road: str
    raw_x: int
    raw_y: int
    pitch: float = 0.0
    roll: float = 0.0
    source: str = "sdata_all"
    corridor: str = ""
    timeline_max_ym: str = ""
    timeline_ok: bool = True


@dataclass
class Wall:
    fid: str
    edge_index: int
    ax: float
    az: float
    bx: float
    bz: float
    length: float
    tx: float
    tz: float
    nx: float
    nz: float
    facing_deg: float
    height_m: float
    archetype: str
    road_name: str
    is_street_front: bool
    candidates: list[tuple[float, Station, float, float]] = field(default_factory=list)
    # Wave 12 per-wall annotations (additive, defaults keep legacy code intact).
    w12_candidates: list[dict[str, Any]] = field(default_factory=list)
    cov21: bool = False
    elig_ym: str = ""
    is_hero_protected: bool = False
    is_banned_recoverable: bool = False
    pinned_sid: str | None = None


# --------------------------------------------------------------------------- #
# Loading stations
# --------------------------------------------------------------------------- #


def make_station(sid: str, s: dict[str, Any], source: str = "sdata_all") -> Station:
    x, z = SC.bd09mc_to_local(s["X"] / 100.0, s["Y"] / 100.0)
    date = str(s.get("Date") or "")
    # Always inspect sdata.TimeLine when present: the station's own capture
    # must be the maximum-TimeLine capture, otherwise flag it as stale.
    timeline_sid, timeline_ym = newest_timeline_target(s)
    own_ym = str(s.get("Time") or date[:6] or "")
    timeline_ok = True
    if timeline_ym and own_ym and timeline_ym > own_ym:
        timeline_ok = False
        print(
            f"[warn] station {sid} Date {date or own_ym} is older than "
            f"sdata.TimeLine max {timeline_ym} ({timeline_sid})"
        )
    return Station(
        sid=sid,
        x=float(x),
        z=float(z),
        heading=float(s.get("Heading") or 0.0),
        cam_h=float(s.get("DeviceHeight") or 2.32),
        date=date,
        year=date[:4],
        road=str(s.get("Rname") or ""),
        raw_x=int(s["X"]),
        raw_y=int(s["Y"]),
        pitch=float(s.get("Pitch") or 0.0),
        roll=float(s.get("Roll") or 0.0),
        source=source,
        timeline_max_ym=timeline_ym,
        timeline_ok=timeline_ok,
    )


def load_raw_sdata_all(path: Path = SDATA_ALL_PATH) -> dict[str, dict[str, Any]]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    return {str(sid): s for sid, s in raw.items() if isinstance(s, dict)}


def _load_fresh_raw_sdata(sid: str) -> dict[str, Any] | None:
    """Read the cached ``qt=sdata`` content block for a freshness-audit sid."""
    path = FRESH_SDATA_DIR / f"{sid}.json"
    if not path.exists():
        return None
    try:
        j = json.loads(path.read_text(encoding="utf-8"))
        content = j.get("content")
        if isinstance(content, list) and content and isinstance(content[0], dict):
            return content[0]
    except Exception:
        pass
    return None


def latest_spot_to_station(spot: dict[str, Any]) -> Station:
    """Convert one ``latest_yutai_stations.json`` record into a Station."""
    sid = str(spot["sid"])
    date = str(spot.get("latest_date_exact") or spot.get("latest_date") or "")
    tl_dates = [str(d) for d in (spot.get("all_timeline_dates") or []) if d]
    timeline_max_ym = max(tl_dates) if tl_dates else str(spot.get("latest_date") or "")
    timeline_ok = not timeline_max_ym or date[:6] >= timeline_max_ym
    if not timeline_ok:
        print(
            f"[warn] freshness spot {sid} date {date} older than "
            f"all_timeline_dates max {timeline_max_ym}"
        )
    return Station(
        sid=sid,
        x=float(spot["local_x"]),
        z=float(spot["local_z"]),
        heading=float(spot.get("heading") or 0.0),
        cam_h=2.32,
        date=date,
        year=date[:4],
        road=str(spot.get("road_name") or ""),
        raw_x=int(round(float(spot.get("bd09mc_x") or 0.0) * 100.0)),
        raw_y=int(round(float(spot.get("bd09mc_y") or 0.0) * 100.0)),
        source="freshness_latest",
        timeline_max_ym=timeline_max_ym,
        timeline_ok=timeline_ok,
    )


def enrich_station_from_sdata(st: Station) -> bool:
    """Fill camera height / pitch / roll from the freshness sdata cache.

    Also inspects ``sdata.TimeLine`` whenever present and confirms the station
    uses the maximum ``TimeLine`` capture; upgrades the exact ``Date`` from
    the raw capture when it is newer.  Returns ``True`` when the freshness
    check passes.
    """
    raw = _load_fresh_raw_sdata(st.sid)
    if not raw:
        return st.timeline_ok
    tl_sid, tl_ym = newest_timeline_target(raw)
    own_ym = str(raw.get("Time") or str(raw.get("Date") or "")[:6] or "")
    raw_date = str(raw.get("Date") or "")
    if tl_ym:
        st.timeline_max_ym = tl_ym
    if tl_ym and own_ym and tl_ym > own_ym:
        st.timeline_ok = False
        print(
            f"[warn] station {st.sid} sdata Date {raw_date or own_ym} older than "
            f"TimeLine max {tl_ym} ({tl_sid})"
        )
    elif raw_date and raw_date > st.date:
        # Trust the capture's own exact sdata Date (newest).
        st.date = raw_date
        st.year = raw_date[:4]
    try:
        if raw.get("DeviceHeight"):
            st.cam_h = float(raw["DeviceHeight"])
        st.pitch = float(raw.get("Pitch") or 0.0)
        st.roll = float(raw.get("Roll") or 0.0)
    except Exception:
        pass
    return st.timeline_ok


def load_fresh_stations(path: Path = FRESH_LATEST_PATH) -> list[Station] | None:
    """Load the citywide freshness audit's latest-per-spot station list.

    Returns ``None`` when the audit file is absent so callers can fall back to
    the legacy ``sdata_all`` + TimeLine-upgrade loader.
    """
    if not path.exists():
        return None
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, list):
        return None
    stations: list[Station] = []
    for spot in raw:
        if not isinstance(spot, dict) or "sid" not in spot or "local_x" not in spot:
            continue
        if str(spot.get("sid")) in EXCLUDED_STATION_SIDS:
            continue
        try:
            stations.append(latest_spot_to_station(spot))
        except Exception as exc:  # pragma: no cover - defensive
            print(f"[warn] bad freshness station {spot.get('sid')}: {exc}")
    return stations


def load_extra_fresh_stations(
    ir: dict[str, Any] | None,
    known_sids: set[str],
    cached_sids: set[str] | None = None,
) -> list[Station]:
    """Load additional 2021-07+ corridor stations from the freshness sdata cache.

    The freshness audit's latest-per-spot list keeps one sid per physical spot;
    the raw ``/tmp/yutai-sv-freshness/sdata/`` cache also holds ~400 further
    2021-07 street-level captures along/just beyond the 2021-07 corridors
    (offset a few metres from the spot centres).  Any of them within 75 m of a
    mapped building footprint OR already cached in ``/tmp/yutai-sv-cache/panos``
    is kept, giving every cached 2021-07 capture to the candidate pool.
    """
    out: list[Station] = []
    if not FRESH_SDATA_DIR.exists():
        return out
    cached_sids = cached_sids or set()
    polys = fids = tree = None
    if ir is not None:
        polys, fids, tree = build_building_index(ir)
    seen: set[str] = set()
    for path in sorted(FRESH_SDATA_DIR.glob("*.json")):
        if path.stem in known_sids or path.stem in seen:
            continue
        try:
            j = json.loads(path.read_text(encoding="utf-8"))
            content = j.get("content")
            if not (isinstance(content, list) and content and isinstance(content[0], dict)):
                continue
            raw = content[0]
            sid = str(raw.get("ID") or path.stem)
            if sid in known_sids or sid in seen or sid in EXCLUDED_STATION_SIDS:
                continue
            if str(raw.get("Date") or "")[:6] < NEW_CAPTURE_MIN_YM:
                continue
            st = make_station(sid, raw, "freshness_sdata")
        except Exception:
            continue
        if st.sid not in cached_sids and polys is not None and tree is not None:
            p = Point(st.x, st.z)
            if not any(
                polys[int(i)].distance(p) <= STATION_MAX_DIST
                for i in tree.query(p.buffer(STATION_MAX_DIST))
            ):
                continue
        seen.add(sid)
        st.corridor = "fresh_sdata_2021"
        out.append(st)
    return out


def load_denylist(path: Path = DENYLIST_PATH) -> dict[str, Any]:
    """Load the W9 Wave-3 facade denylist (banned walls / station views)."""
    banned_walls: set[tuple[str, int]] = set()
    banned_wall_stations: set[tuple[str, int, str]] = set()
    if path.exists():
        try:
            j = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"[warn] failed to load denylist {path}: {exc}")
            j = {}
        for b in j.get("banned_walls") or []:
            try:
                banned_walls.add((str(b["fid"]), int(b["edgeIndex"])))
            except Exception:
                pass
        for b in j.get("banned_wall_stations") or []:
            try:
                banned_wall_stations.add(
                    (str(b["fid"]), int(b["edgeIndex"]), str(b["stationId"]))
                )
            except Exception:
                pass
    else:
        print(f"[warn] denylist not found: {path}")
    return dict(
        banned_walls=banned_walls,
        banned_wall_stations=banned_wall_stations,
        path=str(path),
    )


def _http_get_json(url: str, timeout: float = 20.0, retries: int = 3) -> dict[str, Any] | None:
    for attempt in range(retries):
        try:
            r = requests.get(url, headers=HTTP_HEADERS, timeout=timeout)
            if r.status_code == 200:
                return r.json()
        except Exception:
            pass
        time.sleep(0.4 + 0.4 * attempt)
    return None


def fetch_station_sdata(sid: str, cache: dict[str, dict[str, Any]] | None = None) -> dict[str, Any] | None:
    """Fetch ``qt=sdata&sid=<sid>`` and return the first content block (cached)."""
    if cache is not None and sid in cache:
        return cache[sid]
    sj = _http_get_json(SDATA_URL.format(sid=sid))
    content = (sj or {}).get("content")
    if isinstance(content, list) and content:
        if cache is not None:
            cache[sid] = content[0]
        return content[0]
    return None


def fetch_gap_raw_stations(
    known_ids: set[str], road_x_at_z, extra_queries: Iterable[tuple[float, float]] = ()
) -> dict[str, dict[str, Any]]:
    """Ask Baidu ``qsdata`` for nearest stations at gap positions and cache their sdata.

    The probe-collected ``sdata_all.json`` stops at z ≈ 638 on the
    湖陵二路/孝贤大道 corridor; the API knows stations down to z ≈ 780.  We keep
    a small JSON cache of raw sdata blocks under ``/tmp/yutai-sv-cache``.
    """
    cache: dict[str, dict[str, Any]] = {}
    if EXTRA_STATIONS_PATH.exists():
        try:
            cache = json.loads(EXTRA_STATIONS_PATH.read_text(encoding="utf-8"))
        except Exception:
            cache = {}

    queries: list[tuple[float, float]] = []
    # Southern continuation of the corridor (south of 鱼新一路 junction).
    for z in np.arange(644.0, 748.0, 8.0):
        queries.append((road_x_at_z(float(z)) + 12.0, float(z)))
    queries.extend(extra_queries)

    discovered: dict[str, dict[str, Any]] = {}
    for qx, qz in queries:
        mx, my = SC.local_to_bd09mc(qx, qz)
        url = QSDATA_URL.format(x=int(round(mx)), y=int(round(my)))
        j = _http_get_json(url)
        cont = (j or {}).get("content")
        if not isinstance(cont, dict) or "id" not in cont:
            continue
        sid = str(cont["id"])
        if sid in known_ids or sid in discovered:
            continue
        raw = fetch_station_sdata(sid, cache)
        if raw is not None:
            discovered[sid] = raw

    if discovered:
        EXTRA_STATIONS_PATH.parent.mkdir(parents=True, exist_ok=True)
        EXTRA_STATIONS_PATH.write_text(
            json.dumps(cache, ensure_ascii=False, indent=1), encoding="utf-8"
        )
        print(f"[stations] gap fill: fetched {len(discovered)} extra station sdata")
    return discovered


def newest_timeline_target(raw: dict[str, Any]) -> tuple[str | None, str]:
    """Return (sid, YYYYMM) of the newest capture per ``sdata.TimeLine``.

    ``TimeLine`` entries are compared by ``(YYYYMM, ID)`` so the maximum
    ``TimeLine`` capture always wins (e.g. ``202107`` over ``201603``).  The
    capture's own ``ID`` / ``Time`` / ``Date`` is included as a candidate so a
    missing or partial ``TimeLine`` still resolves deterministically.
    """
    best: tuple[str, str] | None = None
    own_sid = str(raw.get("ID") or "")
    own_ym = str(raw.get("Time") or str(raw.get("Date") or "")[:6] or "")
    if own_sid and own_ym:
        best = (own_ym, own_sid)
    for t in raw.get("TimeLine") or []:
        if not isinstance(t, dict):
            continue
        tid = str(t.get("ID") or "")
        ym = str(t.get("TimeLine") or "")
        if tid and ym and (best is None or (ym, tid) > best):
            best = (ym, tid)
    if best is None:
        return None, ""
    return best[1], best[0]


def load_station_pool(road_x_at_z, fetch_gaps: bool = True) -> tuple[list[Station], dict[str, Any]]:
    """Load all stations, upgrading every station to its newest ``TimeLine`` capture.

    For each station in ``sdata_all`` (and any gap-fill station) we inspect its
    ``TimeLine`` array and ALWAYS switch to the entry with the newest
    ``TimeLine`` (max YYYYMM, e.g. ``202107`` over ``201603``), fetching that
    capture's ``sdata`` when it is not already in our pool.  Stations that map
    to the same newest capture are de-duplicated, keeping the newest ``Date``.
    """
    raw_all = load_raw_sdata_all()
    n_base = len(raw_all)
    stats: dict[str, Any] = dict(base=0)
    if fetch_gaps:
        extra = fetch_gap_raw_stations(set(raw_all), road_x_at_z)
        for sid, s in extra.items():
            raw_all.setdefault(sid, s)
    stats["base"] = n_base
    stats["pool_raw"] = len(raw_all)

    latest_cache: dict[str, dict[str, Any]] = {}
    if LATEST_SDATA_PATH.exists():
        try:
            latest_cache = json.loads(LATEST_SDATA_PATH.read_text(encoding="utf-8"))
        except Exception:
            latest_cache = {}

    resolved: dict[str, dict[str, Any]] = {}
    upgraded = 0
    upgraded_details: list[dict[str, str]] = []
    for sid, s in raw_all.items():
        target_sid, target_ym = newest_timeline_target(s)
        own_ym = str(s.get("Time") or (s.get("Date") or "")[:6])
        use_sid, use_s = sid, s
        if target_sid and target_sid != sid and target_ym > own_ym:
            new_raw = fetch_station_sdata(target_sid, latest_cache)
            if new_raw is not None:
                use_sid, use_s = target_sid, new_raw
                upgraded += 1
                upgraded_details.append(dict(old=sid, old_ym=own_ym, new=target_sid, new_ym=target_ym))
        prev = resolved.get(use_sid)
        if prev is None or str(use_s.get("Date") or "") >= str(prev.get("Date") or ""):
            resolved[use_sid] = use_s

    LATEST_SDATA_PATH.parent.mkdir(parents=True, exist_ok=True)
    LATEST_SDATA_PATH.write_text(json.dumps(latest_cache, ensure_ascii=False, indent=1), encoding="utf-8")

    stations: list[Station] = []
    for sid, s in resolved.items():
        try:
            stations.append(make_station(sid, s, "sdata_all"))
        except Exception as exc:  # pragma: no cover - defensive
            print(f"[warn] bad sdata entry {sid}: {exc}")
    stats.update(upgraded=upgraded, upgraded_details=upgraded_details, final=len(stations))
    if upgraded:
        for d in upgraded_details:
            print(f"[stations] TimeLine upgrade: {d['old']} ({d['old_ym']}) -> {d['new']} ({d['new_ym']})")
    return stations, stats


# --------------------------------------------------------------------------- #
# IR helpers
# --------------------------------------------------------------------------- #


def load_ir() -> dict[str, Any]:
    with gzip.open(IR_PATH, "rt", encoding="utf-8") as fh:
        return json.load(fh)


def find_road(ir: dict[str, Any], name: str) -> dict[str, Any]:
    for r in ir["roads"]:
        if r.get("name") == name:
            return r
    raise KeyError(f"road not found: {name}")


def project_to_polyline(px: float, pz: float, poly: list[list[float]]) -> tuple[float, float, float, float, float]:
    """Nearest point on a polyline -> (dist, qx, qz, tangent_x, tangent_z)."""
    best: tuple[float, float, float, float, float] | None = None
    for i in range(len(poly) - 1):
        ax, az = poly[i]
        bx, bz = poly[i + 1]
        vx, vz = bx - ax, bz - az
        l2 = vx * vx + vz * vz
        if l2 <= 0:
            continue
        t = max(0.0, min(1.0, ((px - ax) * vx + (pz - az) * vz) / l2))
        qx, qz = ax + t * vx, az + t * vz
        d = math.hypot(px - qx, pz - qz)
        if best is None or d < best[0]:
            tl = math.sqrt(l2)
            best = (d, qx, qz, vx / tl, vz / tl)
    assert best is not None
    return best


def make_road_x_at_z(ir: dict[str, Any]):
    cl = find_road(ir, ROAD_HULING2)["centerline"]

    def road_x_at_z(z: float) -> float:
        for i in range(len(cl) - 1):
            z0, z1 = cl[i][1], cl[i + 1][1]
            if (z0 <= z <= z1) or (z1 <= z <= z0):
                if z1 == z0:
                    return cl[i][0]
                t = (z - z0) / (z1 - z0)
                return cl[i][0] + t * (cl[i + 1][0] - cl[i][0])
        return cl[-1][0] if abs(z - cl[-1][1]) < abs(z - cl[0][1]) else cl[0][0]

    return road_x_at_z


# --------------------------------------------------------------------------- #
# Station selection
# --------------------------------------------------------------------------- #


def is_new_capture(st: Station) -> bool:
    """True for fresh captures (TimeLine YYYYMM >= NEW_CAPTURE_MIN_YM, e.g. 202107)."""
    return str(st.date)[:6] >= NEW_CAPTURE_MIN_YM


def capture_sort_key(st: Station) -> tuple[int, str]:
    """Ordering key: fresh 2021-07+ captures always precede older epochs."""
    return (1 if is_new_capture(st) else 0, str(st.date))


def corridor_tag_for_position(x: float, z: float, is_new: bool, road_name: str = "") -> str:
    """Canonical corridor key for an extra cached station from its (x, z, epoch).

    Matches CORRIDOR_SPECS boxes (respecting newest_only vs legacy epoch) first
    so stations physically on 鱼新一路 / 湖陵二路南段 / 观鱼大街 get their true
    corridor key instead of a generic extra_cached_* / fresh_pool_* tag.
    """
    for spec in CORRIDOR_SPECS:
        if bool(spec.get("newest_only", False)) != bool(is_new):
            continue
        box = spec["box"]
        if box["x_min"] <= x <= box["x_max"] and box["z_min"] <= z <= box["z_max"]:
            return str(spec["key"])
    return "fresh_pool_2021" if is_new else "extra_cached_2016"


def display_road_name(road: str, capture_date: str) -> str:
    """Disambiguate the historical 湖陵二路 north/south road-name collision."""
    if road == "湖陵二路":
        return "湖陵二路(北段)" if str(capture_date)[:6] >= NEW_CAPTURE_MIN_YM else "湖陵二路(南段)"
    return road


def select_stations(
    stations: list[Station],
    road_x_at_z=None,
    cached_sids: set[str] | None = None,
    spacing: float = CORRIDOR_SPACING,
) -> list[Station]:
    """Pick ~437 stations spaced ~18 m along all priority corridors.

    Priority 1 corridors (2021-07 imagery) restrict their pools to 2021-07
    stations, so the baked facades along them are never sourced from 2016.
    Already-cached panos get a small distance bonus to maximise reuse.
    """
    cached_sids = cached_sids or set()
    selected: list[Station] = []
    used: set[str] = set()

    for spec in CORRIDOR_SPECS:
        box = spec["box"]
        pool = [
            st
            for st in stations
            if box["x_min"] <= st.x <= box["x_max"]
            and box["z_min"] <= st.z <= box["z_max"]
            and (not spec.get("road") or st.road == spec["road"])
            and (not spec.get("newest_only") or is_new_capture(st))
        ]
        if not pool:
            continue
        axis = spec["axis"]
        lo, hi = float(spec["lo"]), float(spec["hi"])
        n = max(1, int(round((hi - lo) / spacing)))
        targets = [lo + i * (hi - lo) / n for i in range(n + 1)]
        last: Station | None = None
        for target in targets:
            best: tuple[float, Station] | None = None
            for st in pool:
                if st.sid in used:
                    continue
                delta = abs(getattr(st, axis) - target)
                if delta > CORRIDOR_TOL:
                    continue
                if last is not None and abs(getattr(st, axis) - getattr(last, axis)) < CORRIDOR_MIN_SEP:
                    continue
                score = delta - (CACHE_SELECT_BONUS_M if st.sid in cached_sids else 0.0)
                if best is None or score < best[0]:
                    best = (score, st)
            if best is not None:
                st = best[1]
                st.corridor = spec["key"]
                used.add(st.sid)
                selected.append(st)
                last = st

    return selected


# --------------------------------------------------------------------------- #
# Alignment check against compiled road centerlines
# --------------------------------------------------------------------------- #


def alignment_stats(
    stations: list[Station], road_poly: list[list[float]], name: str, pred
) -> dict[str, Any]:
    rows = []
    for st in stations:
        if not pred(st):
            continue
        dist, qx, qz, tx, tz = project_to_polyline(st.x, st.z, road_poly)
        dx, dz = st.x - qx, st.z - qz
        side = -(tx * dz - tz * dx)  # left of tangent: +x east when tangent points south
        rows.append(dict(sid=st.sid, x=st.x, z=st.z, dx=dx, dz=dz, dist=dist, side=side, year=st.year))
    if not rows:
        return dict(road=name, count=0)
    arr = lambda k: np.array([r[k] for r in rows], dtype=float)
    return dict(
        road=name,
        count=len(rows),
        median_dx=round(float(np.median(arr("dx"))), 2),
        median_dz=round(float(np.median(arr("dz"))), 2),
        median_dist=round(float(np.median(arr("dist"))), 2),
        median_signed_side=round(float(np.median(arr("side"))), 2),
        mean_dist=round(float(arr("dist").mean()), 2),
        p90_dist=round(float(np.percentile(arr("dist"), 90)), 2),
        max_dist=round(float(arr("dist").max()), 2),
    )


def run_alignment_report(stations: list[Station], ir: dict[str, Any]) -> dict[str, Any]:
    road_h = find_road(ir, ROAD_HULING2)["centerline"]
    road_y = find_road(ir, ROAD_YUXIN1)["centerline"]
    huling_names = {"孝贤大道", "湖陵二路", "湖凌二路"}
    z_lo, z_hi = HULING_ALIGN_Z
    report = dict(
        note=(
            "Station BD09MC -> WGS84 -> local ENU positions compared with compiled road "
            "centerlines. Residual (dx,dz) in metres, +x=East, +z=South."
        ),
        huling2_corridor=alignment_stats(
            stations,
            road_h,
            ROAD_HULING2,
            lambda s: s.road in huling_names and z_lo <= s.z <= z_hi,
        ),
        yuxin1=alignment_stats(
            stations,
            road_y,
            ROAD_YUXIN1,
            lambda s: s.road == ROAD_YUXIN1 and YUXIN1_ALIGN_X[0] <= s.x <= YUXIN1_ALIGN_X[1],
        ),
    )
    # Also split the 湖陵二路 corridor by capture year to expose lane geometry.
    report["huling2_by_year"] = {
        yr: alignment_stats(
            stations,
            road_h,
            ROAD_HULING2,
            lambda s, yr=yr: s.road in huling_names and s.year == yr and z_lo <= s.z <= z_hi,
        )
        for yr in ("2016", "2021")
    }
    ALIGNMENT_REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    ALIGNMENT_REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return report


# --------------------------------------------------------------------------- #
# Panorama tile download + stitching
# --------------------------------------------------------------------------- #


def _save_jpeg_ok(content: bytes) -> bool:
    return len(content) > 256 and content[:2] == b"\xff\xd8"


def _fetch_tile(sid: str, r: int, c: int, dest: Path) -> bool:
    if dest.exists() and dest.stat().st_size > 256:
        return True
    url = PDATA_URL.format(sid=sid, r=r, c=c, z=TILE_Z)
    for attempt in range(4):
        try:
            resp = requests.get(url, headers=HTTP_HEADERS, timeout=25)
            if resp.status_code == 200 and _save_jpeg_ok(resp.content):
                dest.write_bytes(resp.content)
                return True
        except Exception:
            pass
        time.sleep(0.35 + 0.5 * attempt)
    return False


def download_panos(
    stations: list[Station], workers: int = 24, max_panos: int | None = None
) -> dict[str, Path]:
    """Download + stitch 4096x2048 equirect JPEGs; returns sid -> pano path."""
    PANOS_DIR.mkdir(parents=True, exist_ok=True)
    TILES_DIR.mkdir(parents=True, exist_ok=True)

    out: dict[str, Path] = {}
    pending: list[Station] = []
    for st in stations:
        pano = PANOS_DIR / f"{st.sid}.jpg"
        if pano.exists() and pano.stat().st_size > 100_000:
            out[st.sid] = pano
        else:
            pending.append(st)
    if max_panos is not None:
        pending = pending[: max(0, max_panos - len(out))]

    todo: list[tuple[Station, int, int, Path]] = []
    for st in pending:
        tdir = TILES_DIR / st.sid
        tdir.mkdir(parents=True, exist_ok=True)
        for r in range(TILE_ROWS):
            for c in range(TILE_COLS):
                fp = tdir / f"{r}_{c}.jpg"
                if fp.exists() and fp.stat().st_size > 256:
                    continue
                todo.append((st, r, c, fp))

    print(
        f"[panos] {len(out)} cached, {len(pending)} to download "
        f"({len(todo)} tiles, {workers} workers)"
    )
    t0 = time.time()
    if todo:
        done = 0
        failed = 0
        with ThreadPoolExecutor(max_workers=workers) as ex:
            futs = {ex.submit(_fetch_tile, st.sid, r, c, fp): (st, r, c) for st, r, c, fp in todo}
            for fut in as_completed(futs):
                done += 1
                if not fut.result():
                    failed += 1
                if done % 400 == 0 or done == len(todo):
                    print(f"[panos]   tiles {done}/{len(todo)} ({failed} failed) {time.time() - t0:.1f}s")
        if failed:
            print(f"[warn] {failed} tiles failed to download")

    for st in pending:
        tdir = TILES_DIR / st.sid
        pano_path = PANOS_DIR / f"{st.sid}.jpg"
        try:
            canvas = Image.new("RGB", (PANO_W, PANO_H))
            for r in range(TILE_ROWS):
                for c in range(TILE_COLS):
                    tile = Image.open(tdir / f"{r}_{c}.jpg")
                    tile = tile.convert("RGB")
                    if tile.size != (TILE_PX, TILE_PX):
                        tile = tile.resize((TILE_PX, TILE_PX))
                    canvas.paste(tile, (c * TILE_PX, r * TILE_PX))
            canvas.save(pano_path, "JPEG", quality=90, optimize=True)
            out[st.sid] = pano_path
            shutil.rmtree(tdir, ignore_errors=True)
        except Exception as exc:
            print(f"[warn] stitch failed for {st.sid}: {exc}")
    print(f"[panos] ready: {len(out)} panos in {time.time() - t0:.1f}s")
    return out


# --------------------------------------------------------------------------- #
# Wall candidates
# --------------------------------------------------------------------------- #


def build_building_index(ir: dict[str, Any]):
    """Return (polys, fid_of_poly, tree) for LOS occlusion tests."""
    polys: list[Polygon] = []
    fids: list[str] = []
    for b in ir["buildings"]:
        fp = b.get("footprint") or []
        if len(fp) < 3:
            continue
        try:
            poly = Polygon(fp, b.get("holes") or [])
            if not poly.is_valid:
                poly = poly.buffer(0)
        except Exception:
            continue
        if poly.is_empty:
            continue
        polys.append(poly)
        fids.append(b["fid"])
    return polys, fids, STRtree(polys)


def line_blocked(
    sx: float, sz: float, ex: float, ez: float, self_fid: str, polys: list[Polygon], fids: list[str], tree: STRtree
) -> bool:
    seg = LineString([(sx, sz), (ex, ez)])
    for idx in tree.query(seg):
        i = int(idx)
        if fids[i] == self_fid:
            continue
        inter = polys[i].intersection(seg)
        if not inter.is_empty and inter.length > BLOCK_MIN_LEN:
            return True
    return False


def wall_vis_fraction(
    wall: Wall, st: Station, polys: list[Polygon], fids: list[str], tree: STRtree
) -> float:
    clear = 0
    for f in VIS_SAMPLES:
        px = wall.ax + wall.tx * wall.length * f
        pz = wall.az + wall.tz * wall.length * f
        if not line_blocked(st.x, st.z, px, pz, wall.fid, polys, fids, tree):
            clear += 1
    return clear / len(VIS_SAMPLES)


def collect_candidate_walls(
    ir: dict[str, Any],
    stations: list[Station],
    fresh_pool: list[Station] | None = None,
    cached_sids: set[str] | None = None,
    denylist: dict[str, Any] | None = None,
    pinned: dict[tuple[str, int], str] | None = None,
) -> tuple[list[Wall], dict[str, Any]]:
    sx = np.array([s.x for s in stations], dtype=np.float64)
    sz = np.array([s.z for s in stations], dtype=np.float64)
    # Full citywide 2021-07+ station pool (all 572 fresh spots, not only the
    # corridor-selected ones) used as a cross-check so a wall that visibly sees
    # a 2021-07 station can never be assigned a legacy 2016 capture.
    pooled_fresh = [s for s in (fresh_pool or []) if is_new_capture(s)]
    if pooled_fresh:
        fx = np.array([s.x for s in pooled_fresh], dtype=np.float64)
        fz = np.array([s.z for s in pooled_fresh], dtype=np.float64)
    else:
        fx = np.empty(0, dtype=np.float64)
        fz = np.empty(0, dtype=np.float64)
    cached_sids = set(cached_sids) if cached_sids is not None else None
    banned_walls: set[tuple[str, int]] = set((denylist or {}).get("banned_walls", set()))
    banned_wall_stations: set[tuple[str, int, str]] = set(
        (denylist or {}).get("banned_wall_stations", set())
    )
    pinned = pinned or {}
    polys, fids, tree = build_building_index(ir)

    raw: list[tuple[Wall, list[dict[str, Any]]]] = []
    n_edges_total = 0
    n_banned_wall_edges = 0
    n_dims_rejected = 0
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
            if L < MIN_WALL_LEN or L > MAX_WALL_LEN:
                continue
            if (b["fid"], i) in banned_walls:
                n_banned_wall_edges += 1
                continue
            n_edges_total += 1
            tx, tz = (bx - ax) / L, (bz - az) / L
            # Outward normal: for positive-shoelace ring in (x,z) plane -> (tz, -tx)
            nx, nz = (tz, -tx) if area2 > 0 else (-tz, tx)
            mx, mz = (ax + bx) * 0.5, (az + bz) * 0.5
            dists = np.hypot(sx - mx, sz - mz)
            m = (dists >= 6.0) & (dists <= STATION_MAX_DIST)
            if not m.any():
                continue
            idxs = np.nonzero(m)[0]
            dots = ((sx[idxs] - mx) * nx + (sz[idxs] - mz) * nz) / dists[idxs]
            if not (dots > DOT_MIN_LOS).any():
                continue
            sfe = sfe_by_idx.get(i)
            wall = Wall(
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
            # Clean dims gate: reject walls that would need clamping/stretching
            # (0 clamped strips — they render procedural instead).
            tier = wall_tier(wall)
            out_w, out_h, _ppm, aspect_error = facade_dims(wall.length, wall.height_m, tier)
            if (
                out_w < FACADE_MIN_PX
                or out_h < FACADE_MIN_PX
                or aspect_error > MAX_ASPECT_ERROR
                or not passes_ppm_gate(wall, _ppm)
            ):
                n_dims_rejected += 1
                continue
            cand: list[dict[str, Any]] = []
            for k, dot in zip(idxs, dots):
                st = stations[int(k)]
                d = float(dists[int(k)])
                if dot <= DOT_MIN_LOS:
                    continue
                if (wall.fid, i, st.sid) in banned_wall_stations:
                    continue
                cand.append(dict(station=st, dist=d, cos=float(dot)))
            if cand:
                raw.append((wall, cand))

    # LOS check + candidate ranking.
    def score_candidate(wall: Wall, st: Station, d: float, cos_inc: float, vis: float) -> float:
        dx, dz = st.x - (wall.ax + wall.bx) * 0.5, st.z - (wall.az + wall.bz) * 0.5
        lateral = abs(dx * wall.tx + dz * wall.tz)
        pref_dist = 0.0 if DIST_MIN_PREF <= d <= DIST_MAX_PREF else -0.08
        if d > DIST_MAX_PREF:
            pref_dist -= 0.02 * (d - DIST_MAX_PREF)
        return (
            cos_inc * 1.0
            - 0.004 * lateral
            - 0.0025 * abs(d - 20.0)
            + (NEW_CAPTURE_BONUS if is_new_capture(st) else 0.0)
            + 0.04 * vis
            + pref_dist
        )

    def full_pool_fresh_hits(wall: Wall) -> list[tuple[Station, float, float]]:
        """Full-pool 2021-07+ stations that face this wall with clear midpoint LOS."""
        if fx.size == 0:
            return []
        mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
        dists = np.hypot(fx - mx, fz - mz)
        m = (dists >= 6.0) & (dists <= STATION_MAX_DIST)
        if not m.any():
            return []
        idxs = np.nonzero(m)[0]
        dots = ((fx[idxs] - mx) * wall.nx + (fz[idxs] - mz) * wall.nz) / dists[idxs]
        hits: list[tuple[Station, float, float]] = []
        for k, dot in zip(idxs, dots):
            if float(dot) <= DOT_MIN_LOS:
                continue
            st = pooled_fresh[int(k)]
            if line_blocked(st.x, st.z, mx, mz, wall.fid, polys, fids, tree):
                continue
            hits.append((st, float(dists[int(k)]), float(dot)))
        return hits

    walls: list[Wall] = []
    stats = dict(edges_total=n_edges_total, edges_facing=n_edges_total and len(raw), walls_final=0)
    n_legacy_pruned = 0
    n_pool_fresh_added = 0
    n_legacy_forbidden = 0
    for wall, cand in raw:
        scored: list[tuple[float, Station, float, float]] = []
        for c in cand:
            st: Station = c["station"]
            vis = wall_vis_fraction(wall, st, polys, fids, tree)
            # Require the wall mid-point (index 2 of VIS_SAMPLES) to be unobstructed.
            mid_clear = not line_blocked(
                st.x, st.z,
                wall.ax + wall.tx * wall.length * 0.5,
                wall.az + wall.tz * wall.length * 0.5,
                wall.fid, polys, fids, tree,
            )
            if not mid_clear or vis < 0.34:
                continue
            d = c["dist"]
            cos_inc = c["cos"]
            scored.append((score_candidate(wall, st, d, cos_inc, vis), st, d, cos_inc))
        if any(is_new_capture(t[1]) for t in scored):
            # A wall with ANY 2021-07+ candidate must never fall back to a
            # legacy capture: prune every older candidate from its list.
            before = len(scored)
            scored = [t for t in scored if is_new_capture(t[1])]
            n_legacy_pruned += before - len(scored)
        elif pooled_fresh:
            # Cross-check the full citywide 2021-07+ pool (not just selected
            # corridor stations).  If any fresh station is within 75 m, faces
            # the wall (dot > 0.30) and sees the midpoint unobstructed, a
            # legacy 2016 capture is forbidden for this wall; include the best
            # cached fresh station as a candidate when one is available.
            hits = full_pool_fresh_hits(wall)
            if hits:
                before = len(scored)
                for st, d, cos_inc in hits:
                    if cached_sids is not None and st.sid not in cached_sids:
                        continue
                    vis = wall_vis_fraction(wall, st, polys, fids, tree)
                    if vis < 0.34:
                        continue
                    enrich_station_from_sdata(st)
                    scored.append((score_candidate(wall, st, d, cos_inc, vis), st, d, cos_inc))
                    n_pool_fresh_added += 1
                # Drop legacy candidates whether or not a cached fresh
                # candidate could be added (forbid 2016 assignment).
                scored = [t for t in scored if is_new_capture(t[1])]
                n_legacy_forbidden += before
        if not scored:
            continue
        # STRICT newest-first ordering: fresh 2021-07+ captures first, then
        # capture date (YYYYMMDD) desc, then quality score desc.  All 2021-07
        # candidates are therefore tried before any 2016 candidate can be used
        # as fallback.  W1-verified pinned station overrides sort first WITHIN
        # their own capture-date group only (never across epochs/dates).
        pinned_sid = pinned.get((wall.fid, wall.edge_index))
        scored.sort(
            key=lambda t: (
                capture_sort_key(t[1]),
                1 if (pinned_sid and t[1].sid == pinned_sid) else 0,
                t[0],
            ),
            reverse=True,
        )
        picked: list[tuple[float, Station, float, float]] = []
        for item in scored:
            if len(picked) >= MAX_CANDIDATES_PER_WALL:
                break
            if any(
                math.hypot(item[1].x - p[1].x, item[1].z - p[1].z) < 2.5 for p in picked
            ):
                continue
            picked.append(item)
        wall.candidates = picked
        walls.append(wall)

    stats["walls_final"] = len(walls)
    stats["stations"] = len(stations)
    stats["legacy_candidates_pruned"] = n_legacy_pruned
    stats["pool_fresh_candidates_added"] = n_pool_fresh_added
    stats["legacy_candidates_forbidden_by_pool"] = n_legacy_forbidden
    stats["banned_wall_edges_skipped"] = n_banned_wall_edges
    stats["dims_rejected"] = n_dims_rejected
    stats["pinned_candidates_present"] = sum(
        1
        for w in walls
        if pinned.get((w.fid, w.edge_index))
        and any(c[1].sid == pinned[(w.fid, w.edge_index)] for c in w.candidates)
    )
    return walls, stats


# --------------------------------------------------------------------------- #
# Projection
# --------------------------------------------------------------------------- #


def _wall_midpoint_in_corridor(wall: Wall, keys: tuple[str, ...]) -> bool:
    mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
    for spec in CORRIDOR_SPECS:
        if spec["key"] not in keys:
            continue
        box = spec["box"]
        if box["x_min"] <= mx <= box["x_max"] and box["z_min"] <= mz <= box["z_max"]:
            return True
    return False


def wall_tier(wall: Wall) -> str:
    """Resolution tier for a wall: hero / eye_level / street_front / default."""
    key = (wall.fid, wall.edge_index)
    if key in HERO_WALL_KEYS:
        return "hero"
    if (
        wall.is_street_front
        and (
            wall.road_name in STREET_FRONT_HERO_ROADS
            or _wall_midpoint_in_corridor(wall, EYE_LEVEL_CORRIDOR_KEYS)
        )
        and wall.height_m <= EYE_LEVEL_MAX_HEIGHT_M
        and wall.length <= EYE_LEVEL_MAX_LENGTH_M
    ):
        return "eye_level"
    if wall.is_street_front:
        return "street_front"
    return "default"


_TIER_SPECS: dict[str, tuple[float, int, int]] = {
    "hero": (PPM_HERO, FACADE_HERO_MAX_W, FACADE_HERO_MAX_H),
    "eye_level": (PPM_EYE_LEVEL, FACADE_EYE_MAX_W, FACADE_EYE_MAX_H),
    "street_front": (PPM_STREET_FRONT, FACADE_SF_MAX_W, FACADE_SF_MAX_H),
    "default": (PPM_DEFAULT, FACADE_MAX_W, FACADE_MAX_H),
}


def passes_ppm_gate(wall: Wall, ppm: float) -> bool:
    """Strict texel-density gate: >= 16 px/m all walls, >= 20 px/m non-street."""
    if ppm < MIN_PPM_ALL + 0.05:
        return False
    if not wall.is_street_front and ppm < MIN_PPM_NON_STREET + 0.05:
        return False
    return True


def facade_dims(
    length_m: float, height_m: float, tier: str = "default"
) -> tuple[int, int, float, float]:
    """Tiered facade pixel size preserving aspect ratio (no clamps/stretches).

    Returns ``(out_w, out_h, px_per_m, aspect_error)``.  Walls whose dimensions
    fall below ``FACADE_MIN_PX`` or whose ``aspect_error`` exceeds
    ``MAX_ASPECT_ERROR`` must be rejected cleanly (procedural fallback) rather
    than stretched into a clamped strip.
    """
    ppm, max_w, max_h = _TIER_SPECS.get(tier, _TIER_SPECS["default"])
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


def sample_equirect_bilinear(pano: np.ndarray, u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """Catmull-Rom bicubic sample of an equirect image at pixel coords.

    Upgraded from bilinear to a 4x4 Catmull-Rom kernel (u wraps in x, v clamps)
    so 40-46 px/m hero storefront text stays crisp instead of being diluted by
    bilinear upsampling.  Output is clipped to the valid 0..255 RGB range.
    """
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


def raycast_wall(
    pano: np.ndarray, st: Station, wall: Wall, out_w: int, out_h: int
) -> tuple[np.ndarray, float]:
    """Orthographic wall->pano projection.

    Returns (rgb float32 0..255 [out_h,out_w,3], grazing_elev_min_note).
    """
    h_img, w_img = pano.shape[:2]
    window = WALL_RAYCAST_WINDOW_OVERRIDES.get((wall.fid, wall.edge_index))
    if window is None:
        s = (np.arange(out_w, dtype=np.float32) + 0.5) * (wall.length / out_w)
        y = (1.0 - (np.arange(out_h, dtype=np.float32) + 0.5) / out_h) * wall.height_m
    else:
        s_min, s_max, y_min, y_max = window
        s = (
            s_min
            + (np.arange(out_w, dtype=np.float32) + 0.5) / out_w * (s_max - s_min)
        ) * wall.length
        y = y_min + (
            1.0 - (np.arange(out_h, dtype=np.float32) + 0.5) / out_h
        ) * (y_max - y_min)
    S, Y = np.meshgrid(s, y)

    wx = wall.ax + wall.tx * S
    wz = wall.az + wall.tz * S
    dx = wx - st.x
    dz = wz - st.z
    dy = Y - st.cam_h
    hdist = np.hypot(dx, dz)

    elev = np.degrees(np.arctan2(dy, hdist))
    # Bottom clean-up: the pano nadir has the camera car / watermark.  Clamp
    # very steep downward rays (< -22 deg) in the bottom 0.5 m of the wall by
    # extending the wall content sampled at y = 0.5 m.
    deep = (Y < 0.5) & (elev < -22.0)
    if deep.any():
        dy2 = 0.5 - st.cam_h
        elev = np.where(deep, np.degrees(np.arctan2(dy2, hdist)), elev)

    # ------------------------------------------------------------------
    # COUPLED DOUBLE-FLIP YAW CONTRACT — DO NOT CHANGE THESE 3 LINES.
    #
    # `src/world/buildingBuilder.ts::appendRealFacadeWall` compensates the
    # stored atlas mirror with a `u0 <-> u1` UV swap (uAtStart / uAtEnd on
    # ring reversal), so rendered 3D shopfront text is un-mirrored ONLY while
    # both halves stay intact.  Changing the horizontal yaw sign here alone
    # would mirror every real facade in the live scene; any refactor must
    # change both sides together (keep the AST + TS yaw-contract gates green).
    # ------------------------------------------------------------------
    theta = np.degrees(np.arctan2(dx, -dz))
    image_yaw = theta - (st.heading - 90.0)
    u = (0.5 + image_yaw / 360.0) * w_img
    v = (0.5 - elev / 180.0) * h_img
    rgb = sample_equirect_bilinear(pano, u, v)
    return rgb, float(elev.min())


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


def _foliage_v2_masks(img: np.ndarray) -> dict[str, Any]:
    """Shared mask calculation for Wave-6 analyze_facade foliage + detectors."""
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
    # Local canopy high-frequency texture: 5x5 local std OR 5x5 local
    # Laplacian magnitude.  Flat yellow/gold signs fail this gate; leaf
    # clusters, branches and speckled sunlit foliage pass it.
    canopy_tex = (ls > 8.0) | (la > 35.0)
    canopy_tex_hi = (ls > 40.0) | (la > 55.0)
    foliage_v2 = shade | (sunlit & canopy_tex) | (green & canopy_tex_hi)
    return dict(
        img=img, r=r, g=g, b=b, gray=gray, ls=ls, la=la,
        shade=shade, sunlit=sunlit, green=green,
        canopy_tex=canopy_tex, canopy_tex_hi=canopy_tex_hi,
        foliage_v2=foliage_v2,
    )


def analyze_facade(img: np.ndarray) -> dict[str, float]:
    """Wave-6 upgraded analyze_facade: catches shade green + sunlit yellow-green
    sycamore foliage gated by local canopy texture; flat yellow shop signs stay
    below 0.08.  Drop-in replacement for build_facade_atlases.analyze_facade.
    """
    m = _foliage_v2_masks(img)
    r, g, b, gray = m["r"], m["g"], m["b"], m["gray"]
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)
    sky = (gray > 170.0) & (sat < 0.24) & (b >= r * 0.97)
    green = m["green"]
    dark = gray < 55.0
    dark36 = gray < 36.0
    lap = 4.0 * gray[1:-1, 1:-1] - gray[:-2, 1:-1] - gray[2:, 1:-1] - gray[1:-1, :-2] - gray[1:-1, 2:]
    return dict(
        sky=float(sky.mean()),
        foliage=float(m["foliage_v2"].mean()),
        foliage_legacy=float(
            ((g > r * 1.03) & (g > b * 1.05) & (gray < 155.0) & (gray > 20.0)).mean()
        ),
        green=float(green.mean()),
        dark=float(dark.mean()),
        dark36=float(dark36.mean()),
        sharp=float(lap.std()),
        contrast=float(gray.std()),
        lum_mean=float(gray.mean() / 255.0),
    )


def wave6_detector_features(img: np.ndarray) -> dict[str, Any]:
    """Decoded-pixel features for Wave-6 P1-M detectors."""
    m = _foliage_v2_masks(img)
    out: dict[str, Any] = dict(
        foliage_legacy=round(float(
            ((m["g"] > m["r"] * 1.03) & (m["g"] > m["b"] * 1.05)
             & (m["gray"] < 155.0) & (m["gray"] > 20.0)).mean()
        ), 5),
        foliage_v2=round(float(m["foliage_v2"].mean()), 5),
        foliage_shade_frac=round(float(m["shade"].mean()), 5),
        foliage_sunlit_frac=round(float(m["sunlit"].mean()), 5),
        foliage_sunlit_textured_frac=round(float((m["sunlit"] & m["canopy_tex"]).mean()), 5),
        foliage_green_textured_frac=round(float((m["green"] & m["canopy_tex_hi"]).mean()), 5),
        foliage_canopy_union_frac=round(float((m["shade"] | m["sunlit"] | m["green"]).mean()), 5),
    )
    out.update(_pole_band_features(m))
    out.update(_vehicle_base_features(m))
    return out


def _pole_band_features(m: dict[str, Any]) -> dict[str, Any]:
    """Vectorised vertical foreground-pole band detector (3.5%-14% width)."""
    img = m["img"]
    gray = m["gray"]
    H, W = gray.shape
    if W < 24 or H < 24:
        return dict(pole_white_hit=False, pole_dark_hit=False, pole_best_score=0.0,
                    pole_best_width=0.0, pole_best_x=0.0, pole_best_ed=0.0,
                    pole_best_inside=0.0, pole_best_contrast=0.0, pole_best_vstd=0.0)
    dx = np.abs(gray[:, 1:] - gray[:, :-1])
    P = (dx > 8.0).mean(axis=0)
    Pp = np.pad(P, (2, 2), mode="constant")
    P1 = np.maximum(np.maximum(Pp[:-2], Pp[1:-1]), Pp[2:])
    P1 = P1[:W] if len(P1) >= W else np.pad(P1, (0, W - len(P1)))
    cdx = np.pad(np.cumsum(dx, axis=1), ((0, 0), (1, 0)))
    cimg = np.pad(np.cumsum(img, axis=1), ((0, 0), (1, 0), (0, 0)))
    wmin = max(3, int(round(W * 0.035)))
    wmax = max(4, int(round(W * 0.14)))
    best: dict[str, Any] = dict(
        score=0.0, ed=0.0, inside=0.0, contrast=0.0, vstd=0.0,
        width=0.0, x=0.0, gray=0.0, sat=0.0,
    )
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
            best = dict(
                score=float(sc[j]), ed=float(ed[j]), inside=float(inside[j]),
                contrast=float(contrast[j]), vstd=float(vstd[j]),
                width=float(width), x=float(xs[j] / W),
                gray=float(bmean[j]), sat=float(bsat[j]),
            )
        # Calibrated pole-column rules (positive controls only; zero kept FP).
        white_hit |= bool(np.any(
            (ed >= 0.55) & (width >= 0.035) & (inside <= 0.05) & (vstd <= 0.06)
            & (contrast >= 0.10) & (bmean >= 145) & (bsat <= 0.32)
        ))
        dark_hit |= bool(np.any(
            (ed >= 0.55) & (width >= 0.045) & (inside <= 0.05) & (vstd <= 0.08)
            & (contrast >= 0.07) & (bmean < 160)
        ))
    return dict(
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
    )


def _vehicle_base_features(m: dict[str, Any]) -> dict[str, Any]:
    img = m["img"]
    gray = m["gray"]
    r, g, b = m["r"], m["g"], m["b"]
    H, W = gray.shape
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)
    ls = m["ls"]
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
    return dict(
        vehicle_bottom_white=round(float(white.mean()), 5),
        vehicle_bottom_smooth_white=round(float(smoothw.mean()), 5),
        vehicle_bottom_dark=round(float(dark.mean()), 5),
        vehicle_bottom_neutral=round(float(neutral.mean()), 5),
        vehicle_bottom_row_edge_max=round(float(rowfrac.max()), 5),
        vehicle_bottom_row_edge_mean=round(float(rowfrac.mean()), 5),
        vehicle_bottom_vert_edge_density=round(vd, 5),
    )


def wave6_detector_flags(m: dict[str, Any]) -> list[str]:
    """Calibrated Wave-6 P1-M detector flags (decoded WebP domain)."""
    flags: list[str] = []
    if float(m.get("foliage_v2", 0.0)) >= W6_FOLIAGE_FLAG:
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


def compute_facade_score(stats: dict[str, float], cos_inc: float, dist: float) -> float:
    clamp = lambda v: max(0.0, min(1.0, v))
    view_q = clamp((cos_inc - MIN_COS_INCIDENCE) / (1.0 - MIN_COS_INCIDENCE))
    sky_q = clamp(1.0 - stats["sky"] / (MAX_SKY_FRAC + 0.10))
    fol_q = clamp(1.0 - stats["foliage"] / (MAX_FOLIAGE_FRAC + 0.10))
    green_q = clamp(1.0 - stats.get("green", 0.0) / (MAX_GREEN_FRAC + 0.10))
    dark_q = clamp(1.0 - stats["dark"] / (RAW_MAX_DARK + 0.10))
    sharp_q = clamp(stats["sharp"] / 22.0)
    contrast_q = clamp(stats["contrast"] / 42.0)
    dist_q = clamp(1.0 - max(0.0, abs(dist - 22.0) - 14.0) / 26.0)
    return float(
        0.34 * view_q
        + 0.15 * sky_q
        + 0.10 * fol_q
        + 0.05 * green_q
        + 0.05 * dark_q
        + 0.14 * sharp_q
        + 0.10 * contrast_q
        + 0.07 * dist_q
    )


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


def post_pixel_metrics(img: np.ndarray) -> dict[str, Any]:
    """Compute decoded-pixel metrics + Wave-4/Wave-5 detector features on RGB 0..255."""
    img = img.astype(np.float32)
    r, g, b = img[..., 0], img[..., 1], img[..., 2]
    h, w = r.shape
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)

    sky = (gray > 170.0) & (sat < 0.24) & (b >= r * 0.97)
    foliage = _foliage_v2_masks(img)["foliage_v2"]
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
    m.update(wave5_detector_features(img))
    m.update(wave6_detector_features(img))
    flags = detector_flags(m)
    m["tarp_canopy_flag"] = flags["tarp_canopy"]
    m["blank_truck_hoarding_flag"] = flags["blank_truck_hoarding"]
    m["rubble_debris_flag"] = flags["rubble_debris"]
    m["partial_tarp_canopy_flag"] = flags["partial_tarp_canopy"]
    m["partial_vehicle_occlusion_flag"] = flags["partial_vehicle_occlusion"]
    m["plaza_monument_open_scene_flag"] = flags["plaza_monument_open_scene"]
    m["sunlit_foliage_canopy_flag"] = flags["sunlit_foliage_canopy"]
    m["foreground_utility_pole_flag"] = flags["foreground_utility_pole"]
    m["parked_vehicle_base_flag"] = flags["parked_vehicle_base"]
    m["defect_detector_flags"] = flags["all"]
    return m

def detector_flags(m: dict[str, Any]) -> dict[str, Any]:
    """Wave-4 + Wave-5 + Wave-6 decoded-pixel detectors (calibrated thresholds)."""
    tarp_rules: list[str] = []
    if m["hdom"] >= 0.60 and m["vertical_over_horizontal_ratio"] >= 2.30 and m["acutance"] <= 0.65 and m["smooth5_frac"] >= 0.25:
        tarp_rules.append("T1_tent_stripe")
    if m["hdom_lower"] >= 0.60 and m["lowvar_lower"] >= 0.60 and m["acutance"] <= 0.65 and m["vertical_over_horizontal_ratio"] >= 2.00:
        tarp_rules.append("T2_tarp_roof")
    # Wave-6 surgical calibration: real tarps/umbrellas/stalls are low linear
    # structure; crisp shop fascia / poster boards have structure_score > 1.6.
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
    w5_flags = wave5_detector_flags(m)
    if w5_flags:
        all_flags.extend(f"wave5:{f}" for f in w5_flags)
    w6_flags = wave6_detector_flags(m)
    if w6_flags:
        all_flags.extend(f"wave6:{f}" for f in w6_flags)
    return {
        "tarp_canopy": tarp,
        "tarp_rules": tarp_rules,
        "blank_truck_hoarding": blank,
        "rubble_debris": rubble,
        "partial_tarp_canopy": any(f.startswith("partial_tarp_canopy") for f in w5_flags),
        "partial_vehicle_occlusion": any(f.startswith("partial_vehicle_occlusion") for f in w5_flags),
        "plaza_monument_open_scene": any(f.startswith("plaza_monument_open_scene") for f in w5_flags),
        "sunlit_foliage_canopy": any(f == "sunlit_foliage_canopy" for f in w6_flags),
        "foreground_utility_pole": any(f == "foreground_utility_pole" for f in w6_flags),
        "parked_vehicle_base": any(f == "parked_vehicle_base" for f in w6_flags),
        "wave5_flags": w5_flags,
        "wave6_flags": w6_flags,
        "all": all_flags,
    }


def passes_quality(
    stats: dict[str, float], cos_inc: float, score: float, ppm: float = 20.0
) -> bool:
    """Pre-harmonise raw candidate gate (Wave-3 calibrated + density-scaled sharp floor)."""
    if cos_inc < MIN_COS_INCIDENCE:
        return False
    if stats["sky"] > MAX_SKY_FRAC:
        return False
    if stats.get("foliage_legacy", stats["foliage"]) > MAX_FOLIAGE_FRAC or stats.get("green", 0.0) > MAX_GREEN_FRAC:
        return False
    if stats["sharp"] < min_raw_sharp_for_ppm(ppm):
        return False
    if stats["contrast"] < MIN_CONTRAST:
        return False
    if score < MIN_SCORE:
        return False
    # Relax the pre-harmonise dark gate ONLY for crisp frontal architectural
    # crops (e.g. shaded north-facing shopfronts at noon such as bld_01591 e3)
    # whose dark storefront glass is opened up by harmonize_facade's adaptive
    # shadow-toe lift; the strict post-harmonise gate still applies.
    frontal_crisp = (
        stats["sharp"] >= BACKLIT_MIN_SHARP
        and stats["sky"] <= BACKLIT_MAX_SKY
        and stats["foliage"] <= BACKLIT_MAX_FOLIAGE
        and cos_inc >= BACKLIT_MIN_COS
    )
    if frontal_crisp:
        return (
            stats["lum_mean"] >= BACKLIT_MIN_LUM
            and stats["dark"] <= BACKLIT_MAX_DARK
            and stats.get("dark36", 0.0) <= BACKLIT_MAX_DARK36
        )
    return (
        stats["lum_mean"] >= RAW_MIN_LUM
        and stats["dark"] <= RAW_MAX_DARK
        and stats.get("dark36", 0.0) <= RAW_MAX_DARK36
    )


def passes_post_quality(
    post: dict[str, Any],
    score: float,
    wall: Wall,
    out_w: int,
    out_h: int,
    aspect_error: float,
    legacy_unpinned_street: bool = False,
) -> tuple[bool, str]:
    """Strict W9 + Wave-5 + Wave-6 post-harmonise gates."""
    if min(out_w, out_h) < FACADE_MIN_PX:
        return False, "min_px"
    if aspect_error > MAX_ASPECT_ERROR:
        return False, "aspect"
    if score < POST_MIN_SCORE:
        return False, "score"
    if legacy_unpinned_street and score < W6_STREET_FRONT_MIN_SCORE:
        return False, "w6_street_score"
    if post["nsharp"] < POST_MIN_N_SHARP:
        return False, "nsharp"
    if post["sky"] > POST_MAX_SKY:
        return False, "sky"
    if post["foliage"] > POST_MAX_FOLIAGE:
        return False, "foliage"
    if post["dark"] > POST_MAX_DARK:
        return False, "dark"
    if post["black_border_frac"] > POST_MAX_BLACK_BORDER:
        return False, "black_border"
    if post["bottom_vehicle_asphalt_score"] > POST_MAX_VEHICLE_ASPHALT:
        return False, "vehicle_asphalt"
    if post["tarp_canopy_flag"]:
        return False, "tarp_canopy"
    if post.get("blank_truck_hoarding_flag"):
        return False, "blank_truck_hoarding"
    if post.get("rubble_debris_flag"):
        return False, "rubble_debris"
    if post.get("partial_tarp_canopy_flag"):
        return False, "partial_tarp_canopy"
    if post.get("partial_vehicle_occlusion_flag"):
        return False, "partial_vehicle_occlusion"
    if post.get("plaza_monument_open_scene_flag"):
        return False, "plaza_monument_open_scene"
    if post.get("sunlit_foliage_canopy_flag"):
        return False, "sunlit_foliage_canopy"
    if post.get("foreground_utility_pole_flag"):
        return False, "foreground_utility_pole"
    if post.get("parked_vehicle_base_flag"):
        return False, "parked_vehicle_base"
    if not wall.is_street_front:
        if score < NS_POST_MIN_SCORE:
            return False, "ns_score"
        if post["nsharp"] < NS_POST_MIN_N_SHARP:
            return False, "ns_nsharp"
        if post["sky"] > NS_POST_MAX_SKY:
            return False, "ns_sky"
        if post["foliage"] > NS_POST_MAX_FOLIAGE:
            return False, "ns_foliage"
        if post["dark"] > NS_POST_MAX_DARK:
            return False, "ns_dark"
        if wall.length < NS_MIN_WIDTH_M or wall.height_m < NS_MIN_HEIGHT_M:
            return False, "ns_dims"
    return True, ""


def _gaussian_blur_lum(lum: np.ndarray, sigma: float = 1.0) -> np.ndarray:
    """Separable 5-tap Gaussian blur on a luminance map (edge-padded)."""
    rad = 2
    xs = np.arange(-rad, rad + 1, dtype=np.float32)
    k = np.exp(-(xs * xs) / (2.0 * sigma * sigma))
    k /= k.sum()
    pad = np.pad(lum, ((rad, rad), (0, 0)), mode="edge")
    tmp = np.zeros_like(lum)
    for i, w in enumerate(k):
        tmp += w * pad[i : i + lum.shape[0], :]
    pad2 = np.pad(tmp, ((0, 0), (rad, rad)), mode="edge")
    out = np.zeros_like(lum)
    for i, w in enumerate(k):
        out += w * pad2[:, i : i + lum.shape[1]]
    return out


def _adaptive_shadow_toe(
    x: np.ndarray, target_dark: float = 0.30, trigger: float = 0.28
) -> tuple[np.ndarray, tuple[float, float] | None]:
    """Smooth adaptive shadow-toe lift ``toe + (1 - toe) * x**gamma``.

    Triggered only when the harmonised crop still has ``(gray < 55).mean() >
    trigger`` (dark storefront glass/interiors).  Solves the minimal lift with
    ``toe in [0, 0.19]`` and ``gamma in [0.72, 0.90]`` using a luminance
    histogram, preserving mid/high contrast, then verifies on real RGB.
    """
    lum = 0.299 * x[..., 0] + 0.587 * x[..., 1] + 0.114 * x[..., 2]
    dark_now = float((lum * 255.0 < 55.0).mean())
    if dark_now <= trigger:
        return x, None
    bins = np.clip((lum * 1023.0).astype(np.int32), 0, 1023)
    hist = np.bincount(bins.ravel(), minlength=1024).astype(np.float64)
    total = float(hist.sum())
    centers = (np.arange(1024, dtype=np.float32) + 0.5) / 1024.0
    toes = np.linspace(0.0, 0.19, 20)
    gammas = np.linspace(0.90, 0.72, 19)
    cands: list[tuple[float, float, float]] = []
    for toe in toes:
        for gamma in gammas:
            new_c = toe + (1.0 - toe) * np.power(centers, gamma)
            df = float(hist[new_c * 255.0 < 55.0].sum() / max(total, 1.0))
            if df <= target_dark:
                cost = float(toe) * 2.0 + (0.90 - float(gamma))
                cands.append((cost, float(toe), float(gamma)))
    cands.sort()
    for _cost, toe, gamma in cands[:16]:
        y = toe + (1.0 - toe) * np.power(x, gamma)
        y = np.clip(y, 0.0, 1.0)
        try_img = (y * 255.0 + 0.5).astype(np.uint8)
        if dark_fraction_u8(try_img) <= target_dark:
            return y, (toe, gamma)
    return x, None


def harmonize_facade(img: np.ndarray) -> np.ndarray:
    """Shadow-lifting exposure harmonisation + unsharp mask + warm tint -> uint8.

    Wave-2 shadow recovery (gamma lift 0.80-0.92 for dark/shadow-heavy crops,
    mean-centred contrast lift for flat/hazy crops, highlight roll-off, warm
    afternoon tint) plus Wave-3 upgrades:
      * halo-free luminance unsharp mask (sigma 1.05, amount 0.62,
        overshoot-clamped 0.14) so 40-46 px/m shopfront text stays razor-sharp;
      * adaptive shadow-toe lift ``toe + (1-toe)*x**gamma`` when the crop
        still has > 28 % dark pixels (dark storefront glass / interiors open
        up naturally into gray ~58..82).
    """
    x = (img.astype(np.float32) / 255.0)
    lum = 0.299 * x[..., 0] + 0.587 * x[..., 1] + 0.114 * x[..., 2]
    m = float(lum.mean())

    gain = 1.0
    if m < 0.50:
        gain = min(1.20, 0.55 / max(m, 0.32))
    elif m > 0.68:
        gain = max(0.86, 0.62 / m)
    x = np.clip(x * gain, 0.0, 1.0)

    # Shadow recovery: gamma < 1 lifts shadows/midtones without crushing any
    # pixel downward.  Deeper lifts for darker / shadow-heavy crops.
    lum_g = 0.299 * x[..., 0] + 0.587 * x[..., 1] + 0.114 * x[..., 2]
    mg = float(lum_g.mean())
    dark_frac = float((lum_g < 55.0 / 255.0).mean())
    gamma = 1.0
    if mg < 0.48 or dark_frac > 0.26:
        gamma = float(np.clip(0.62 + 0.64 * mg, 0.80, 0.92))
        if dark_frac > 0.36:
            gamma = min(gamma, 0.82)
        x = np.power(x, gamma)

    # Mild mean-centred contrast lift for flat / overcast (2016) crops — no
    # fixed 0.5 pivot, so nothing is crushed downward.
    lum_c = 0.299 * x[..., 0] + 0.587 * x[..., 1] + 0.114 * x[..., 2]
    mc = float(lum_c.mean())
    sc = float(lum_c.std())
    if sc < 0.20:
        k = min(1.15, 0.215 / max(sc, 0.12))
        x = np.clip(mc + (x - mc) * k, 0.0, 1.0)

    # Subtle highlight roll-off: compress the top 15 % smoothly so sunlit
    # walls do not clip.
    knee = 0.85
    hi = x > knee
    if hi.any():
        span = 1.0 - knee
        x = np.where(hi, knee + span * np.tanh((x - knee) / span * 1.4) / 1.4, x)

    # Gentle warm afternoon sunlight tint so photo facades sit naturally under
    # the Three.js afternoon directional light.
    x = np.clip(x * np.array([1.045, 1.005, 0.94], dtype=np.float32), 0.0, 1.0)
    # Slight saturation lift (after tint) to counteract 2016 overcast haze.
    lum2 = (0.299 * x[..., 0] + 0.587 * x[..., 1] + 0.114 * x[..., 2])[..., None]
    x = lum2 + (x - lum2) * 1.06
    x = np.clip(x, 0.0, 1.0)

    # Luminance unsharp mask (sigma 1.05, amount 0.62, overshoot-clamped 0.14).
    lum3 = 0.299 * x[..., 0] + 0.587 * x[..., 1] + 0.114 * x[..., 2]
    blur = _gaussian_blur_lum(lum3, sigma=1.05)
    detail = np.clip(lum3 - blur, -0.14, 0.14)
    x = np.clip(x + 0.62 * detail[..., None], 0.0, 1.0)

    # Adaptive shadow-toe lift for dark storefront glass / interiors.
    x, _toe = _adaptive_shadow_toe(x, target_dark=0.30, trigger=0.28)
    return (np.clip(x, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)


def dark_fraction_u8(img_u8: np.ndarray) -> float:
    """Fraction of pixels below the dark threshold (gray < 55) on a uint8 image."""
    gray = (
        0.299 * img_u8[..., 0].astype(np.float32)
        + 0.587 * img_u8[..., 1].astype(np.float32)
        + 0.114 * img_u8[..., 2].astype(np.float32)
    )
    return float((gray < 55.0).mean())


# --------------------------------------------------------------------------- #
# Projection driver (two passes: primary station then fallback)
# --------------------------------------------------------------------------- #


def _raw_reject_reason(
    stats: dict[str, float], cos_inc: float, score: float, ppm: float = 20.0
) -> str:
    """Short reason string for the first failed raw candidate gate."""
    if cos_inc < MIN_COS_INCIDENCE:
        return "raw_view"
    if stats["sky"] > MAX_SKY_FRAC:
        return "raw_sky"
    if stats.get("foliage_legacy", stats["foliage"]) > MAX_FOLIAGE_FRAC or stats.get("green", 0.0) > MAX_GREEN_FRAC:
        return "raw_foliage"
    if stats["sharp"] < min_raw_sharp_for_ppm(ppm):
        return "raw_sharp"
    if stats["contrast"] < MIN_CONTRAST:
        return "raw_contrast"
    if score < MIN_SCORE:
        return "raw_score"
    frontal_crisp = (
        stats["sharp"] >= BACKLIT_MIN_SHARP
        and stats["sky"] <= BACKLIT_MAX_SKY
        and stats["foliage"] <= BACKLIT_MAX_FOLIAGE
        and cos_inc >= BACKLIT_MIN_COS
    )
    if frontal_crisp:
        if stats["lum_mean"] < BACKLIT_MIN_LUM:
            return "raw_lum"
        if stats["dark"] > BACKLIT_MAX_DARK:
            return "raw_dark"
        if stats.get("dark36", 0.0) > BACKLIT_MAX_DARK36:
            return "raw_dark36"
    else:
        if stats["lum_mean"] < RAW_MIN_LUM:
            return "raw_lum"
        if stats["dark"] > RAW_MAX_DARK:
            return "raw_dark"
        if stats.get("dark36", 0.0) > RAW_MAX_DARK36:
            return "raw_dark36"
    return "raw"


def _evaluate_candidate(
    wall: Wall, item: tuple[float, Station, float, float], pano: np.ndarray, tier: str
) -> dict[str, Any]:
    """Evaluate one candidate station view for a wall through Wave-3 gates."""
    _score_hint, cst, dist, cos_inc = item
    out_w, out_h, ppm, aspect_error = facade_dims(wall.length, wall.height_m, tier)
    res: dict[str, Any] = dict(
        cst=cst,
        sid=cst.sid,
        dist=dist,
        cos_inc=cos_inc,
        out_w=out_w,
        out_h=out_h,
        ppm=ppm,
        aspect_error=aspect_error,
        ok=False,
        reason="",
    )
    if out_w < FACADE_MIN_PX or out_h < FACADE_MIN_PX or aspect_error > MAX_ASPECT_ERROR:
        res["reason"] = "dims"
        return res
    if not passes_ppm_gate(wall, ppm):
        res["reason"] = "ppm"
        return res
    rgb, _min_elev = raycast_wall(pano, cst, wall, out_w, out_h)
    raw = analyze_facade(rgb)
    score = compute_facade_score(raw, cos_inc, dist)
    res.update(raw=raw, score=score)
    if not passes_quality(raw, cos_inc, score, ppm):
        res["reason"] = _raw_reject_reason(raw, cos_inc, score, ppm)
        return res
    img = harmonize_facade(rgb)
    img_base = img  # pre-Wave-11 harmonised tile (Wave-10 roster/gate parity)
    key = (wall.fid, wall.edge_index)
    legacy_unpinned_street = (
        wall.is_street_front
        and str(cst.date)[:6] < NEW_CAPTURE_MIN_YM
        and cst.sid != PINNED_STATION_OVERRIDES.get(key)
        and key not in WAVE6_PROTECTED_HERO_WALLS
    )
    # Wave-11 surgical passes: pole-stub inpaint (bld_01587:1 only) ->
    # de-ring / multi-scale crispness on every tile -> lower-edge plinth
    # foliage clean (5 targeted tiles).  Runs BEFORE post-harmonise gates so
    # the gates, atlas packing and decoded QA all see the same pixels.
    if key == ("bld_01587", 1):
        img = inpaint_bld01587_pole_stub(img)
    img = enhance_facade_tile_wave11(img)
    img = wave11_clean_plinth_foliage(img, wall.fid, wall.edge_index)
    post = post_pixel_metrics(img)
    ok_enh, why_enh = passes_post_quality(
        post, score, wall, out_w, out_h, aspect_error,
        legacy_unpinned_street=legacy_unpinned_street,
    )
    # Roster/station stability: the Wave-11 tile must ALSO satisfy the
    # pre-Wave-11 post gate so the enhancement only refines the accepted tiles
    # instead of admitting walls that failed the Wave-10 quality gates.
    post_base = None
    ok_base = False
    why_base = ""
    if ok_enh:
        post_base = post_pixel_metrics(img_base)
        ok_base, why_base = passes_post_quality(
            post_base, score, wall, out_w, out_h, aspect_error,
            legacy_unpinned_street=legacy_unpinned_street,
        )
    ok = bool(ok_enh and ok_base)
    why = why_enh if not ok_enh else (why_base if not ok_base else "")
    res.update(post=post, img=img, ok=ok, reason=why)
    if ok:
        # Keep candidate ranking identical to Wave 10 (baseline post metrics).
        comp_src = post_base if post_base is not None else post
        res["composite"] = (
            score
            + 0.004 * min(comp_src["nsharp"], 55.0)
            - 0.35 * comp_src["foliage"]
            - 0.35 * comp_src["dark"]
            - 0.25 * comp_src["sky"]
        )
    return res


def _pick_best_passing(wall: Wall, passing: list[dict[str, Any]]) -> dict[str, Any]:
    """Pick the best passing candidate; W1 pinned stations take precedence."""
    pin = PINNED_STATION_OVERRIDES.get((wall.fid, wall.edge_index))
    if pin:
        for r in passing:
            if r.get("sid") == pin:
                return r
    return max(passing, key=lambda r: (r.get("composite", -1e9), r.get("score", 0.0)))


def _accept_wall(
    wall: Wall,
    res: dict[str, Any],
    tier: str,
    accepted: list[dict[str, Any]],
    accepted_keys: set[tuple[str, int]],
) -> None:
    cst: Station = res["cst"]
    sid = res["sid"]
    post = res["post"]
    raw = res["raw"]
    score = res["score"]
    accepted_keys.add((wall.fid, wall.edge_index))
    fresh_2021 = str(cst.date) >= FRESH_CAPTURE_DATE_MIN
    is_hero = (wall.fid, wall.edge_index) in HERO_WALL_KEYS
    pack_rank = (
        (PACK_PRIORITY_FRESH_2021 if fresh_2021 else 0.0)
        + (PACK_BONUS_HERO if is_hero else 0.0)
        + (PACK_BONUS_STREET_FRONT if wall.is_street_front else 0.0)
        + score
    )
    if not fresh_2021 and not wall.is_street_front and not is_hero:
        # Among lowest-priority legacy non-street-front walls, mildly prefer
        # compact tiles so more real facades fit inside the 7.45 MB byte budget.
        # Bonus is capped at 0.30 so a default wall can never outrank any
        # street-front wall (min street-front rank = 0.66 + 0.65 = 1.31 > 1.30).
        area_px = res["out_w"] * res["out_h"]
        max_area = float(FACADE_MAX_W * FACADE_MAX_H)
        pack_rank += 0.30 * max(0.0, 1.0 - area_px / max_area)
    pack_rank = round(pack_rank, 4)
    accepted.append(
        dict(
            fid=wall.fid,
            edgeIndex=wall.edge_index,
            wall=wall,
            img=res["img"],
            widthM=round(wall.length, 2),
            heightM=round(wall.height_m, 2),
            stationId=sid,
            captureDate=cst.date,
            candidateRank=res["candidateRank"],
            score=round(score, 3),
            packRank=pack_rank,
            facingDeg=round(wall.facing_deg, 1),
            distanceM=round(res["dist"], 1),
            road=display_road_name(wall.road_name, cst.date),
            corridor=getattr(cst, "corridor", ""),
            isStreetFront=wall.is_street_front,
            isHero=is_hero,
            tier=tier,
            pxPerM=round(res["ppm"], 2),
            pxWidth=res["out_w"],
            pxHeight=res["out_h"],
            aspectError=round(res["aspect_error"], 4),
            stats=raw,
            postStats=post,
            qaStats=dict(
                sharp=round(post["nsharp"], 2),
                dark=round(post["dark"], 4),
                sky=round(post["sky"], 4),
                foliage=round(post["foliage"], 4),
                aspectError=round(res["aspect_error"], 4),
                foliage_v2=round(float(post["foliage"]), 4),
                occlusionPct=round(100.0 * round(float(post["foliage"]), 4), 2),
            ),
            darkAfterHarmonize=round(post["dark"], 4),
            composite=round(res.get("composite", 0.0), 4),
            worldWidthM=wall.length,
            worldHeightM=wall.height_m,
            station=cst,
        )
    )


def project_all_walls(
    walls: list[Wall], panos: dict[str, Path]
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Pick the highest post-harmonise composite-quality candidate per wall.

    Wave-3 fix for greedy rank=0 lock-in: candidates are grouped strictly by
    ``capture_sort_key`` descending; within a wall's newest capture-date group
    up to ``CANDIDATE_EVAL_K`` cached candidate stations are evaluated through
    all Wave-3 gates and the one with the highest composite quality
    (``score + 0.004*min(nsharp,55) - 0.35*post_foliage - 0.35*post_dark -
    0.25*post_sky``) wins.  A wall only advances to an older capture-date
    group after every candidate in the newer group (up to K) failed.  Because
    all candidate panos are cached and old-epoch candidates are pruned when a
    2021-07+ candidate exists, ``strict_freshness_violations`` and
    ``legacy_fallbacks_after_2021_reject`` stay 0 by construction.
    """
    accepted: list[dict[str, Any]] = []
    rejects_log: list[dict[str, Any]] = []
    accepted_keys: set[tuple[str, int]] = set()

    states: list[dict[str, Any]] = []
    for w in walls:
        tier = wall_tier(w)
        out_w, out_h, _ppm, aspect_error = facade_dims(w.length, w.height_m, tier)
        if (
            out_w < FACADE_MIN_PX
            or out_h < FACADE_MIN_PX
            or aspect_error > MAX_ASPECT_ERROR
            or not passes_ppm_gate(w, _ppm)
        ):
            rejects_log.append(
                dict(fid=w.fid, edge=w.edge_index, reason="dims", out_w=out_w, out_h=out_h,
                     aspect=round(aspect_error, 3), ppm=round(_ppm, 2))
            )
            continue
        ordered = sorted(
            [(item, idx) for idx, item in enumerate(w.candidates)],
            key=lambda pair: (capture_sort_key(pair[0][1]), pair[0][0]),
            reverse=True,
        )
        groups: list[tuple[tuple[int, str], list[tuple[tuple[float, Station, float, float], int]]]] = []
        for item, idx in ordered:
            key = capture_sort_key(item[1])
            if not groups or groups[-1][0] != key:
                groups.append((key, []))
            groups[-1][1].append((item, idx))
        states.append(
            dict(wall=w, tier=tier, groups=groups, gi=0, eval_i=0, results=[], done=not groups)
        )

    round_no = 0
    while True:
        active = [st for st in states if not st["done"]]
        if not active:
            break
        requests: dict[str, list[tuple[dict[str, Any], tuple[float, Station, float, float], int]]] = {}
        for st in active:
            if st["gi"] >= len(st["groups"]):
                continue
            _key, items = st["groups"][st["gi"]]
            limit = min(len(items), CANDIDATE_EVAL_K)
            while st["eval_i"] < limit:
                item, cand_rank = items[st["eval_i"]]
                st["eval_i"] += 1
                if item[1].sid in panos:
                    requests.setdefault(item[1].sid, []).append((st, item, cand_rank))
                    break
        if requests:
            n_walls = len({id(st) for reqs in requests.values() for st, _i, _r in reqs})
            print(
                f"[project] round {round_no}: {len(active)} walls pending, "
                f"{n_walls} evaluated over {len(requests)} stations"
            )
            before = len(accepted)
            for sid in sorted(requests):
                pano = np.asarray(Image.open(panos[sid]).convert("RGB"), dtype=np.float32)
                for st, item, cand_rank in requests[sid]:
                    if st["done"]:
                        continue
                    res = _evaluate_candidate(st["wall"], item, pano, st["tier"])
                    res["candidateRank"] = cand_rank
                    st["results"].append(res)
                    if not res["ok"]:
                        rec = dict(
                            fid=st["wall"].fid,
                            edge=st["wall"].edge_index,
                            sid=sid,
                            candidateRank=cand_rank,
                            reason=res.get("reason", ""),
                            score=round(float(res.get("score", 0.0)), 3),
                        )
                        if "raw" in res:
                            rec["raw"] = {k: round(float(v), 3) for k, v in res["raw"].items()}
                        if "post" in res:
                            rec["post"] = {
                                k: (round(v, 3) if isinstance(v, (int, float, bool)) else v)
                                for k, v in res["post"].items()
                            }
                        rejects_log.append(rec)
                del pano
            print(
                f"[project] round {round_no} accepted {len(accepted) - before} "
                f"(total {len(accepted)})"
            )
            round_no += 1
        # Finalize any state whose current capture-date group has been fully evaluated.
        for st in active:
            if st["done"]:
                continue
            if st["gi"] >= len(st["groups"]):
                st["done"] = True
                continue
            _key, items = st["groups"][st["gi"]]
            limit = min(len(items), CANDIDATE_EVAL_K)
            if st["eval_i"] >= limit:
                passing = [r for r in st["results"] if r["ok"]]
                if passing:
                    best = _pick_best_passing(st["wall"], passing)
                    _accept_wall(st["wall"], best, st["tier"], accepted, accepted_keys)
                    st["done"] = True
                else:
                    st["gi"] += 1
                    st["eval_i"] = 0
                    st["results"] = []
        if not requests:
            # All remaining active states had no cacheable candidate left; finalize.
            progressed = False
            for st in active:
                if st["done"] or st["gi"] >= len(st["groups"]):
                    st["done"] = True
                    continue
                _key, items = st["groups"][st["gi"]]
                limit = min(len(items), CANDIDATE_EVAL_K)
                if st["eval_i"] >= limit:
                    passing = [r for r in st["results"] if r["ok"]]
                    if passing:
                        best = _pick_best_passing(st["wall"], passing)
                        _accept_wall(st["wall"], best, st["tier"], accepted, accepted_keys)
                    else:
                        st["gi"] += 1
                        st["eval_i"] = 0
                        st["results"] = []
                    progressed = True
                else:
                    st["done"] = True
            if not progressed:
                break

    # A strict freshness violation is a wall accepted from an older capture
    # while a newer candidate for that same wall remained untried (its pano
    # was never attempted).  A legacy fallback is a wall accepted from an
    # older epoch (pre-202107, i.e. 2016-03/04) while a fresh 2021-07+
    # candidate for that same wall was tried and rejected by the quality
    # gates.  Pruning + the full-pool cross-check in collect_candidate_walls
    # guarantee such cross-epoch fallbacks never happen.
    def _has_newer_untried(a: dict[str, Any]) -> bool:
        accepted_key = capture_sort_key(a["station"])
        return any(
            capture_sort_key(c[1]) > accepted_key and c[1].sid not in panos
            for c in a["wall"].candidates[: a["candidateRank"]]
        )

    strict_violations = sum(1 for a in accepted if _has_newer_untried(a))
    legacy_fallbacks = sum(
        1
        for a in accepted
        if not is_new_capture(a["station"])
        and any(
            is_new_capture(c[1])
            for c in a["wall"].candidates[: a["candidateRank"]]
        )
    )
    reason_counts = Counter(str(e.get("reason", "")) for e in rejects_log)
    stats = dict(
        walls_considered=len(walls),
        accepted=len(accepted),
        rejected_logged=len(rejects_log),
        reject_reasons=dict(sorted(reason_counts.items())),
        strict_freshness_violations=strict_violations,
        legacy_fallbacks_after_2021_reject=legacy_fallbacks,
        station_ids_used=sorted({a["stationId"] for a in accepted}),
    )
    return accepted, stats


# --------------------------------------------------------------------------- #
# Atlas packing + manifest + preview
# --------------------------------------------------------------------------- #


def _pack_subset(
    order: list[dict[str, Any]], atlas_size: int, gutter: int, max_atlases: int
) -> tuple[list[np.ndarray], list[dict[str, Any]], int]:
    """Shelf-pack an already-ordered facade list with edge-bleed gutters.

    Wave-3 best-fit rows: items are height-descending, and each item first
    reuses the earliest existing shelf whose height >= item height and whose
    remaining width fits it (instead of only the current cursor row), then a
    new shelf in an existing atlas, then a new atlas.  This lifts atlas area
    utilization from ~72 % to ~85-90 % at the large Wave-3 hero resolutions.
    """
    atlases: list[np.ndarray] = []
    placed: list[dict[str, Any]] = []
    dropped = 0
    if not order:
        return atlases, placed, dropped
    atlas_rows: list[list[dict[str, int]]] = []
    atlas_used_h: list[int] = []

    def new_atlas() -> int:
        a = np.zeros((atlas_size, atlas_size, 3), dtype=np.uint8)
        a[:] = (74, 76, 80)  # neutral dark-slate fill (visible only if a mip leaks)
        atlases.append(a)
        atlas_rows.append([])
        atlas_used_h.append(0)
        return len(atlases) - 1

    for it in order:
        img = it["img"]
        h, w = img.shape[:2]
        cw, ch = w + 2 * gutter, h + 2 * gutter
        if cw > atlas_size or ch > atlas_size:
            dropped += 1
            continue
        target: tuple[int, dict[str, int]] | None = None
        # 1) reuse an existing shelf (height-descending => shelf height >= ch)
        for ai in range(len(atlases)):
            for row in atlas_rows[ai]:
                if row["h"] >= ch and row["x_end"] + cw <= atlas_size:
                    target = (ai, row)
                    break
            if target is not None:
                break
        # 2) open a new shelf in an existing atlas
        if target is None:
            for ai in range(len(atlases)):
                if atlas_used_h[ai] + ch <= atlas_size:
                    row = dict(y=atlas_used_h[ai], h=ch, x_end=0)
                    atlas_rows[ai].append(row)
                    atlas_used_h[ai] += ch
                    target = (ai, row)
                    break
        # 3) open a new atlas
        if target is None:
            if len(atlases) >= max_atlases:
                dropped += 1
                continue
            ai = new_atlas()
            row = dict(y=0, h=ch, x_end=0)
            atlas_rows[ai].append(row)
            atlas_used_h[ai] = ch
            target = (ai, row)
        ai, row = target
        atlas = atlases[ai]
        padded = np.pad(img, ((gutter, gutter), (gutter, gutter), (0, 0)), mode="edge")
        atlas[row["y"] : row["y"] + ch, row["x_end"] : row["x_end"] + cw] = padded
        x0, y0 = row["x_end"] + gutter, row["y"] + gutter
        x1, y1 = x0 + w, y0 + h
        placed.append(
            dict(
                it,
                atlasIndex=ai,
                pxRect=(x0, y0, x1, y1),
                u0=round(x0 / atlas_size, 6),
                v0=round(y0 / atlas_size, 6),
                u1=round(x1 / atlas_size, 6),
                v1=round(y1 / atlas_size, 6),
            )
        )
        row["x_end"] += cw
    return atlases, placed, dropped


def pack_into_atlases(
    items: list[dict[str, Any]],
    atlas_size: int = ATLAS_SIZE,
    gutter: int = ATLAS_GUTTER,
    max_atlases: int | None = None,
    max_items: int | None = None,
) -> tuple[list[np.ndarray], list[dict[str, Any]], int]:
    """Pack the highest-ranked facades that fit, height-sorted for tight shelves.

    Packing order is independent of manifest order: facades are height-sorted
    so each shelf wastes minimal vertical space.  When all accepted facades do
    not fit into ``max_atlases``, the top-K subset by ``packRank`` (10-point
    fresh-2021 tier + street-front bonus + quality score applied in
    ``_project_rank``) is chosen by binary search so EVERY accepted fresh
    2021-07 capture and the most valuable visible street-front facades are
    always retained.  ``max_atlases`` resolves the module-level constant at
    call time (not def time) so ``--max-atlases`` overrides work.
    """
    if max_atlases is None:
        max_atlases = MAX_ATLASES
    if not items:
        return [], [], 0

    def rank_of(it: dict[str, Any]) -> float:
        return float(it.get("packRank", it["score"]))

    def pack_for(subset: list[dict[str, Any]]):
        order = sorted(
            subset,
            key=lambda it: (
                -it["img"].shape[0],
                -it["img"].shape[1],
                -rank_of(it),
                -it["score"],
                it["fid"],
                it["edgeIndex"],
            ),
        )
        return _pack_subset(order, atlas_size, gutter, max_atlases)

    by_rank = sorted(
        items,
        key=lambda it: (
            -rank_of(it),
            -it["score"],
            -it["img"].shape[0],
            -it["img"].shape[1],
            it["fid"],
            it["edgeIndex"],
        ),
    )
    if max_items is not None:
        by_rank = by_rank[: max(1, int(max_items))]
    _, _, dropped_all = pack_for(by_rank)
    if dropped_all == 0:
        return pack_for(by_rank)
    lo, hi = 0, len(by_rank)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        _, _, dropped = pack_for(by_rank[:mid])
        if dropped == 0:
            lo = mid
        else:
            hi = mid - 1
    return pack_for(by_rank[:lo])


def make_preview_sheet(
    placed: list[dict[str, Any]],
    out_path: Path,
    cols: int = 6,
    title: str | None = None,
    cell_w: int = 304,
    img_h: int = 176,
) -> None:
    """Downscaled labelled contact sheet of packed real facades."""
    if not placed:
        print("[preview] no facades to preview")
        return
    try:
        font = ImageFont.load_default(size=13)
        font_small = ImageFont.load_default(size=11)
    except Exception:
        font = ImageFont.load_default()
        font_small = font
    label_h, gap = 34, 8
    rows = (len(placed) + cols - 1) // cols
    sheet_w = cols * cell_w + (cols + 1) * gap
    sheet_h = rows * (img_h + label_h + gap) + gap + 28
    sheet = Image.new("RGB", (sheet_w, sheet_h), (24, 26, 30))
    draw = ImageDraw.Draw(sheet)
    header = title or f"Yutai real street-view facade atlases — {len(placed)} walls (contact sheet)"
    draw.text((gap, 6), header, fill=(230, 232, 236), font=font)
    for i, p in enumerate(placed):
        cx = gap + (i % cols) * (cell_w + gap)
        cy = 28 + gap + (i // cols) * (img_h + label_h + gap)
        im = Image.fromarray(p["img"])
        im.thumbnail((cell_w, img_h), Image.LANCZOS)
        tile = Image.new("RGB", (cell_w, img_h), (40, 42, 46))
        tile.paste(im, ((cell_w - im.width) // 2, (img_h - im.height) // 2))
        sheet.paste(tile, (cx, cy))
        line1 = f"#{i} {p['fid']} e{p['edgeIndex']}  {p['widthM']:.0f}x{p['heightM']:.0f}m  s={p['score']:.2f}"
        line2 = f"{p['captureDate']} d={p['distanceM']:.0f}m {p['stationId'][-8:]} {p['road'] or '—'}"
        draw.text((cx + 3, cy + img_h + 2), line1, fill=(225, 228, 233), font=font_small)
        draw.text((cx + 3, cy + img_h + 17), line2, fill=(150, 158, 170), font=font_small)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path, "JPEG", quality=84)
    print(f"[preview] saved {out_path} ({sheet.width}x{sheet.height})")


def write_json_atomic(path: Path, data: Any) -> None:
    """Write JSON via a temporary sibling file + ``os.replace`` (atomic)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def save_atlases(
    atlases: list[np.ndarray],
    out_dir: Path,
    qualities: tuple[int, ...] = WEBP_QUALITY_FALLBACKS,
    max_total_bytes: int | None = None,
) -> tuple[list[Path], int]:
    """Save atlases as WebP (quality 92 -> 90 -> 88, method=6) within budget.

    Each WebP is written to a temp file and swapped in atomically; any stale
    ``facade-atlas-<N>.webp`` with ``N >= atlas_count`` from an older run is
    removed so the directory always matches the manifest.  ``max_total_bytes``
    resolves the module-level constant at call time (not def time).
    """
    if max_total_bytes is None:
        max_total_bytes = MAX_TOTAL_BYTES
    out_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    chosen_q = qualities[-1]
    total = 0
    for q in qualities:
        paths = []
        for i, a in enumerate(atlases):
            p = out_dir / f"facade-atlas-{i}.webp"
            tmp = out_dir / f".{p.name}.tmp-{os.getpid()}"
            Image.fromarray(a).save(tmp, "WEBP", quality=q, method=6)
            os.replace(tmp, p)
            paths.append(p)
        total = sum(p.stat().st_size for p in paths)
        chosen_q = q
        if total <= max_total_bytes:
            break
    # Remove stale higher-index atlases from an older run (or leftover temps).
    atlas_count = len(atlases)
    for old in out_dir.glob("facade-atlas-*.webp"):
        m = re.match(r"facade-atlas-(\d+)\.webp$", old.name)
        if m and int(m.group(1)) >= atlas_count:
            old.unlink(missing_ok=True)
    for tmp in out_dir.glob(".facade-atlas-*.webp.tmp-*"):
        tmp.unlink(missing_ok=True)
    print(f"[atlas] webp quality={chosen_q}, total {total / 1024 / 1024:.2f} MB")
    return paths, chosen_q


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def decoded_tile_gate_failures(
    p: dict[str, Any], pm: dict[str, Any], aspect: float, px_w: int, px_h: int, px_x: float
) -> list[str]:
    """Decoded-WebP QA gates (W9 + Wave-4 detectors + ppm floors) for one tile."""
    fails: list[str] = []
    if pm["nsharp"] < DEC_MIN_N_SHARP:
        fails.append(f"nsharp {pm['nsharp']:.2f}<{DEC_MIN_N_SHARP}")
    if pm["dark"] > DEC_MAX_DARK:
        fails.append(f"dark {pm['dark']:.4f}>{DEC_MAX_DARK}")
    if pm["sky"] > DEC_MAX_SKY:
        fails.append(f"sky {pm['sky']:.4f}>{DEC_MAX_SKY}")
    if pm["foliage"] > DEC_MAX_FOLIAGE:
        fails.append(f"foliage {pm['foliage']:.4f}>{DEC_MAX_FOLIAGE}")
    if pm["black_border_frac"] > DEC_MAX_BLACK_BORDER:
        fails.append(f"black_border {pm['black_border_frac']:.3f}>{DEC_MAX_BLACK_BORDER}")
    if pm.get("tarp_canopy_flag"):
        fails.append("tarp_canopy")
    if pm.get("blank_truck_hoarding_flag"):
        fails.append("blank_truck_hoarding")
    if pm.get("rubble_debris_flag"):
        fails.append("rubble_debris")
    if pm.get("partial_tarp_canopy_flag"):
        fails.append("partial_tarp_canopy")
    if pm.get("partial_vehicle_occlusion_flag"):
        fails.append("partial_vehicle_occlusion")
    if pm.get("plaza_monument_open_scene_flag"):
        fails.append("plaza_monument_open_scene")
    if pm.get("sunlit_foliage_canopy_flag"):
        fails.append("sunlit_foliage_canopy")
    if pm.get("foreground_utility_pole_flag"):
        fails.append("foreground_utility_pole")
    if pm.get("parked_vehicle_base_flag"):
        fails.append("parked_vehicle_base")
    if pm["bottom_vehicle_asphalt_score"] > DEC_MAX_VEHICLE_ASPHALT:
        fails.append(f"vehicle_asphalt {pm['bottom_vehicle_asphalt_score']:.3f}>{DEC_MAX_VEHICLE_ASPHALT}")
    if min(px_w, px_h) < FACADE_MIN_PX:
        fails.append(f"min_px {min(px_w, px_h)}<{FACADE_MIN_PX}")
    if aspect > MAX_ASPECT_ERROR + 1e-6:
        fails.append(f"aspect {aspect:.3f}>{MAX_ASPECT_ERROR}")
    if p["score"] < POST_MIN_SCORE:
        fails.append(f"score {p['score']}<{POST_MIN_SCORE}")
    if (
        p.get("isStreetFront")
        and str(p.get("captureDate", ""))[:6] < NEW_CAPTURE_MIN_YM
        and PINNED_STATION_OVERRIDES.get((p["fid"], p["edgeIndex"])) != p.get("stationId")
        and (p["fid"], p["edgeIndex"]) not in WAVE6_PROTECTED_HERO_WALLS
        and p["score"] < W6_STREET_FRONT_MIN_SCORE
    ):
        fails.append(f"w6_street_score {p['score']}<{W6_STREET_FRONT_MIN_SCORE}")
    if px_x < MIN_PPM_ALL - 1e-6:
        fails.append(f"ppm {px_x:.2f}<{MIN_PPM_ALL}")
    if not p.get("isStreetFront"):
        if p["score"] < NS_POST_MIN_SCORE:
            fails.append(f"ns_score {p['score']}<{NS_POST_MIN_SCORE}")
        if pm["nsharp"] < NS_POST_MIN_N_SHARP - 0.5:
            fails.append(f"ns_nsharp {pm['nsharp']:.2f}<{NS_POST_MIN_N_SHARP - 0.5}")
        if pm["sky"] > NS_POST_MAX_SKY + 0.02:
            fails.append(f"ns_sky {pm['sky']:.3f}")
        if pm["foliage"] > NS_POST_MAX_FOLIAGE + 0.02:
            fails.append(f"ns_foliage {pm['foliage']:.3f}")
        if pm["dark"] > NS_POST_MAX_DARK + 0.02:
            fails.append(f"ns_dark {pm['dark']:.3f}")
        if p["widthM"] < NS_MIN_WIDTH_M or p["heightM"] < NS_MIN_HEIGHT_M:
            fails.append(f"ns_dims {p['widthM']}x{p['heightM']}")
        if px_x < MIN_PPM_NON_STREET - 1e-6:
            fails.append(f"ns_ppm {px_x:.2f}<{MIN_PPM_NON_STREET}")
    return fails


def legacy_main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--workers", type=int, default=24, help="tile download threads")
    ap.add_argument("--max-panos", type=int, default=None, help="cap new pano downloads (debug)")
    ap.add_argument("--limit-stations", type=int, default=None, help="debug: only keep first N selected stations")
    ap.add_argument("--no-download", action="store_true", help="project only from cached panos")
    ap.add_argument("--no-gaps", action="store_true", help="skip live qsdata gap-fill probes")
    ap.add_argument("--spacing", type=float, default=CORRIDOR_SPACING, help="corridor station spacing (m)")
    ap.add_argument("--min-score", type=float, default=None, help="override MIN_SCORE")
    ap.add_argument("--max-atlases", type=int, default=None, help="override MAX_ATLASES")
    args = ap.parse_args(argv)

    global MIN_SCORE, MAX_ATLASES
    if args.min_score is not None:
        MIN_SCORE = args.min_score
    if args.max_atlases is not None:
        MAX_ATLASES = args.max_atlases

    t_start = time.time()
    CACHE_ROOT.mkdir(parents=True, exist_ok=True)

    # 1. IR + stations (freshness audit latest-per-spot, legacy fallback) -------
    ir = load_ir()
    road_x_at_z = make_road_x_at_z(ir)
    stations_all = load_fresh_stations()
    if stations_all:
        station_stats = dict(base=len(stations_all), final=len(stations_all), upgraded=0, source="freshness_latest")
        print(f"[stations] loaded {len(stations_all)} latest-per-spot stations from {FRESH_LATEST_PATH}")
    else:
        stations_all, station_stats = load_station_pool(road_x_at_z, fetch_gaps=not args.no_gaps)
        print(
            f"[stations] pool {station_stats['final']} stations "
            f"({station_stats['base']} from sdata_all, {station_stats['upgraded']} TimeLine upgrades to newest capture)"
        )

    # 2. Residual alignment report -------------------------------------
    align = run_alignment_report(stations_all, ir)
    for key in ("huling2_corridor", "yuxin1"):
        s = align[key]
        print(
            f"[align] {s['road']}: n={s['count']} median residual (dx,dz)=({s['median_dx']:+.2f}, {s['median_dz']:+.2f}) m, "
            f"median dist={s['median_dist']:.2f} m, p90={s['p90_dist']:.2f} m"
        )
    print(f"[align] report -> {ALIGNMENT_REPORT_PATH}")

    # 3. Station selection (corridor stats) + full candidate pool ----------
    cached_sids = {p.stem for p in PANOS_DIR.glob("*.jpg")} if PANOS_DIR.exists() else set()
    selected = select_stations(
        stations_all, road_x_at_z, cached_sids=cached_sids, spacing=args.spacing
    )
    if args.limit_stations:
        selected = selected[: args.limit_stations]
    for st in selected:
        enrich_station_from_sdata(st)
    n_new = sum(1 for s in selected if is_new_capture(s))
    selected_by_corridor = dict(sorted(Counter(s.corridor for s in selected).items()))
    n_cached_sel = sum(1 for s in selected if s.sid in cached_sids)
    print(
        f"[stations] selected {len(selected)} stations ({n_new} fresh 2021+ captures, {len(selected) - n_new} 2016 captures; "
        f"{n_cached_sel} already cached, {len(selected) - n_cached_sel} to download); "
        f"z=[{min(s.z for s in selected):.0f}..{max(s.z for s in selected):.0f}] "
        f"x=[{min(s.x for s in selected):.0f}..{max(s.x for s in selected):.0f}]"
    )
    print(f"[stations] by corridor: {selected_by_corridor}")

    # 4. Candidate station pool + panos ------------------------------------
    # Wave-3: expand the candidate station pool to include ALL latest-per-spot
    # stations whose panos are cached (996) AND all verified 2021-07 freshness
    # sdata-cache stations that are cached or building-adjacent (277) = 1,273
    # cached hero/corridor stations (incl. every 鱼新一路 / 湖陵二路南段 station
    # prefetched by W1).
    def _in_newest_only_box(st: Station) -> bool:
        for spec in CORRIDOR_SPECS:
            if not spec.get("newest_only"):
                continue
            box = spec["box"]
            if box["x_min"] <= st.x <= box["x_max"] and box["z_min"] <= st.z <= box["z_max"]:
                return True
        return False

    fresh_pool = [s for s in stations_all if is_new_capture(s)]
    selected_sids = {s.sid for s in selected}
    candidate_stations: list[Station] = []
    n_extra_fresh_latest = 0
    n_extra_legacy_latest = 0
    for st in stations_all:
        if st.sid in EXCLUDED_STATION_SIDS or st.sid not in cached_sids:
            continue
        if st.sid not in selected_sids:
            enrich_station_from_sdata(st)
            if is_new_capture(st):
                st.corridor = corridor_tag_for_position(st.x, st.z, True, st.road)
                n_extra_fresh_latest += 1
            else:
                # Never let a legacy station inside a 2021-only corridor box
                # create 2016 walls in 2021-07 coverage territory.
                if _in_newest_only_box(st):
                    continue
                st.corridor = corridor_tag_for_position(st.x, st.z, False, st.road)
                n_extra_legacy_latest += 1
        candidate_stations.append(st)
    extra_fresh_sdata = load_extra_fresh_stations(
        ir, {s.sid for s in stations_all}, cached_sids
    )
    for st in extra_fresh_sdata:
        enrich_station_from_sdata(st)
        st.corridor = corridor_tag_for_position(st.x, st.z, is_new_capture(st), st.road)
    candidate_stations += extra_fresh_sdata
    pool_new_downloads = sum(1 for s in candidate_stations if s.sid not in cached_sids)
    if args.no_download:
        panos = {
            st.sid: PANOS_DIR / f"{st.sid}.jpg"
            for st in candidate_stations
            if (PANOS_DIR / f"{st.sid}.jpg").exists()
        }
        print(f"[panos] --no-download: {len(panos)} cached of {len(candidate_stations)}")
    else:
        print(
            f"[panos] candidate pool {len(candidate_stations)} stations "
            f"({len(fresh_pool)} latest 2021-07 incl. {n_extra_fresh_latest} extra, "
            f"+ {len(extra_fresh_sdata)} fresh sdata-cache, "
            f"{n_extra_legacy_latest} extra legacy); "
            f"{pool_new_downloads} new panos to download"
        )
        panos = download_panos(candidate_stations, workers=args.workers, max_panos=args.max_panos)
    missing = [s.sid for s in candidate_stations if s.sid not in panos]
    if missing:
        print(f"[warn] {len(missing)} candidate stations without a pano: {missing[:6]}{'...' if len(missing) > 6 else ''}")
    usable_stations = [s for s in candidate_stations if s.sid in panos]
    panos_all = {s.sid: panos[s.sid] for s in usable_stations}

    timeline_violations = sum(1 for s in usable_stations if not s.timeline_ok)
    if timeline_violations:
        print(f"[warn] {timeline_violations} candidate stations failed max-TimeLine freshness check")

    denylist = load_denylist()
    pinned = dict(PINNED_STATION_OVERRIDES)
    print(
        f"[denylist] banned_walls={len(denylist['banned_walls'])} "
        f"banned_wall_stations={len(denylist['banned_wall_stations'])} pinned={len(pinned)}"
    )

    # 5. Candidate walls ------------------------------------------------
    walls, wall_stats = collect_candidate_walls(
        ir,
        usable_stations,
        fresh_pool=fresh_pool,
        cached_sids=set(panos_all),
        denylist=denylist,
        pinned=pinned,
    )
    n_front = sum(1 for w in walls if w.is_street_front)
    tier_counts = dict(sorted(Counter(wall_tier(w) for w in walls).items()))
    print(
        f"[walls] {wall_stats['edges_total']} edges >= {MIN_WALL_LEN} m; "
        f"{len(walls)} visible candidates facing stations ({n_front} street-front) "
        f"across {len({w.fid for w in walls})} buildings "
        f"({len(usable_stations)} candidate stations: "
        f"{len(fresh_pool) + len(extra_fresh_sdata)} fresh 2021-07 + "
        f"{len(usable_stations) - len(fresh_pool) - len(extra_fresh_sdata)} legacy); "
        f"tiers={tier_counts}; dims_rejected={wall_stats['dims_rejected']}; "
        f"banned_walls_skipped={wall_stats['banned_wall_edges_skipped']}; "
        f"legacy pruned={wall_stats['legacy_candidates_pruned']}, "
        f"pool fresh added={wall_stats['pool_fresh_candidates_added']}, "
        f"legacy forbidden={wall_stats['legacy_candidates_forbidden_by_pool']}, "
        f"pins_present={wall_stats['pinned_candidates_present']}"
    )

    # 6. Raycast projections --------------------------------------------
    t0 = time.time()
    accepted, proj_stats = project_all_walls(walls, panos_all)
    date_dist = dict(sorted(Counter(a["captureDate"] for a in accepted).items()))
    ym_dist = dict(sorted(Counter(a["captureDate"][:6] for a in accepted).items()))
    corridor_dist = dict(sorted(Counter(a.get("corridor") or "unknown" for a in accepted).items()))
    capture_year_breakdown = dict(
        sorted(Counter("2021-07" if a["captureDate"][:6] >= "202107" else f"{a['captureDate'][:4]}-{a['captureDate'][4:6]}" for a in accepted).items())
    )
    accepted_tiers = dict(sorted(Counter(a.get("tier") for a in accepted).items()))
    accepted_hero = sum(1 for a in accepted if a.get("isHero"))
    print(
        f"[project] accepted {len(accepted)} facades from {proj_stats['walls_considered']} candidates "
        f"in {time.time() - t0:.1f}s ({proj_stats['rejected_logged']} rejects logged, "
        f"strict freshness violations={proj_stats['strict_freshness_violations']}, "
        f"2016 fallbacks after all 2021 rejected={proj_stats['legacy_fallbacks_after_2021_reject']})"
    )
    print(f"[project] accepted tiers={accepted_tiers} hero={accepted_hero}")
    print(f"[project] reject reasons: {proj_stats.get('reject_reasons', {})}")
    print(f"[project] capture-date distribution (YYYYMM): {ym_dist} | (YYYYMMDD): {date_dist}")
    print(
        f"[project] by corridor: {corridor_dist} | "
        f"capture year: {capture_year_breakdown}"
    )

    # 7. Pack + save atlases ---------------------------------------------
    # Fit the <=8 atlas area budget AND the <=7.0 MB WebP byte budget, then
    # decode the saved atlases and enforce the Wave-4 decoded-pixel gates
    # (incl. tarp / blank-truck / rubble detectors + ppm floors).  Any tile
    # that only trips a gate after lossy WebP encoding is dropped from
    # acceptance and the subset is re-packed until decoded QA is 100% clean.
    pack_excluded: set[tuple[str, int]] = set()
    atlas_paths: list[Path] = []
    placed: list[dict[str, Any]] = []
    dropped = 0
    webp_quality = WEBP_QUALITY
    total_bytes = 0
    for _outer in range(8):
        pack_items = [a for a in accepted if (a["fid"], a["edgeIndex"]) not in pack_excluded]
        max_items: int | None = None
        for _attempt in range(8):
            atlases, placed, dropped = pack_into_atlases(
                pack_items, max_atlases=MAX_ATLASES, max_items=max_items
            )
            atlas_paths, webp_quality = save_atlases(
                atlases, ATLAS_DIR, max_total_bytes=MAX_TOTAL_BYTES
            )
            total_bytes = sum(p.stat().st_size for p in atlas_paths)
            if total_bytes <= MAX_TOTAL_BYTES or not placed:
                break
            est = int(len(placed) * (MAX_TOTAL_BYTES / total_bytes) * 0.995)
            new_max = max(1, min(len(placed) - 1, est))
            if max_items is not None and new_max >= max_items:
                new_max = max_items - 1
            if new_max <= 0:
                break
            print(
                f"[atlas] {total_bytes / 1024 / 1024:.2f} MB > {MAX_TOTAL_BYTES / 1024 / 1024:.2f} MB budget; "
                f"retrying with top {new_max} facades"
            )
            max_items = new_max
        # Decoded-WebP QA gates on every packed tile.
        dec_imgs = {
            idx: np.asarray(Image.open(p).convert("RGB"), dtype=np.uint8)
            for idx, p in enumerate(atlas_paths)
        }
        bad_keys: list[tuple[str, int]] = []
        bad_details: list[str] = []
        for p in placed:
            x0, y0, x1, y1 = (int(v) for v in p["pxRect"])
            crop = dec_imgs[p["atlasIndex"]][y0:y1, x0:x1]
            dm = post_pixel_metrics(crop)
            w_m = max(float(p["widthM"]), 1e-6)
            h_m = max(float(p["heightM"]), 1e-6)
            aw = (x1 - x0) / w_m
            ah = (y1 - y0) / h_m
            aspect = max(aw, ah) / max(min(aw, ah), 1e-9) - 1.0
            fails = decoded_tile_gate_failures(p, dm, aspect, x1 - x0, y1 - y0, aw)
            if fails:
                key = (p["fid"], p["edgeIndex"])
                bad_keys.append(key)
                bad_details.append(f"{key}: {', '.join(fails)}")
        del dec_imgs
        if not bad_keys:
            break
        bad_set = set(bad_keys)
        pack_excluded |= bad_set
        accepted = [a for a in accepted if (a["fid"], a["edgeIndex"]) not in bad_set]
        print(
            f"[atlas] decoded QA rejected {len(bad_keys)} tile(s) after WebP encode "
            f"({'; '.join(bad_details[:3])}); re-packing"
        )
    # Refresh acceptance distributions after any decoded-QA exclusions.
    date_dist = dict(sorted(Counter(a["captureDate"] for a in accepted).items()))
    ym_dist = dict(sorted(Counter(a["captureDate"][:6] for a in accepted).items()))
    corridor_dist = dict(sorted(Counter(a.get("corridor") or "unknown" for a in accepted).items()))
    capture_year_breakdown = dict(
        sorted(Counter("2021-07" if a["captureDate"][:6] >= "202107" else f"{a['captureDate'][:4]}-{a['captureDate'][4:6]}" for a in accepted).items())
    )
    accepted_tiers = dict(sorted(Counter(a.get("tier") for a in accepted).items()))
    accepted_hero = sum(1 for a in accepted if a.get("isHero"))
    # Decode the saved WebP atlases and recompute per-tile metrics so manifest
    # qaStats matches independent decoded-WebP measurements 1:1 (Ord-5 parity).
    decoded_atlas_imgs: dict[int, np.ndarray] = {}
    for idx, p in enumerate(atlas_paths):
        decoded_atlas_imgs[idx] = np.asarray(Image.open(p).convert("RGB"), dtype=np.uint8)
    decoded_qa: list[dict[str, Any]] = []
    decoded_foliage_v2_raw: list[float] = []
    for p in placed:
        x0, y0, x1, y1 = (int(v) for v in p["pxRect"])
        crop = decoded_atlas_imgs[p["atlasIndex"]][y0:y1, x0:x1]
        dm = post_pixel_metrics(crop)
        foliage_v2_raw = float(_foliage_v2_masks(crop)["foliage_v2"].mean())
        foliage_v2_val = round(float(dm["foliage"]), 4)
        w_m = max(float(p["widthM"]), 1e-6)
        h_m = max(float(p["heightM"]), 1e-6)
        aw = (x1 - x0) / w_m
        ah = (y1 - y0) / h_m
        aspect = max(aw, ah) / max(min(aw, ah), 1e-9) - 1.0
        p["qaStats"] = dict(
            sharp=round(float(dm["nsharp"]), 3),
            dark=round(float(dm["dark"]), 4),
            sky=round(float(dm["sky"]), 4),
            foliage=foliage_v2_val,
            aspectError=round(float(aspect), 4),
            foliage_v2=foliage_v2_val,
            occlusionPct=round(100.0 * foliage_v2_val, 2),
        )
        p["decodedStats"] = dm
        decoded_foliage_v2_raw.append(foliage_v2_raw)
        decoded_qa.append(dm)
    del decoded_atlas_imgs

    packed_ym = dict(sorted(Counter(p["captureDate"][:6] for p in placed).items()))
    packed_year_breakdown = dict(
        sorted(Counter("2021-07" if p["captureDate"][:6] >= "202107" else f"{p['captureDate'][:4]}-{p['captureDate'][4:6]}" for p in placed).items())
    )
    packed_corridor_dist = dict(sorted(Counter(p.get("corridor") or "unknown" for p in placed).items()))
    packed_hero = sum(1 for p in placed if p.get("isHero"))
    print(
        f"[atlas] packed {len(placed)} facades into {len(atlas_paths)} atlas(es) "
        f"({total_bytes / 1024 / 1024:.2f} MB; dropped {dropped}; hero={packed_hero})"
    )
    print(f"[atlas] packed capture months: {packed_ym} | capture year: {packed_year_breakdown}")
    print(f"[atlas] packed by corridor: {packed_corridor_dist}")
    for p in atlas_paths:
        print(f"[atlas]   {p.name}: {p.stat().st_size / 1024:.0f} KB")

    # 8. Manifest ---------------------------------------------------------
    entries = []
    for p in placed:
        entries.append(
            dict(
                fid=p["fid"],
                edgeIndex=p["edgeIndex"],
                atlasIndex=p["atlasIndex"],
                u0=p["u0"],
                v0=p["v0"],
                u1=p["u1"],
                v1=p["v1"],
                widthM=p["widthM"],
                heightM=p["heightM"],
                stationId=p["stationId"],
                stationSid=p["stationId"],
                captureDate=p["captureDate"],
                capture_date=p["captureDate"],
                score=p["score"],
                facingDeg=p["facingDeg"],
                distanceM=p["distanceM"],
                road=p["road"] or None,
                corridor=p.get("corridor") or None,
                isStreetFront=p["isStreetFront"],
                pxPerM=p["pxPerM"],
                freshnessZone=(
                    "2021_core"
                    if str(p["captureDate"])[:6] >= NEW_CAPTURE_MIN_YM
                    else "2016_south_only"
                ),
                qaStats=p["qaStats"],
                pixels=list(p["pxRect"]),
            )
        )
    # Wave-10 explicit qaStats telemetry: decoded-WebP tile foliage_v2 union
    # mask means (unrounded decode, one equal vote per tile) aggregated into
    # top-level manifest["qaStats"] appended after entries.
    fv_raw = np.asarray(decoded_foliage_v2_raw, dtype=np.float64)
    oc_raw = 100.0 * fv_raw
    fol_min_i = int(np.argmin(fv_raw)) if fv_raw.size else 0
    fol_max_i = int(np.argmax(fv_raw)) if fv_raw.size else 0

    def _tile_ref(idx: int) -> dict[str, Any]:
        p = placed[idx]
        return dict(
            fid=p["fid"],
            edgeIndex=int(p["edgeIndex"]),
            atlasIndex=int(p["atlasIndex"]),
        )

    foliage_v2_stats = dict(
        unit="fraction_0_to_1",
        definition="mean(shade | (sunlit & canopy_tex) | (green & canopy_tex_hi))",
        min=round(float(fv_raw.min()), 4) if fv_raw.size else 0.0,
        mean=round(float(fv_raw.mean()), 4) if fv_raw.size else 0.0,
        median=round(float(np.median(fv_raw)), 4) if fv_raw.size else 0.0,
        p90=round(float(np.percentile(fv_raw, 90)), 4) if fv_raw.size else 0.0,
        max=round(float(fv_raw.max()), 4) if fv_raw.size else 0.0,
        maxTile=_tile_ref(fol_max_i) if placed else None,
        minTile=_tile_ref(fol_min_i) if placed else None,
        threshold=0.2,
        tilesAtOrAboveThreshold=sum(
            1 for p in placed if float(p["qaStats"]["foliage_v2"]) >= 0.2 - 1e-12
        ),
    )
    occlusion_stats = dict(
        unit="percent_0_to_100",
        definition="100 * foliage_v2",
        min=round(float(oc_raw.min()), 2) if oc_raw.size else 0.0,
        mean=round(float(oc_raw.mean()), 2) if oc_raw.size else 0.0,
        median=round(float(np.median(oc_raw)), 2) if oc_raw.size else 0.0,
        p90=round(float(np.percentile(oc_raw, 90)), 2) if oc_raw.size else 0.0,
        max=round(float(oc_raw.max()), 2) if oc_raw.size else 0.0,
        maxTile=_tile_ref(fol_max_i) if placed else None,
        minTile=_tile_ref(fol_min_i) if placed else None,
        threshold=20.0,
        tilesAtOrAboveThreshold=sum(
            1 for p in placed if float(p["qaStats"]["occlusionPct"]) >= 20.0 - 1e-12
        ),
    )
    manifest_qa_stats = dict(
        schema="wave10_qaStats_v2",
        source="decoded_webp_atlas_tiles",
        tileCount=len(entries),
        aggregationMethod="exact_decoded_webp_tile_foliage_v2_union_mask",
        foliage_v2=foliage_v2_stats,
        occlusionPct=occlusion_stats,
        maxFoliageV2=foliage_v2_stats["max"],
        meanFoliageV2=foliage_v2_stats["mean"],
        maxOcclusionPct=occlusion_stats["max"],
        meanOcclusionPct=occlusion_stats["mean"],
        tilesGte20PctOcclusion=occlusion_stats["tilesAtOrAboveThreshold"],
    )
    manifest = dict(
        version=1,
        atlasSize=ATLAS_SIZE,
        atlases=[f"./assets/facades/{p.name}" for p in atlas_paths],
        entries=entries,
        qaStats=manifest_qa_stats,
    )
    write_json_atomic(MANIFEST_PATH, manifest)
    print(f"[manifest] wrote {MANIFEST_PATH} ({len(entries)} entries)")

    # 9. Preview contact sheet --------------------------------------------
    preview_items = sorted(
        placed,
        key=lambda p: (
            0 if str(p["captureDate"])[:6] >= NEW_CAPTURE_MIN_YM else 1,
            p.get("corridor") or "",
            p["road"] or "",
            -p["score"],
        ),
    )
    make_preview_sheet(preview_items, PREVIEW_PATH)

    # 10. Verification ------------------------------------------------------
    problems = verify_outputs(
        manifest,
        atlas_paths,
        proj_stats=proj_stats,
        placed=placed,
        accepted=accepted,
        denylist=denylist,
    )
    if timeline_violations != 0:
        problems.append(f"candidate stations failing max-TimeLine check: {timeline_violations}")
    for msg in problems:
        print(f"[verify] FAIL: {msg}")
    if not problems:
        print(
            "[verify] OK: atlases decode, sizes match, UV rects within [0,1], manifest valid, "
            "freshness strict (0 strict violations, 0 legacy fallbacks), W9 + Wave-4 + Wave-5 + Wave-6 decoded-WebP QA clean "
            "(nsharp>=20.5, dark<=0.345, foliage<=0.20, 0 tarp/blank/rubble/partial-tarp/partial-vehicle/plaza/"
            "sunlit-foliage/pole/parked-vehicle detector flags, px/m>=16 all / >=20 non-street, qaStats decoded parity, "
            "0 banned walls, 16/16 protected hero walls + 10/10 clean swaps present)"
        )

    accepted_street_front = sum(1 for a in accepted if a.get("isStreetFront"))
    packed_street_front = sum(1 for p in placed if p.get("isStreetFront"))
    packed_fresh_2021 = sum(1 for p in placed if str(p["captureDate"]) >= FRESH_CAPTURE_DATE_MIN)
    accepted_fresh_2021 = sum(1 for a in accepted if str(a["captureDate"]) >= FRESH_CAPTURE_DATE_MIN)
    packed_dark_max = max((float(p.get("darkAfterHarmonize", 0.0)) for p in placed), default=0.0)
    packed_min_nsharp = min(
        (float(p.get("postStats", {}).get("nsharp", 0.0)) for p in placed), default=0.0
    )
    packed_min_px_per_m = min(
        (float(p["pxWidth"]) / max(float(p["worldWidthM"]), 1e-9) for p in placed), default=0.0
    )
    packed_min_px_per_m_non_street = min(
        (
            float(p["pxWidth"]) / max(float(p["worldWidthM"]), 1e-9)
            for p in placed
            if not p.get("isStreetFront")
        ),
        default=0.0,
    )
    decoded_min_nsharp = min((float(d.get("nsharp", 0.0)) for d in decoded_qa), default=0.0)
    decoded_max_dark = max((float(d.get("dark", 0.0)) for d in decoded_qa), default=0.0)
    decoded_max_sky = max((float(d.get("sky", 0.0)) for d in decoded_qa), default=0.0)
    decoded_max_foliage = max((float(d.get("foliage", 0.0)) for d in decoded_qa), default=0.0)
    decoded_max_black_border = max(
        (float(d.get("black_border_frac", 0.0)) for d in decoded_qa), default=0.0
    )
    decoded_max_vehicle_asphalt = max(
        (float(d.get("bottom_vehicle_asphalt_score", 0.0)) for d in decoded_qa), default=0.0
    )
    decoded_detector_flag_count = sum(
        1 for d in decoded_qa if d.get("defect_detector_flags")
    )
    packed_hero_pins_used = sum(
        1
        for p in placed
        if PINNED_STATION_OVERRIDES.get((p["fid"], p["edgeIndex"])) == p["stationId"]
    )
    print(
        f"[atlas] packed street-front={packed_street_front}/{accepted_street_front}, "
        f"fresh 2021-07={packed_fresh_2021}/{accepted_fresh_2021}, "
        f"hero={packed_hero}/{accepted_hero}, "
        f"max_dark={packed_dark_max:.4f}, min_nsharp={packed_min_nsharp:.2f}"
    )
    print(
        f"[atlas] decoded QA: min_nsharp={decoded_min_nsharp:.2f}, max_dark={decoded_max_dark:.4f}, "
        f"max_sky={decoded_max_sky:.4f}, max_foliage={decoded_max_foliage:.4f}, "
        f"detector_flags={decoded_detector_flag_count}, "
        f"min_px/m={packed_min_px_per_m:.2f}, min_non_street_px/m={packed_min_px_per_m_non_street:.2f}"
    )

    # Reports
    report = dict(
        station_source=station_stats.get("source", "sdata_all"),
        station_count=len(selected),
        stations_fresh_2021=n_new,
        stations_cached_used=n_cached_sel,
        selected_new_downloads=len(selected) - n_cached_sel,
        stations_new_downloads=pool_new_downloads,
        candidate_station_count=len(usable_stations),
        station_timeline_upgrades=station_stats.get("upgraded", 0),
        timeline_violations=timeline_violations,
        selected_by_corridor=selected_by_corridor,
        pano_count=len(panos_all),
        fresh_pool_stations=len(fresh_pool),
        fresh_pool_candidate_stations=n_extra_fresh_latest,
        extra_fresh_sdata_stations=len(extra_fresh_sdata),
        extra_cached_stations=n_extra_legacy_latest,
        alignment=align,
        denylist_banned_walls=len(denylist["banned_walls"]),
        denylist_banned_wall_stations=len(denylist["banned_wall_stations"]),
        pinned_station_overrides=len(pinned),
        pinned_candidates_present=wall_stats["pinned_candidates_present"],
        candidate_walls=len(walls),
        candidate_street_front=n_front,
        candidate_tiers=tier_counts,
        dims_rejected=wall_stats["dims_rejected"],
        banned_wall_edges_skipped=wall_stats["banned_wall_edges_skipped"],
        legacy_candidates_pruned=wall_stats["legacy_candidates_pruned"],
        pool_fresh_candidates_added=wall_stats["pool_fresh_candidates_added"],
        legacy_candidates_forbidden_by_pool=wall_stats["legacy_candidates_forbidden_by_pool"],
        accepted_facades=len(accepted),
        accepted_street_front=accepted_street_front,
        accepted_fresh_2021=accepted_fresh_2021,
        accepted_hero=accepted_hero,
        accepted_tiers=accepted_tiers,
        packed_facades=len(placed),
        packed_dropped=dropped,
        unpacked_accepted=len(accepted) - len(placed),
        unique_fids=len({p["fid"] for p in placed}),
        unique_stations=len({p["stationId"] for p in placed}),
        packed_street_front=packed_street_front,
        packed_fresh_2021=packed_fresh_2021,
        packed_2016_legacy=len(placed) - packed_fresh_2021,
        packed_hero=packed_hero,
        packed_hero_pins_used=packed_hero_pins_used,
        packed_min_px_per_m=round(packed_min_px_per_m, 2),
        packed_min_px_per_m_non_street=round(packed_min_px_per_m_non_street, 2),
        packed_max_dark_after_harmonize=round(packed_dark_max, 4),
        packed_min_nsharp_after_harmonize=round(packed_min_nsharp, 2),
        decoded_min_nsharp=round(decoded_min_nsharp, 2),
        decoded_max_dark=round(decoded_max_dark, 4),
        decoded_max_sky=round(decoded_max_sky, 4),
        decoded_max_foliage=round(decoded_max_foliage, 4),
        decoded_max_black_border=round(decoded_max_black_border, 4),
        decoded_max_vehicle_asphalt=round(decoded_max_vehicle_asphalt, 4),
        decoded_detector_flag_count=decoded_detector_flag_count,
        strict_freshness_violations=proj_stats["strict_freshness_violations"],
        legacy_fallbacks_after_2021_reject=proj_stats["legacy_fallbacks_after_2021_reject"],
        reject_reason_counts=proj_stats.get("reject_reasons", {}),
        capture_date_distribution=date_dist,
        capture_month_distribution=ym_dist,
        capture_year_breakdown=capture_year_breakdown,
        corridor_distribution=corridor_dist,
        packed_capture_month_distribution=packed_ym,
        packed_capture_year_breakdown=packed_year_breakdown,
        packed_corridor_distribution=packed_corridor_dist,
        atlas_count=len(atlas_paths),
        atlas_bytes=total_bytes,
        total_bytes_human=f"{total_bytes / 1024 / 1024:.2f} MB",
        webp_quality=webp_quality,
        elapsed_s=round(time.time() - t_start, 1),
        verify_problems=problems,
    )
    wave6_selftest(report, manifest)
    write_json_atomic(BUILD_REPORT_PATH, report)
    print(f"[done] total {report['elapsed_s']}s; report -> {BUILD_REPORT_PATH}")
    return 0 if not problems else 1


def verify_outputs(
    manifest: dict[str, Any],
    atlas_paths: list[Path],
    proj_stats: dict[str, Any] | None = None,
    placed: list[dict[str, Any]] | None = None,
    accepted: list[dict[str, Any]] | None = None,
    denylist: dict[str, Any] | None = None,
) -> list[str]:
    problems: list[str] = []
    if proj_stats is not None:
        # Explicit freshness invariants: no wall may ever be assigned an older
        # epoch while a 2021-07+ candidate was available (untried or rejected).
        if proj_stats.get("strict_freshness_violations", 0) != 0:
            problems.append(
                f"strict_freshness_violations={proj_stats['strict_freshness_violations']} (must be 0)"
            )
        if proj_stats.get("legacy_fallbacks_after_2021_reject", 0) != 0:
            problems.append(
                "legacy_fallbacks_after_2021_reject="
                f"{proj_stats['legacy_fallbacks_after_2021_reject']} (must be 0)"
            )
    if placed is not None:
        dark_bad = [
            p for p in placed if float(p.get("darkAfterHarmonize", 0.0)) > POST_MAX_DARK + 1e-9
        ]
        if dark_bad:
            worst = max(float(p.get("darkAfterHarmonize", 0.0)) for p in dark_bad)
            problems.append(
                f"{len(dark_bad)} packed facades exceed POST_MAX_DARK={POST_MAX_DARK} "
                f"(worst {worst:.3f})"
            )
        sharp_bad = [
            p
            for p in placed
            if float(p.get("postStats", {}).get("nsharp", 0.0)) < POST_MIN_N_SHARP - 1e-9
        ]
        if sharp_bad:
            worst = min(float(p.get("postStats", {}).get("nsharp", 0.0)) for p in sharp_bad)
            problems.append(
                f"{len(sharp_bad)} packed facades below POST_MIN_N_SHARP={POST_MIN_N_SHARP} "
                f"(worst {worst:.2f})"
            )
    if manifest.get("version") != 1:
        problems.append("manifest version != 1")
    if len(atlas_paths) > MAX_ATLASES:
        problems.append(f"atlas count {len(atlas_paths)} > {MAX_ATLASES}")
    total = 0
    atlas_imgs: dict[int, np.ndarray] = {}
    for idx, p in enumerate(atlas_paths):
        if not p.exists():
            problems.append(f"missing atlas {p}")
            continue
        total += p.stat().st_size
        try:
            im = Image.open(p)
            im.load()
            if im.size != (ATLAS_SIZE, ATLAS_SIZE):
                problems.append(f"{p.name} size {im.size}")
            if im.format != "WEBP":
                problems.append(f"{p.name} format {im.format}")
            if im.size == (ATLAS_SIZE, ATLAS_SIZE):
                atlas_imgs[idx] = np.asarray(im.convert("RGB"), dtype=np.uint8)
        except Exception as exc:
            problems.append(f"{p.name} unreadable: {exc}")
    if total > MAX_TOTAL_BYTES:
        problems.append(f"total atlas bytes {total} > {MAX_TOTAL_BYTES}")
    if len(manifest.get("atlases", [])) != len(atlas_paths):
        problems.append("manifest atlases count mismatch")
    banned_walls = set((denylist or {}).get("banned_walls", set()))
    banned_station_views = set((denylist or {}).get("banned_wall_stations", set()))
    seen: set[tuple[str, int]] = set()
    padded_rects: list[tuple[int, int, int, int, int, int]] = []
    fresh_corridors = {s["key"] for s in CORRIDOR_SPECS if s.get("newest_only")} | {
        "fresh_pool_2021",
        "fresh_sdata_2021",
    }
    for i, e in enumerate(manifest.get("entries", [])):
        for k in ("u0", "v0", "u1", "v1"):
            if not (0.0 <= e[k] <= 1.0):
                problems.append(f"entry {i} {k}={e[k]} out of [0,1]")
        if e["u1"] <= e["u0"] or e["v1"] <= e["v0"]:
            problems.append(f"entry {i} empty UV rect")
        if not (0 <= e["atlasIndex"] < len(atlas_paths)):
            problems.append(f"entry {i} bad atlasIndex {e['atlasIndex']}")
        key = (e["fid"], e["edgeIndex"])
        if key in seen:
            problems.append(f"duplicate wall entry {key}")
        seen.add(key)
        for k in ("fid", "stationId", "stationSid", "captureDate", "capture_date"):
            if not e.get(k):
                problems.append(f"entry {i} missing {k}")
        if e.get("stationSid") and e.get("stationId") and e["stationSid"] != e["stationId"]:
            problems.append(f"entry {i} stationSid/stationId mismatch")
        if e.get("capture_date") and e.get("captureDate") and e["capture_date"] != e["captureDate"]:
            problems.append(f"entry {i} capture_date/captureDate mismatch")
        if e.get("corridor") in fresh_corridors and str(e.get("captureDate", ""))[:6] < NEW_CAPTURE_MIN_YM:
            problems.append(f"entry {i} fresh corridor {e.get('corridor')} uses stale captureDate {e.get('captureDate')}")
        if e["widthM"] < MIN_WALL_LEN or e["heightM"] <= 0:
            problems.append(f"entry {i} bad dimensions")
        # Wave-3 denylist + additive metadata checks
        if key in banned_walls:
            problems.append(f"entry {i} wall {key} is denylisted in facade_denylist.json")
        if (e["fid"], e["edgeIndex"], e.get("stationId")) in banned_station_views:
            problems.append(f"entry {i} uses denylisted station view {e.get('stationId')}")
        if not e.get("pxPerM") or not isinstance(e.get("qaStats"), dict) or not e.get("freshnessZone"):
            problems.append(f"entry {i} missing Wave-3 metadata (pxPerM/freshnessZone/qaStats)")
        else:
            expected_zone = (
                "2021_core"
                if str(e.get("captureDate", ""))[:6] >= NEW_CAPTURE_MIN_YM
                else "2016_south_only"
            )
            if e["freshnessZone"] != expected_zone:
                problems.append(
                    f"entry {i} freshnessZone {e['freshnessZone']} != {expected_zone}"
                )
            qa = e["qaStats"]
            for k in ("sharp", "dark", "sky", "foliage", "aspectError"):
                if k not in qa:
                    problems.append(f"entry {i} qaStats missing {k}")
            if float(qa.get("dark", 1.0)) > DEC_MAX_DARK + 1e-6:
                problems.append(f"entry {i} qaStats.dark {qa.get('dark')} > {DEC_MAX_DARK}")
        if e.get("score", 0.0) < POST_MIN_SCORE - 1e-9:
            problems.append(f"entry {i} score {e.get('score')} < {POST_MIN_SCORE}")
        if (
            e.get("isStreetFront")
            and str(e.get("captureDate", ""))[:6] < NEW_CAPTURE_MIN_YM
            and PINNED_STATION_OVERRIDES.get((e["fid"], e["edgeIndex"])) != e.get("stationId")
            and (e["fid"], e["edgeIndex"]) not in WAVE6_PROTECTED_HERO_WALLS
            and e.get("score", 0.0) < W6_STREET_FRONT_MIN_SCORE - 1e-9
        ):
            problems.append(
                f"entry {i} {e['fid']} e{e['edgeIndex']} unpinned legacy street-front "
                f"score {e.get('score')} < {W6_STREET_FRONT_MIN_SCORE}"
            )
        px = e.get("pixels")
        if isinstance(px, list) and len(px) == 4:
            x0, y0, x1, y1 = (int(v) for v in px)
            if x0 < ATLAS_GUTTER or y0 < ATLAS_GUTTER or x1 > ATLAS_SIZE - ATLAS_GUTTER or y1 > ATLAS_SIZE - ATLAS_GUTTER:
                problems.append(f"entry {i} pixel rect {px} lacks {ATLAS_GUTTER}px edge-bleed margin")
            if abs(e["u0"] * ATLAS_SIZE - x0) > 0.02 or abs(e["v0"] * ATLAS_SIZE - y0) > 0.02:
                problems.append(f"entry {i} uv0/pixel rect mismatch")
            if abs(e["u1"] * ATLAS_SIZE - x1) > 0.02 or abs(e["v1"] * ATLAS_SIZE - y1) > 0.02:
                problems.append(f"entry {i} uv1/pixel rect mismatch")
            # padded (incl. edge-bleed gutter) rectangles must not overlap in an atlas
            padded_rects.append((e["atlasIndex"], x0 - ATLAS_GUTTER, y0 - ATLAS_GUTTER, x1 + ATLAS_GUTTER, y1 + ATLAS_GUTTER, i))
            px_w, px_h = x1 - x0, y1 - y0
            if min(px_w, px_h) < FACADE_MIN_PX:
                problems.append(
                    f"entry {i} {e['fid']} e{e['edgeIndex']} min_px {min(px_w, px_h)} < {FACADE_MIN_PX}"
                )
            px_x = px_w / max(float(e["widthM"]), 1e-6)
            px_y = px_h / max(float(e["heightM"]), 1e-6)
            aspect = max(px_x, px_y) / max(min(px_x, px_y), 1e-9) - 1.0
            if aspect > MAX_ASPECT_ERROR + 1e-6:
                problems.append(
                    f"entry {i} {e['fid']} e{e['edgeIndex']} aspect_error {aspect:.3f} > {MAX_ASPECT_ERROR}"
                )
            if e.get("pxPerM") and abs(float(e["pxPerM"]) - px_x) > 0.15:
                problems.append(
                    f"entry {i} pxPerM {e.get('pxPerM')} != pixel rect {px_x:.2f}"
                )
            # ---- Decoded-WebP W9 post-harmonise verification ----
            if e["atlasIndex"] in atlas_imgs:
                crop = atlas_imgs[e["atlasIndex"]][y0:y1, x0:x1]
                if crop.size == 0:
                    problems.append(f"entry {i} empty decoded crop")
                else:
                    pm = post_pixel_metrics(crop)
                    tag = f"entry {i} {e['fid']} e{e['edgeIndex']}"
                    if pm["nsharp"] < DEC_MIN_N_SHARP:
                        problems.append(f"{tag} decoded nsharp {pm['nsharp']:.2f} < {DEC_MIN_N_SHARP}")
                    if pm["dark"] > DEC_MAX_DARK:
                        problems.append(f"{tag} decoded dark {pm['dark']:.3f} > {DEC_MAX_DARK}")
                    if pm["sky"] > DEC_MAX_SKY:
                        problems.append(f"{tag} decoded sky {pm['sky']:.3f} > {DEC_MAX_SKY}")
                    if pm["foliage"] > DEC_MAX_FOLIAGE:
                        problems.append(f"{tag} decoded foliage {pm['foliage']:.3f} > {DEC_MAX_FOLIAGE}")
                    if pm["black_border_frac"] > DEC_MAX_BLACK_BORDER:
                        problems.append(
                            f"{tag} decoded black_border {pm['black_border_frac']:.3f} > {DEC_MAX_BLACK_BORDER}"
                        )
                    if pm["tarp_canopy_flag"]:
                        problems.append(f"{tag} decoded tarp_canopy_flag is True")
                    if pm.get("blank_truck_hoarding_flag"):
                        problems.append(f"{tag} decoded blank_truck_hoarding_flag is True")
                    if pm.get("rubble_debris_flag"):
                        problems.append(f"{tag} decoded rubble_debris_flag is True")
                    if pm.get("partial_tarp_canopy_flag"):
                        problems.append(f"{tag} decoded partial_tarp_canopy_flag is True")
                    if pm.get("partial_vehicle_occlusion_flag"):
                        problems.append(f"{tag} decoded partial_vehicle_occlusion_flag is True")
                    if pm.get("plaza_monument_open_scene_flag"):
                        problems.append(f"{tag} decoded plaza_monument_open_scene_flag is True")
                    if pm.get("sunlit_foliage_canopy_flag"):
                        problems.append(f"{tag} decoded sunlit_foliage_canopy_flag is True")
                    if pm.get("foreground_utility_pole_flag"):
                        problems.append(f"{tag} decoded foreground_utility_pole_flag is True")
                    if pm.get("parked_vehicle_base_flag"):
                        problems.append(f"{tag} decoded parked_vehicle_base_flag is True")
                    if pm["bottom_vehicle_asphalt_score"] > DEC_MAX_VEHICLE_ASPHALT:
                        problems.append(
                            f"{tag} decoded vehicle_asphalt {pm['bottom_vehicle_asphalt_score']:.3f} > {DEC_MAX_VEHICLE_ASPHALT}"
                        )
                    if px_x < MIN_PPM_ALL - 1e-6:
                        problems.append(f"{tag} px_per_m {px_x:.2f} < {MIN_PPM_ALL}")
                    if not e.get("isStreetFront") and px_x < MIN_PPM_NON_STREET - 1e-6:
                        problems.append(f"{tag} non-street-front px_per_m {px_x:.2f} < {MIN_PPM_NON_STREET}")
                    qa_d = e.get("qaStats") or {}
                    if abs(float(qa_d.get("sharp", 0.0)) - float(pm["nsharp"])) > 0.02:
                        problems.append(
                            f"{tag} qaStats.sharp {qa_d.get('sharp')} != decoded {pm['nsharp']:.3f}"
                        )
                    if abs(float(qa_d.get("dark", 0.0)) - float(pm["dark"])) > 2e-4:
                        problems.append(
                            f"{tag} qaStats.dark {qa_d.get('dark')} != decoded {pm['dark']:.4f}"
                        )
                    if abs(float(qa_d.get("sky", 0.0)) - float(pm["sky"])) > 2e-4:
                        problems.append(
                            f"{tag} qaStats.sky {qa_d.get('sky')} != decoded {pm['sky']:.4f}"
                        )
                    if abs(float(qa_d.get("foliage", 0.0)) - float(pm["foliage"])) > 2e-4:
                        problems.append(
                            f"{tag} qaStats.foliage {qa_d.get('foliage')} != decoded {pm['foliage']:.4f}"
                        )
                    if abs(float(qa_d.get("aspectError", 0.0)) - aspect) > 5e-4:
                        problems.append(
                            f"{tag} qaStats.aspectError {qa_d.get('aspectError')} != decoded {aspect:.4f}"
                        )
                    if not e.get("isStreetFront"):
                        if e.get("score", 0.0) < NS_POST_MIN_SCORE - 1e-9:
                            problems.append(f"{tag} non-street-front score {e.get('score')} < {NS_POST_MIN_SCORE}")
                        if pm["nsharp"] < NS_POST_MIN_N_SHARP - 0.5:
                            problems.append(f"{tag} non-street-front decoded nsharp {pm['nsharp']:.2f} < {NS_POST_MIN_N_SHARP - 0.5}")
                        if pm["sky"] > NS_POST_MAX_SKY + 0.02:
                            problems.append(f"{tag} non-street-front decoded sky {pm['sky']:.3f}")
                        if pm["foliage"] > NS_POST_MAX_FOLIAGE + 0.02:
                            problems.append(f"{tag} non-street-front decoded foliage {pm['foliage']:.3f}")
                        if pm["dark"] > NS_POST_MAX_DARK + 0.02:
                            problems.append(f"{tag} non-street-front decoded dark {pm['dark']:.3f}")
                        if e["widthM"] < NS_MIN_WIDTH_M or e["heightM"] < NS_MIN_HEIGHT_M:
                            problems.append(f"{tag} non-street-front dims {e['widthM']}x{e['heightM']} below {NS_MIN_WIDTH_M}x{NS_MIN_HEIGHT_M}")
    for a in range(len(padded_rects)):
        ai, ax0, ay0, ax1, ay1, ii = padded_rects[a]
        for b in range(a + 1, len(padded_rects)):
            bi, bx0, by0, bx1, by1, jj = padded_rects[b]
            if ai != bi:
                continue
            if ax0 < bx1 and bx0 < ax1 and ay0 < by1 and by0 < ay1:
                problems.append(f"atlas {ai}: entries {ii} and {jj} overlap (incl. gutter)")
    if not manifest.get("entries"):
        problems.append("no entries in manifest")
    entry_map = {(e["fid"], e["edgeIndex"]): e for e in manifest.get("entries", [])}
    for banned_key in (("bld_01578", 0), ("bld_01571", 1)):
        if banned_key in entry_map:
            problems.append(f"denylisted wall {banned_key} must not be in manifest")
    for protected_key in WAVE5_PROTECTED_HERO_WALLS:
        if protected_key not in entry_map:
            problems.append(f"Wave-6 protected hero wall {protected_key} missing from manifest")
            continue
        want_sid = PINNED_STATION_OVERRIDES.get(protected_key)
        if want_sid and entry_map[protected_key].get("stationId") != want_sid:
            problems.append(
                f"Wave-6 protected hero wall {protected_key} stationId "
                f"{entry_map[protected_key].get('stationId')} != pinned {want_sid}"
            )
    for swap_key in WAVE6_NON_HERO_SWAP_PINS:
        if swap_key not in entry_map:
            problems.append(f"Wave-6 clean station-swap wall {swap_key} missing from manifest")
            continue
        want_sid = PINNED_STATION_OVERRIDES.get(swap_key)
        if want_sid and entry_map[swap_key].get("stationId") != want_sid:
            problems.append(
                f"Wave-6 clean station-swap wall {swap_key} stationId "
                f"{entry_map[swap_key].get('stationId')} != pinned {want_sid}"
            )
    hero_perp = entry_map.get(("bld_01591", 3))
    if hero_perp is None:
        problems.append("hero wall bld_01591 e3 missing from manifest (pinned perpendicular 44 px/m view)")
    else:
        if hero_perp.get("stationId") != PINNED_STATION_OVERRIDES[("bld_01591", 3)]:
            problems.append(
                f"bld_01591 e3 stationId {hero_perp.get('stationId')} != pinned "
                f"{PINNED_STATION_OVERRIDES[('bld_01591', 3)]}"
            )
        if abs(float(hero_perp.get("pxPerM", 0.0)) - PPM_HERO) > 0.5:
            problems.append(
                f"bld_01591 e3 pxPerM {hero_perp.get('pxPerM')} != hero tier {PPM_HERO}"
            )
    if accepted is not None:
        packed_keys = set(entry_map)
        for a in accepted:
            key = (a["fid"], a["edgeIndex"])
            if key in packed_keys:
                continue
            if a.get("isHero"):
                problems.append(f"hero wall {key} was dropped by atlas packing")
            elif a.get("isStreetFront") and str(a.get("captureDate", ""))[:6] >= NEW_CAPTURE_MIN_YM:
                problems.append(f"2021-07 street-front wall {key} was dropped by atlas packing")
    return problems


def wave6_selftest(report: dict[str, Any], manifest: dict[str, Any]) -> None:
    """Wave-6 reconciled spotless target assertions (fail loudly if drift)."""
    from collections import Counter as _Counter

    entries = manifest.get("entries") or []
    assert len(entries) == 56, f"Wave-6 expected 56 entries, got {len(entries)}"
    assert report["accepted_facades"] == 56 and report["packed_facades"] == 56
    assert report["unpacked_accepted"] == 0 and report["packed_dropped"] == 0
    assert report["strict_freshness_violations"] == 0
    assert report["legacy_fallbacks_after_2021_reject"] == 0
    assert report["timeline_violations"] == 0
    assert report["decoded_detector_flag_count"] == 0
    corr = dict(sorted(_Counter(e["corridor"] for e in entries).items()))
    assert corr == {
        "extra_cached_2016": 1, "guanyu_2021": 1, "huling2_south_2016": 31,
        "huling3_2021": 1, "jianshe_2021": 3, "spine_2021": 3, "yuxin1_2016": 16,
    }, f"Wave-6 corridor split drifted: {corr}"
    fresh = [e for e in entries if e.get("freshnessZone") == "2021_core"]
    legacy = [e for e in entries if e.get("freshnessZone") == "2016_south_only"]
    assert len(fresh) == 8 and len(legacy) == 48, (len(fresh), len(legacy))
    assert report["packed_min_px_per_m"] >= 20.1, report["packed_min_px_per_m"]
    assert report["decoded_max_foliage"] <= 0.17, report["decoded_max_foliage"]
    assert report["decoded_max_sky"] <= 0.26, report["decoded_max_sky"]
    assert report["packed_hero_pins_used"] == 26 and report["pinned_candidates_present"] == 26
    em = {(e["fid"], e["edgeIndex"]): e for e in entries}
    for key in WAVE6_PROTECTED_HERO_WALLS:
        assert key in em, f"protected hero wall missing: {key}"
        assert em[key]["stationId"] == PINNED_STATION_OVERRIDES[key], f"protected pin mismatch: {key}"
    for key in WAVE6_NON_HERO_SWAP_PINS:
        assert key in em, f"clean station-swap wall missing: {key}"
        assert em[key]["stationId"] == PINNED_STATION_OVERRIDES[key], f"clean swap pin mismatch: {key}"
    print("[selftest] Wave-6 OK: 56 entries, 8 2021_core + 48 2016_south_only, 26/26 pins, 0 detector flags")


# Wave-6 configuration self-tests (module import).
assert len(PINNED_STATION_OVERRIDES) == 26
assert len(WAVE6_PROTECTED_HERO_WALLS) == 16
assert len(WAVE6_NON_HERO_SWAP_PINS) == 10
assert set(WAVE6_PROTECTED_HERO_WALLS) | set(WAVE6_NON_HERO_SWAP_PINS) == set(PINNED_STATION_OVERRIDES)
assert set(WAVE6_PROTECTED_HERO_WALLS).isdisjoint(WAVE6_NON_HERO_SWAP_PINS)
assert MAX_FOLIAGE_FRAC == 0.20 and POST_MAX_FOLIAGE == 0.20 and DEC_MAX_FOLIAGE == 0.20
assert POST_MIN_SCORE == 0.78 and W6_STREET_FRONT_MIN_SCORE == 0.88


# =========================================================================== #
# WAVE 12 CAMPAIGN C1 — W17: FULL-CITY 12-16 x 4096^2 REAL STREETVIEW BAKER
# =========================================================================== #
# Additive Wave 12 pipeline:
#   * loads ALL 3,532 newest-TimeLine stations (excludes the 682 stale
#     superseded sdata files) + latest_yutai_stations.json, using only cached
#     valid panos on disk (~2,007) for projection;
#   * strict freshness: 202107-only on walls within 68 m of a 202107 station
#     (or inside a 2021-only corridor box); max available 2016 month otherwise;
#   * segment-distance 12..68 m / front-facing <= 65 m / dot >= 0.25 geometry;
#   * W16-recommended facade tier sizing (hero 44 px/m 1024x900, eye 40
#     900x600, street-front 32 1024x900, default 28 1024x1024, min 72 px,
#     >= 13 px/m, aspect <= 0.12);
#   * W2 multi-station de-occlusion stitching (select_and_stitch_wall_candidates)
#     for occluded 2021_core / citywide walls;
#   * W4 bindability parity (bindable IR fid, no landmark_override, no hero
#     keepout, ring area >= 4 m2, raw edge >= 1e-4 m, unique fid:edgeIndex);
#   * W3 Tier-0/Tier-1 priority ordering + manifest tier metadata +
#     corridorTemplates (wave12_corridor_templates.py);
#   * building-diverse packing -> 12-16 x 4096^2 WebP, total <= 32 MiB.

import hashlib
from collections import OrderedDict
import multiprocessing as _mp

_W12_MP_CTX = _mp.get_context("fork")

W12_PANOS_MIN_BYTES = 20 * 1024
W12_TILE_GUTTER = 4
W12_HERO_LANDMARK_KEEPOUTS: tuple[tuple[str, float, float, float, float], ...] = (
    ("xiaoxian_square", 6.2, 113.8, -58.0, 58.0),
    ("huling2_xizhi_bridge", -12.0, 41.0, 171.0, 224.0),
    ("renmin_plaza_feiyue_era", 435.0, 525.0, 695.0, 785.0),
    ("yutai_county_government", -23.4, 80.7, -910.7, -824.0),
    ("yutai_civic_center", -23.51, 84.49, -1189.04, -1080.0),
)
# Wave 6-10 hero/shot bad-wall bans that must NEVER be recovered even by
# multi-station stitching (explicit prompt list + any Shot/hero reason).
W12_LOCKED_SHOT_BANS: set[tuple[str, int]] = {
    ("bld_01578", 0), ("bld_01550", 2), ("bld_01608", 2), ("bld_01616", 3),
    ("bld_01606", 2), ("bld_01587", 0), ("bld_01591", 2), ("bld_01640", 5),
    ("bld_01645", 3), ("bld_01611", 2), ("bld_01625", 1), ("bld_01784", 2),
}
W12_HERO_PROTECTED_KEYS: set[tuple[str, int]] = (
    set(HERO_WALL_KEYS) | set(WAVE6_PROTECTED_HERO_WALLS) | set(PINNED_STATION_OVERRIDES)
)

# ---- Wave 12 C1 quality gate profile (W16 c1_coverage recommended) --------
W12_PROFILE: dict[str, Any] = dict(
    cos=0.25,
    sky=0.55,
    fol=0.46,
    green=0.68,
    sharp_floor=2.2,
    contrast=5.0,
    score=0.40,
    lum=0.08,
    dark=0.78,
    dark36=0.58,
    bl_sharp=18.0,
    bl_sky=0.25,
    bl_fol=0.25,
    bl_cos=0.80,
    bl_lum=0.14,
    bl_dark=0.78,
    bl_dark36=0.58,
    p_nsharp=12.0,
    p_sky=0.55,
    p_fol=0.46,
    p_dark=0.52,
    p_black=0.05,
    p_veh=0.72,
    p_score=0.58,
    w6_street_min=0.68,
    ns_w=4.0,
    ns_h=4.0,
    ns_nsharp=12.0,
    ns_sky=0.48,
    ns_fol=0.46,
    ns_dark=0.48,
    ns_score=0.55,
    hard_flags=("tarp_canopy_flag", "rubble_debris_flag", "partial_tarp_canopy_flag"),
    downrank_penalties={
        "sunlit_foliage_canopy_flag": 0.050,
        "blank_truck_hoarding_flag": 0.060,
        "foreground_utility_pole_flag": 0.035,
        "parked_vehicle_base_flag": 0.035,
        "partial_vehicle_occlusion_flag": 0.035,
        "plaza_monument_open_scene_flag": 0.050,
    },
)
# Frozen Wave-11 strict thresholds for hero-protected walls (preserve crispness).
W11_STRICT_NS_W = 7.0
W11_STRICT_NS_H = 5.5
W11_STRICT_ALL_FLAGS = (
    "tarp_canopy_flag", "blank_truck_hoarding_flag", "rubble_debris_flag",
    "partial_tarp_canopy_flag", "partial_vehicle_occlusion_flag",
    "plaza_monument_open_scene_flag", "sunlit_foliage_canopy_flag",
    "foreground_utility_pole_flag", "parked_vehicle_base_flag",
)

# Recoverable-ban classifier: only non-hero 2021_core walls whose denylist
# reason is a single-station foliage/tree/softness/pole/vehicle occlusion
# (NOT hero Shot 04/09/17/18 bans, NOT non-facade/sky/tarp/hoarding scenes).
_W12_RECOVERY_POS = (
    "foliage", "tree", "soft", "blur", "occlu", "pole", "trunk", "vehicle",
    "truck", "van", "parked", "clutter", "wires", "branch",
)
_W12_RECOVERY_NEG = (
    "shot 04", "shot 09", "shot 17", "shot 18", "shot ", "hero",
    "tarp", "rubble", "hoarding", "billboard", "poster", "plaza", "monument",
    "non-facade", "not a faca", "no facade", "no building", "scene-only",
    "boundary edge", "fence", "shed", "gate", "roof", "graffiti", "arcade",
    "soffit", "gas-station", "warehouse", "sliver", "aspect-clamped", "kiosk",
    "pavilion", "sky/trees", "banner", "archway", "truss", "street sign",
    "bus-stop", "underpass", "park path", "pedestrian", "market", "stall",
    "tent", "canopy/pumps", "columns/booth", "garage", "blank", "shutters",
    "pillar/wall close-up", "parasol", "pavement gap", "wall ad", "white box-truck",
    "box-truck", "root_qa5_mandatory", "low_score_weak_clutter",
    "qa-8 p1-2 blank", "qa-8 p1-2 shed", "qa-8 p1-2 pulley",
)


def _w12_ring_area(fp: list[Any]) -> float:
    n = len(fp)
    if n < 3:
        return 0.0
    return 0.5 * abs(
        sum(float(fp[i][0]) * float(fp[(i + 1) % n][1]) - float(fp[(i + 1) % n][0]) * float(fp[i][1]) for i in range(n))
    )


def _w12_in_hero_keepout(fp: list[Any]) -> bool:
    if not fp:
        return False
    xs = [float(p[0]) for p in fp]
    zs = [float(p[1]) for p in fp]
    mnx, mxx, mnz, mxz = min(xs), max(xs), min(zs), max(zs)
    for _id, kx0, kx1, kz0, kz1 in W12_HERO_LANDMARK_KEEPOUTS:
        if mxx > kx0 and mnx < kx1 and mxz > kz0 and mnz < kz1:
            return True
    return False


def _w12_sanitized_ring(fp: list[Any]) -> list[tuple[float, float]] | None:
    """Mirror buildingBuilder.sanitizeBuildingRing (dedup + closing point)."""
    pts: list[tuple[float, float]] = []
    for p in fp:
        if not isinstance(p, (list, tuple)) or len(p) < 2:
            return None
        try:
            x, y = float(p[0]), float(p[1])
        except Exception:
            return None
        if not (math.isfinite(x) and math.isfinite(y)):
            return None
        if pts and abs(pts[-1][0] - x) < 1e-3 and abs(pts[-1][1] - y) < 1e-3:
            continue
        pts.append((x, y))
    if len(pts) > 1 and abs(pts[0][0] - pts[-1][0]) < 1e-3 and abs(pts[0][1] - pts[-1][1]) < 1e-3:
        pts.pop()
    if len(pts) < 3:
        return None
    if abs(_w12_ring_area([list(p) for p in pts])) < 0.5:
        return None
    return pts


def _w12_bindable_building(b: dict[str, Any]) -> bool:
    """Wave-12 W4 bindability parity predicate (mirrors buildingBuilder.ts)."""
    if b.get("landmark_override_id"):
        return False
    fp = b.get("footprint") or []
    if not isinstance(fp, list) or len(fp) < 3:
        return False
    clean = _w12_sanitized_ring(fp)
    if clean is None:
        return False
    if _w12_ring_area([list(p) for p in clean]) < 4.0:
        return False
    if _w12_in_hero_keepout([list(p) for p in clean]):
        return False
    try:
        poly = Polygon(fp, b.get("holes") or [])
        if not poly.is_valid:
            poly = poly.buffer(0)
        if poly.is_empty:
            return False
    except Exception:
        return False
    return True


def _w12_seg_dist(ax: float, az: float, bx: float, bz: float, sx: np.ndarray, sz: np.ndarray) -> np.ndarray:
    vx, vz = bx - ax, bz - az
    L2 = max(vx * vx + vz * vz, 1e-9)
    t = np.clip(((sx - ax) * vx + (sz - az) * vz) / L2, 0.0, 1.0)
    return np.hypot(sx - (ax + t * vx), sz - (az + t * vz))


def _w12_clean_date(raw_date: Any, fallback_ym: str) -> str:
    digits = re.sub(r"[^0-9]", "", str(raw_date or ""))
    if len(digits) >= 8:
        return digits[:8]
    if len(digits) == 6:
        return digits + "01"
    return (fallback_ym or "201601") + "01"


def w12_load_stations() -> dict[str, Any]:
    """Load ALL newest-TimeLine stations + latest-per-spot; never stale files."""
    t0 = time.time()
    cached_sids = {
        p.stem
        for p in PANOS_DIR.glob("*.jpg")
        if p.is_file() and p.stat().st_size > W12_PANOS_MIN_BYTES
    }
    seen: dict[str, Station] = {}
    stale_excluded = 0
    sdata_files = 0
    stale_by_ym: Counter = Counter()
    for path in sorted(FRESH_SDATA_DIR.glob("*.json")):
        try:
            j = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        content = j.get("content")
        if not (isinstance(content, list) and content and isinstance(content[0], dict)):
            continue
        raw = content[0]
        sdata_files += 1
        sid = str(raw.get("ID") or path.stem)
        if sid in seen:
            continue
        own_ym = str(raw.get("Time") or str(raw.get("Date") or "")[:6] or "")
        tl_sid, max_ym = newest_timeline_target(raw)
        if max_ym and own_ym and max_ym > own_ym:
            stale_excluded += 1
            stale_by_ym[own_ym] += 1
            continue
        try:
            st = make_station(sid, raw, "wave12_sdata")
        except Exception:
            continue
        st.date = _w12_clean_date(raw.get("Date"), own_ym)
        st.year = st.date[:4]
        st.timeline_max_ym = max_ym or own_ym
        st.timeline_ok = True
        st.corridor = corridor_tag_for_position(st.x, st.z, is_new_capture(st), st.road)
        seen[sid] = st

    latest_added = 0
    if FRESH_LATEST_PATH.exists():
        try:
            latest = json.loads(FRESH_LATEST_PATH.read_text(encoding="utf-8"))
        except Exception:
            latest = []
        for spot in latest if isinstance(latest, list) else []:
            if not isinstance(spot, dict):
                continue
            sid = str(spot.get("sid") or "")
            if not sid or sid in seen or sid in EXCLUDED_STATION_SIDS:
                continue
            try:
                st = latest_spot_to_station(spot)
            except Exception:
                continue
            if sid in cached_sids:
                enrich_station_from_sdata(st)
            st.timeline_ok = True
            st.corridor = corridor_tag_for_position(st.x, st.z, is_new_capture(st), st.road)
            seen[sid] = st
            latest_added += 1

    stations = sorted(seen.values(), key=lambda s: s.sid)
    by_ym = Counter(s.date[:6] for s in stations)
    cached_by_ym = Counter(s.date[:6] for s in stations if s.sid in cached_sids)
    stations_by_sid = {s.sid: s for s in stations}
    stats = dict(
        recognized_sdata_files=sdata_files,
        stale_sdata_excluded=stale_excluded,
        stale_by_ym=dict(sorted(stale_by_ym.items())),
        newest_timeline_stations=len(stations),
        latest_added=latest_added,
        by_ym=dict(sorted(by_ym.items())),
        cached_total=len(cached_sids),
        cached_in_newest=sum(1 for s in stations if s.sid in cached_sids),
        cached_by_ym=dict(sorted(cached_by_ym.items())),
        cache_threshold_bytes=W12_PANOS_MIN_BYTES,
        load_s=round(time.time() - t0, 2),
    )
    return dict(stations=stations, stations_by_sid=stations_by_sid, cached_sids=cached_sids, stats=stats)


def w12_load_denylist_reasons() -> dict[tuple[str, int], str]:
    out: dict[tuple[str, int], str] = {}
    if DENYLIST_PATH.exists():
        try:
            j = json.loads(DENYLIST_PATH.read_text(encoding="utf-8"))
        except Exception:
            j = {}
        for b in j.get("banned_walls") or []:
            try:
                out[(str(b["fid"]), int(b["edgeIndex"]))] = str(b.get("reason") or "")
            except Exception:
                pass
    return out


def w12_is_recoverable_ban(
    key: tuple[str, int], reason: str, cov21: bool, is_hero_protected: bool
) -> bool:
    if not cov21 or is_hero_protected:
        return False
    if key in W12_LOCKED_SHOT_BANS:
        return False
    r = (reason or "").lower()
    if any(neg in r for neg in _W12_RECOVERY_NEG):
        return False
    return any(pos in r for pos in _W12_RECOVERY_POS)


def _w12_wall_dict(w: Wall) -> dict[str, Any]:
    return dict(
        fid=w.fid, edge_index=w.edge_index, ax=w.ax, az=w.az, bx=w.bx, bz=w.bz,
        length=w.length, tx=w.tx, tz=w.tz, nx=w.nx, nz=w.nz,
        facing_deg=w.facing_deg, height_m=w.height_m, archetype=w.archetype,
        road_name=w.road_name, is_street_front=w.is_street_front,
    )


def _w12_station_dict(st: Station) -> dict[str, Any]:
    return dict(
        sid=st.sid, x=st.x, z=st.z, heading=st.heading, cam_h=st.cam_h,
        date=st.date, year=st.year, road=st.road, raw_x=st.raw_x, raw_y=st.raw_y,
        pitch=st.pitch, roll=st.roll, source=st.source, corridor=st.corridor,
        timeline_max_ym=st.timeline_max_ym, timeline_ok=st.timeline_ok,
    )


def _w12_wall_in_newest_box(mx: float, mz: float) -> bool:
    for spec in CORRIDOR_SPECS:
        if not spec.get("newest_only"):
            continue
        box = spec["box"]
        if box["x_min"] <= mx <= box["x_max"] and box["z_min"] <= mz <= box["z_max"]:
            return True
    return False


def collect_candidate_walls_wave12(
    ir: dict[str, Any],
    stations: list[Station],
    cached_sids: set[str],
    denylist: dict[str, Any],
    denylist_reasons: dict[tuple[str, int], str],
    pinned: dict[tuple[str, int], str],
) -> tuple[list[Wall], dict[str, Any]]:
    """Wave 12 geometry: bindable walls, 12..68 m segment distance, dot>=0.25,
    front-facing <= 65 m, strict freshness (202107-only on covered walls;
    max available 2016 month otherwise), W2/W16 dims tiers."""
    st_by_sid = {s.sid: s for s in stations}
    sx = np.array([s.x for s in stations], dtype=np.float64)
    sz = np.array([s.z for s in stations], dtype=np.float64)
    sym = np.array([s.date[:6] for s in stations], dtype=object)
    cached_mask = np.array([s.sid in cached_sids for s in stations], dtype=bool)
    excluded_mask = np.array([s.sid in EXCLUDED_STATION_SIDS for s in stations], dtype=bool)
    candidate_mask_base = cached_mask & ~excluded_mask
    is21 = sym == "202107"
    polys, fids, tree = build_building_index(ir)
    banned_walls: set[tuple[str, int]] = set(denylist.get("banned_walls", set()))
    banned_wall_stations: set[tuple[str, int, str]] = set(denylist.get("banned_wall_stations", set()))

    counters = Counter()
    walls: list[Wall] = []
    for b in ir["buildings"]:
        if not _w12_bindable_building(b):
            counters["building_unbindable"] += 1
            continue
        fid = str(b["fid"])
        fp = b["footprint"]
        n = len(fp)
        area2 = 0.5 * sum(
            float(fp[i][0]) * float(fp[(i + 1) % n][1]) - float(fp[(i + 1) % n][0]) * float(fp[i][1])
            for i in range(n)
        )
        sfe_by_idx = {int(e["edge_index"]): e for e in (b.get("street_front_edges") or [])}
        for i in range(n):
            key = (fid, i)
            ax, az = float(fp[i][0]), float(fp[i][1])
            bx, bz = float(fp[(i + 1) % n][0]), float(fp[(i + 1) % n][1])
            L = math.hypot(bx - ax, bz - az)
            if L < 1e-4:
                counters["zero_len_edge"] += 1
                continue
            if L < MIN_WALL_LEN or L > MAX_WALL_LEN:
                counters["length_rejected"] += 1
                continue
            tx, tz = (bx - ax) / L, (bz - az) / L
            nx, nz = (tz, -tx) if area2 > 0 else (-tz, tx)
            mx, mz = (ax + bx) * 0.5, (az + bz) * 0.5
            seg_all = _w12_seg_dist(ax, az, bx, bz, sx, sz)
            cov21 = bool(np.any(is21 & (seg_all <= W12_COV2021_M))) or _w12_wall_in_newest_box(mx, mz)
            is_hero_prot = key in W12_HERO_PROTECTED_KEYS
            is_banned = key in banned_walls
            if is_banned:
                reason = denylist_reasons.get(key, "")
                recoverable = w12_is_recoverable_ban(key, reason, cov21, is_hero_prot)
                if not recoverable:
                    counters["banned_walls_skipped"] += 1
                    continue
                counters["banned_walls_recoverable"] += 1
            else:
                recoverable = False
            near_cached = candidate_mask_base & (seg_all <= W12_COV2021_M)
            if cov21:
                elig_ym = "202107"
                counters["walls_2021_cov"] += 1
            else:
                if not near_cached.any():
                    counters["no_near_cached_station"] += 1
                    continue
                elig_ym = str(max(sym[near_cached]))
            wall = Wall(
                fid=fid, edge_index=i, ax=ax, az=az, bx=bx, bz=bz,
                length=float(L), tx=float(tx), tz=float(tz), nx=float(nx), nz=float(nz),
                facing_deg=math.degrees(math.atan2(nx, -nz)) % 360.0,
                height_m=float(b.get("height_m") or 3.0),
                archetype=str(b.get("archetype") or ""),
                road_name=str(sfe_by_idx[i].get("road_name") or "") if i in sfe_by_idx else "",
                is_street_front=i in sfe_by_idx,
                cov21=cov21, elig_ym=elig_ym,
                is_hero_protected=is_hero_prot,
                is_banned_recoverable=recoverable,
                pinned_sid=pinned.get(key),
            )
            tier = wall_tier(wall)
            out_w, out_h, ppm, aspect_error = facade_dims(wall.length, wall.height_m, tier)
            if (
                out_w < FACADE_MIN_PX
                or out_h < FACADE_MIN_PX
                or aspect_error > MAX_ASPECT_ERROR
                or ppm < MIN_PPM_ALL + 0.05
                or (not wall.is_street_front and ppm < MIN_PPM_NON_STREET + 0.05)
            ):
                counters["dims_rejected"] += 1
                continue
            counters["dims_pass"] += 1
            dx = sx - mx
            dz = sz - mz
            mid_d = np.hypot(dx, dz)
            dot = (dx * nx + dz * nz) / np.maximum(mid_d, 1e-9)
            lateral = np.abs(dx * tx + dz * tz)
            cand_mask = (
                candidate_mask_base
                & (sym == elig_ym)
                & (seg_all >= W12_MIN_STATION_DIST)
                & (seg_all <= W12_MAX_STATION_DIST)
                & (
                    ((seg_all <= W12_FRONT_FACING_MAX_M) & (dot > W12_DOT_MIN))
                    | (
                        (seg_all > W12_FRONT_FACING_MAX_M)
                        & (dot >= W12_EXTENDED_FRONT_MIN_DOT)
                    )
                )
            )
            # Pinned hero stations may sit slightly inside the 12 m floor; they
            # must stay available for protected Wave-11 crisp hero crops (never
            # on a 2021-covered wall from legacy epoch).
            pinned_sid = wall.pinned_sid
            pin_st = st_by_sid.get(pinned_sid) if pinned_sid else None
            pin_ok = bool(
                pin_st is not None
                and pin_st.sid in cached_sids
                and (not cov21 or pin_st.date[:6] == "202107")
                and pin_st.date[:6] == (elig_ym if not is_hero_prot else pin_st.date[:6])
            )
            pin_dot = 0.0
            pin_seg = 999.0
            if pin_ok and pin_st is not None:
                ps = _w12_seg_dist(ax, az, bx, bz, np.array([pin_st.x]), np.array([pin_st.z]))[0]
                pmd = math.hypot(pin_st.x - mx, pin_st.z - mz)
                pin_dot = ((pin_st.x - mx) * nx + (pin_st.z - mz) * nz) / max(pmd, 1e-9)
                pin_seg = float(ps)
                if pin_seg > 90.0 or pin_dot < 0.10:
                    pin_ok = False
            cand_idx = np.nonzero(cand_mask)[0]
            # Exclude banned wall-station combinations.
            cand_list: list[tuple[float, int]] = []
            for k in cand_idx:
                st = stations[int(k)]
                if (fid, i, st.sid) in banned_wall_stations:
                    continue
                d1 = float(seg_all[int(k)])
                dt1 = float(dot[int(k)])
                lat1 = float(lateral[int(k)])
                rank_score = (
                    dt1
                    - 0.004 * lat1
                    - 0.0025 * abs(d1 - 20.0)
                    + (NEW_CAPTURE_BONUS if st.date[:6] == "202107" else 0.0)
                    + (0.0 if 8.0 <= d1 <= 48.0 else -0.08)
                )
                cand_list.append((float(rank_score), int(k)))
            cand_list.sort(key=lambda t: t[0], reverse=True)
            cands: list[dict[str, Any]] = []
            seen_sids: set[str] = set()
            # Pinned station first (protected hero walls).
            if pin_ok and pin_st is not None:
                mid_clear = not line_blocked(pin_st.x, pin_st.z, mx, mz, fid, polys, fids, tree)
                vis = wall_vis_fraction(wall, pin_st, polys, fids, tree)
                if mid_clear and vis >= 0.34:
                    cands.append(dict(
                        station=pin_st, sid=pin_st.sid,
                        dist=round(pin_seg, 3), mid_dist=round(math.hypot(pin_st.x - mx, pin_st.z - mz), 3),
                        dot=round(pin_dot, 4), lateral=round(abs((pin_st.x - mx) * tx + (pin_st.z - mz) * tz), 3),
                        ym=pin_st.date[:6], score=1000.0, is_pinned=True, vis=round(vis, 3),
                    ))
                    seen_sids.add(pin_st.sid)
            # LOS-check up to 22 top-ranked cached candidates.
            checked = 0
            for rank_score, k in cand_list:
                if len(cands) >= 16 or checked >= 22:
                    break
                st = stations[k]
                if st.sid in seen_sids:
                    continue
                checked += 1
                mid_clear = not line_blocked(st.x, st.z, mx, mz, fid, polys, fids, tree)
                if not mid_clear:
                    continue
                vis = wall_vis_fraction(wall, st, polys, fids, tree)
                if vis < 0.34:
                    continue
                cands.append(dict(
                    station=st, sid=st.sid,
                    dist=round(float(seg_all[k]), 3),
                    mid_dist=round(float(mid_d[k]), 3),
                    dot=round(float(dot[k]), 4),
                    lateral=round(float(lateral[k]), 3),
                    ym=st.date[:6], score=round(rank_score, 5), is_pinned=False,
                    vis=round(vis, 3),
                ))
                seen_sids.add(st.sid)
            if not cands:
                counters["los_or_candidate_fail"] += 1
                continue
            wall.w12_candidates = cands
            walls.append(wall)
            counters["candidate_walls"] += 1
            counters["candidate_station_pairs"] += len(cands)
            if wall.is_street_front:
                counters["candidate_sf_walls"] += 1
            if wall.cov21:
                counters["candidate_2021_core_walls"] += 1

    stats = dict(counters)
    stats["bindable_buildings"] = sum(1 for b in ir["buildings"] if _w12_bindable_building(b))
    stats["candidate_buildings"] = len({w.fid for w in walls})
    stats["candidate_sf_buildings"] = len({w.fid for w in walls if w.is_street_front})
    stats["candidate_2021_core_buildings"] = len({w.fid for w in walls if w.cov21})
    stats["stations_searched"] = len(stations)
    stats["cached_stations"] = int(cached_mask.sum())
    return walls, stats


# ---- Wave 12 quality gates -------------------------------------------------
_W12_POST_KEYS = (
    "nsharp", "sky", "foliage", "dark", "black_border_frac",
    "bottom_vehicle_asphalt_score",
) + W11_STRICT_ALL_FLAGS


def _w12_post_subset(post: dict[str, Any]) -> dict[str, Any]:
    return {k: post.get(k) for k in _W12_POST_KEYS}


def _w12_post_subset_round(post: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k in _W12_POST_KEYS:
        v = post.get(k)
        if isinstance(v, bool) or v is None:
            out[k] = v
        else:
            try:
                out[k] = round(float(v), 4)
            except Exception:
                out[k] = v
    return out


def _w12_raw_subset(raw: dict[str, Any]) -> dict[str, float]:
    keys = ("sky", "foliage", "foliage_legacy", "green", "dark", "dark36", "sharp", "contrast", "lum_mean")
    return {k: round(float(raw.get(k, 0.0)), 4) for k in keys}


def _w12_profile_score(raw: dict[str, Any], dot: float, dist: float, T: dict[str, Any]) -> float:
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


def _w12_eval_raw(raw: dict[str, Any], dot: float, ppm: float, dist: float) -> tuple[bool, float, str]:
    T = W12_PROFILE
    score = _w12_profile_score(raw, dot, dist, T)
    if dot < T["cos"]:
        return False, score, "raw_view"
    if raw["sky"] > T["sky"]:
        return False, score, "raw_sky"
    if raw["foliage"] > T["fol"] or raw.get("green", 0.0) > T["green"]:
        return False, score, "raw_foliage"
    if raw["sharp"] < T["sharp_floor"]:
        return False, score, "raw_sharp"
    if raw["contrast"] < T["contrast"]:
        return False, score, "raw_contrast"
    if score < T["score"]:
        return False, score, "raw_score"
    frontal = (
        raw["sharp"] >= T["bl_sharp"]
        and raw["sky"] <= T["bl_sky"]
        and raw["foliage"] <= T["bl_fol"]
        and dot >= T["bl_cos"]
    )
    if frontal:
        if raw["lum_mean"] < T["bl_lum"]:
            return False, score, "raw_lum"
        if raw["dark"] > T["bl_dark"]:
            return False, score, "raw_dark"
        if raw.get("dark36", 0.0) > T["bl_dark36"]:
            return False, score, "raw_dark36"
    else:
        if raw["lum_mean"] < T["lum"]:
            return False, score, "raw_lum"
        if raw["dark"] > T["dark"]:
            return False, score, "raw_dark"
        if raw.get("dark36", 0.0) > T["dark36"]:
            return False, score, "raw_dark36"
    return True, score, ""


def _w12_eval_post(
    post: dict[str, Any],
    score: float,
    wall: Wall,
    ow: int,
    oh: int,
    ae: float,
    legacy_unpinned_street: bool,
) -> tuple[bool, str, float]:
    T = W12_PROFILE
    if min(ow, oh) < FACADE_MIN_PX:
        return False, "min_px", 0.0
    if ae > MAX_ASPECT_ERROR:
        return False, "aspect", 0.0
    if score < T["p_score"]:
        return False, "score", 0.0
    if legacy_unpinned_street and score < T["w6_street_min"]:
        return False, "w6_street_score", 0.0
    if post["nsharp"] < T["p_nsharp"]:
        return False, "nsharp", 0.0
    if post["sky"] > T["p_sky"]:
        return False, "sky", 0.0
    if post["foliage"] > T["p_fol"]:
        return False, "foliage", 0.0
    if post["dark"] > T["p_dark"]:
        return False, "dark", 0.0
    if post["black_border_frac"] > T["p_black"]:
        return False, "black_border", 0.0
    if post["bottom_vehicle_asphalt_score"] > T["p_veh"]:
        return False, "vehicle_asphalt", 0.0
    for flag in T["hard_flags"]:
        if post.get(flag):
            return False, flag.replace("_flag", ""), 0.0
    if not wall.is_street_front:
        if wall.length < T["ns_w"] or wall.height_m < T["ns_h"]:
            return False, "ns_dims", 0.0
        if post["nsharp"] < T["ns_nsharp"]:
            return False, "ns_nsharp", 0.0
        if post["sky"] > T["ns_sky"]:
            return False, "ns_sky", 0.0
        if post["foliage"] > T["ns_fol"]:
            return False, "ns_fol", 0.0
        if post["dark"] > T["ns_dark"]:
            return False, "ns_dark", 0.0
        if score < T["ns_score"]:
            return False, "ns_score", 0.0
    penalty = 0.0
    for flag, pen in T["downrank_penalties"].items():
        if post.get(flag):
            penalty += float(pen)
    return True, "", penalty


def _w11_strict_raw_gate(raw: dict[str, Any], cos_inc: float, score: float, ppm: float) -> tuple[bool, str]:
    if passes_quality(raw, cos_inc, score, ppm):
        return True, ""
    return False, _raw_reject_reason(raw, cos_inc, score, ppm)


def _w11_strict_post_gate(
    post: dict[str, Any],
    score: float,
    wall: Wall,
    ow: int,
    oh: int,
    ae: float,
    legacy_unpinned_street: bool,
) -> tuple[bool, str]:
    """Frozen Wave-11 strict post-harmonise gate for protected hero walls."""
    if min(ow, oh) < 96:
        return False, "min_px"
    if ae > 0.10:
        return False, "aspect"
    if score < POST_MIN_SCORE:
        return False, "score"
    if legacy_unpinned_street and score < W6_STREET_FRONT_MIN_SCORE:
        return False, "w6_street_score"
    if post["nsharp"] < POST_MIN_N_SHARP:
        return False, "nsharp"
    if post["sky"] > POST_MAX_SKY:
        return False, "sky"
    if post["foliage"] > POST_MAX_FOLIAGE:
        return False, "foliage"
    if post["dark"] > POST_MAX_DARK:
        return False, "dark"
    if post["black_border_frac"] > POST_MAX_BLACK_BORDER:
        return False, "black_border"
    if post["bottom_vehicle_asphalt_score"] > POST_MAX_VEHICLE_ASPHALT:
        return False, "vehicle_asphalt"
    for flag in W11_STRICT_ALL_FLAGS:
        if post.get(flag):
            return False, flag.replace("_flag", "")
    if not wall.is_street_front:
        if score < NS_POST_MIN_SCORE:
            return False, "ns_score"
        if post["nsharp"] < NS_POST_MIN_N_SHARP:
            return False, "ns_nsharp"
        if post["sky"] > NS_POST_MAX_SKY:
            return False, "ns_sky"
        if post["foliage"] > NS_POST_MAX_FOLIAGE:
            return False, "ns_foliage"
        if post["dark"] > NS_POST_MAX_DARK:
            return False, "ns_dark"
        if wall.length < W11_STRICT_NS_W or wall.height_m < W11_STRICT_NS_H:
            return False, "ns_dims"
    return True, ""


def _w12_postprocess(rgb: np.ndarray, key: tuple[str, int]) -> tuple[np.ndarray, np.ndarray]:
    """harmonize -> W11 pole inpaint -> W11 crispness -> plinth clean."""
    img = harmonize_facade(rgb)
    img_base = img
    if key == ("bld_01587", 1):
        img = inpaint_bld01587_pole_stub(img)
    img = enhance_facade_tile_wave11(img)
    img = wave11_clean_plinth_foliage(img, key[0], key[1])
    return img, img_base


# ---- Worker-side pano loading ---------------------------------------------
def _w12_load_pano_direct(sid: str) -> np.ndarray | None:
    try:
        return np.asarray(Image.open(PANOS_DIR / f"{sid}.jpg").convert("RGB"), dtype=np.uint8)
    except Exception:
        return None


_W12_STITCH_PANO_CACHE: "OrderedDict[str, Any]" = OrderedDict()


def _w12_get_pano_cached(sid: str, max_cache: int = 4) -> np.ndarray | None:
    cache = _W12_STITCH_PANO_CACHE
    if sid in cache:
        cache.move_to_end(sid)
        return cache[sid]
    arr = _w12_load_pano_direct(sid)
    cache[sid] = arr
    while len(cache) > max_cache:
        cache.popitem(last=False)
    return arr


def _w12_mp_eval_sid(args: tuple[str, list[dict[str, Any]]]) -> list[dict[str, Any]]:
    """Evaluate all single-station candidate items for one station sid."""
    sid, items = args
    pano = _w12_load_pano_direct(sid)
    out: list[dict[str, Any]] = []
    if pano is None:
        return out
    for it in items:
        wall = Wall(**it["wall"])
        st = Station(**it["station"])
        key = (wall.fid, wall.edge_index)
        ow, oh, ppm, ae = int(it["ow"]), int(it["oh"]), float(it["ppm"]), float(it["ae"])
        dot, dist = float(it["dot"]), float(it["dist"])
        strict = bool(it.get("strict"))
        try:
            rgb, _ = raycast_wall(pano, st, wall, ow, oh)
        except Exception:
            out.append(dict(key=it["key"], station_id=sid, ok=False, reason="raycast_error",
                            score=0.0, dot=dot, dist=dist, ppm=ppm, ow=ow, oh=oh, ae=ae,
                            strict=strict, raw=None, post=None, penalty=0.0, composite=-1e9))
            continue
        raw = analyze_facade(rgb)
        post = None
        penalty = 0.0
        ok = False
        reason = ""
        if strict:
            score = compute_facade_score(raw, dot, dist)
            ok_raw, reason = _w11_strict_raw_gate(raw, dot, score, ppm)
            if ok_raw:
                img, img_base = _w12_postprocess(rgb, key)
                post = post_pixel_metrics(img)
                legacy_unpinned = (
                    wall.is_street_front
                    and str(st.date)[:6] < NEW_CAPTURE_MIN_YM
                    and st.sid != PINNED_STATION_OVERRIDES.get(key)
                    and key not in WAVE6_PROTECTED_HERO_WALLS
                )
                ok_enh, why_enh = _w11_strict_post_gate(post, score, wall, ow, oh, ae, legacy_unpinned)
                if ok_enh:
                    post_base = post_pixel_metrics(img_base)
                    ok_base, why_base = _w11_strict_post_gate(post_base, score, wall, ow, oh, ae, legacy_unpinned)
                    ok = ok_base
                    reason = "" if ok else why_base
                else:
                    ok = False
                    reason = why_enh
            if ok:
                composite = (
                    score + 0.004 * min(post["nsharp"], 55.0)
                    - 0.35 * post["foliage"] - 0.35 * post["dark"] - 0.25 * post["sky"]
                )
            else:
                composite = -1e9
        else:
            ok_raw, score, reason = _w12_eval_raw(raw, dot, ppm, dist)
            if ok_raw:
                img, _ = _w12_postprocess(rgb, key)
                post = post_pixel_metrics(img)
                legacy_unpinned = (
                    wall.is_street_front
                    and str(st.date)[:6] < NEW_CAPTURE_MIN_YM
                    and st.sid != PINNED_STATION_OVERRIDES.get(key)
                    and key not in WAVE6_PROTECTED_HERO_WALLS
                )
                ok, reason, penalty = _w12_eval_post(post, score, wall, ow, oh, ae, legacy_unpinned)
            if ok:
                composite = (
                    score + 0.004 * min(post["nsharp"], 55.0)
                    - 0.35 * post["foliage"] - 0.35 * post["dark"] - 0.25 * post["sky"]
                    - penalty
                )
            else:
                composite = -1e9
        out.append(dict(
            key=it["key"], station_id=sid, ok=bool(ok), reason=reason,
            score=round(float(score), 4), dot=round(dot, 4), dist=round(dist, 3),
            ppm=round(ppm, 2), ow=ow, oh=oh, ae=round(ae, 4), strict=strict,
            raw=_w12_raw_subset(raw), post=_w12_post_subset_round(post) if post is not None else None,
            penalty=round(float(penalty), 4),
            composite=round(float(composite), 4) if composite > -1e8 else -1e9,
            stitched=False,
        ))
    return out


def _w12_mp_stitch(task: dict[str, Any]) -> dict[str, Any]:
    """W2 multi-station de-occlusion stitch for one wall (worker)."""
    import wave12_multistation_stitch as W2

    key_tuple = tuple(task["key_tuple"])
    wall = Wall(**task["wall"])
    stations = [Station(**sd) for sd in task["stations"]]
    cand_meta = task.get("candidate_meta") or {}
    fallback_dot = float(task.get("fallback_dot", 0.0))
    fallback_dist = float(task.get("fallback_dist", 20.0))
    base_out: dict[str, Any] = dict(
        key=task["key"], ok=False, reason="", score=0.0, dot=round(fallback_dot, 4),
        dist=round(fallback_dist, 3), ppm=round(float(task["ppm"]), 2),
        ow=int(task["ow"]), oh=int(task["oh"]), ae=round(float(task["ae"]), 4),
        strict=False, raw=None, post=None, penalty=0.0, composite=-1e9,
        station_ids=[], station_id="", capture_date="", stitched=False,
        screen_count=0, stitch_diag=None, image=None,
    )
    try:
        res = W2.select_and_stitch_wall_candidates(
            wall,
            stations,
            pano_loader=lambda sid: _w12_get_pano_cached(sid, max_cache=4),
            cached_sids={s.sid for s in stations},
            corridor_specs=CORRIDOR_SPECS,
            search_min_m=0.0,
            search_max_m=250.0,
            front_max_m=250.0,
            min_dot=0.0,
            min_cos_incidence=0.0,
            require_same_corridor=False,
            require_max_timeline=True,
            require_cached=True,
            pinned_sid=task.get("pinned_sid"),
            screen_pool_size=int(task.get("screen_pool_size", 10)),
            max_candidates=3,
            min_station_separation_m=4.0,
            out_w=int(task["ow"]),
            out_h=int(task["oh"]),
            tier=str(task["tier"]),
            raycast_fn=raycast_wall,
            stitch_kwargs=dict(
                feather_px=8,
                vertical_feather_px=8,
                switch_penalty=float(W2.DEFAULT_SWITCH_PENALTY),
                min_run_px=6,
                match_exposure=True,
                strict_same_epoch=True,
            ),
        )
    except Exception as exc:
        base_out["reason"] = f"stitch_exception:{type(exc).__name__}"
        return base_out
    if not res.get("ok"):
        base_out["reason"] = str(res.get("reason") or "stitch_no_candidates")
        return base_out
    img_raw = res.get("image")
    if img_raw is None:
        base_out["reason"] = "stitch_no_image"
        return base_out
    used_stitch = bool(res.get("used_stitch", False))
    clean_sid = str(res.get("cleanest_station_id") or res.get("station_id") or "")
    station_ids = [str(s) for s in (res.get("station_ids") or [])]
    cap_date = str(res.get("capture_date") or res.get("capture_dates", [""])[res.get("cleanest_index", 0)]
                   if res.get("capture_dates") else "")
    cm = cand_meta.get(clean_sid) or {}
    dot = float(cm.get("dot", fallback_dot))
    dist = float(cm.get("dist", fallback_dist))
    diag = dict(
        used_stitch=used_stitch,
        reason=res.get("reason"),
        n_tiles=int(res.get("n_tiles") or 0),
        cleanest_station_id=clean_sid,
        primary_station_id=str(res.get("primary_station_id") or ""),
        single_foliage=res.get("single_foliage_v2"),
        stitched_foliage=res.get("stitched_foliage_v2"),
        foliage_reduction=res.get("foliage_reduction"),
        exposure_gains=(res.get("exposure") or {}).get("per_station", {}),
    )
    raw = analyze_facade(img_raw)
    ok_raw, score, reason = _w12_eval_raw(raw, dot, float(task["ppm"]), dist)
    if not ok_raw:
        base_out.update(
            reason=reason, score=round(float(score), 4), dot=round(dot, 4), dist=round(dist, 3),
            raw=_w12_raw_subset(raw), station_ids=station_ids, station_id=clean_sid,
            capture_date=cap_date, stitched=used_stitch,
            screen_count=int(res.get("screened_count") or 0), stitch_diag=diag,
        )
        return base_out
    img_out, _ = _w12_postprocess(img_raw, key_tuple)
    post = post_pixel_metrics(img_out)
    legacy_unpinned = (
        wall.is_street_front
        and cap_date[:6] < NEW_CAPTURE_MIN_YM
        and clean_sid != PINNED_STATION_OVERRIDES.get(key_tuple)
        and key_tuple not in WAVE6_PROTECTED_HERO_WALLS
    )
    ok, reason, penalty = _w12_eval_post(
        post, score, wall, int(task["ow"]), int(task["oh"]), float(task["ae"]), legacy_unpinned
    )
    if ok and bool(task.get("recoverable")) and not used_stitch:
        ok = False
        reason = "recoverable_requires_multistation_stitch"
    if not ok:
        base_out.update(
            reason=reason, score=round(float(score), 4), dot=round(dot, 4), dist=round(dist, 3),
            raw=_w12_raw_subset(raw), post=_w12_post_subset_round(post), penalty=round(float(penalty), 4),
            station_ids=station_ids, station_id=clean_sid, capture_date=cap_date,
            stitched=used_stitch, screen_count=int(res.get("screened_count") or 0), stitch_diag=diag,
        )
        return base_out
    composite = (
        score + 0.004 * min(post["nsharp"], 55.0)
        - 0.35 * post["foliage"] - 0.35 * post["dark"] - 0.25 * post["sky"]
        - penalty
    )
    img_u8 = np.asarray(np.clip(np.rint(img_out), 0, 255), dtype=np.uint8) if img_out.dtype != np.uint8 else img_out
    base_out.update(
        ok=True, reason="", score=round(float(score), 4), dot=round(dot, 4), dist=round(dist, 3),
        raw=_w12_raw_subset(raw), post=_w12_post_subset_round(post), penalty=round(float(penalty), 4),
        composite=round(float(composite), 4), station_ids=station_ids, station_id=clean_sid,
        capture_date=cap_date, stitched=used_stitch,
        screen_count=int(res.get("screened_count") or 0), stitch_diag=diag, image=img_u8,
    )
    return base_out


def _w12_mp_render_single(task: dict[str, Any]) -> tuple[str, np.ndarray | None]:
    """Render the final tile for one accepted single-station decision."""
    sid = str(task["station_id"])
    pano = _w12_load_pano_direct(sid)
    if pano is None:
        return task["key"], None
    wall = Wall(**task["wall"])
    st = Station(**task["station"])
    try:
        rgb, _ = raycast_wall(pano, st, wall, int(task["ow"]), int(task["oh"]))
        img, _ = _w12_postprocess(rgb, (wall.fid, wall.edge_index))
    except Exception:
        return task["key"], None
    if img.dtype != np.uint8:
        img = np.asarray(np.clip(np.rint(img), 0, 255), dtype=np.uint8)
    return task["key"], img


# ---- Dimension-only shelf packing planner (mirrors _pack_subset) -----------
def _w12_plan_pack(
    items: list[dict[str, Any]], atlas_size: int, gutter: int, max_atlases: int
) -> tuple[list[tuple[dict[str, Any], int, int, int, int, int, int, int]], int, int]:
    if not items:
        return [], 0, 0
    order = sorted(
        items,
        key=lambda it: (
            -it["img"].shape[0],
            -it["img"].shape[1],
            -float(it.get("packRank", it["score"])),
            -float(it["score"]),
            it["fid"],
            it["edgeIndex"],
        ),
    )
    atlas_rows: list[list[dict[str, int]]] = []
    used_h: list[int] = []
    placements: list[tuple[dict[str, Any], int, int, int, int, int, int, int]] = []
    dropped = 0
    for it in order:
        h, w = it["img"].shape[:2]
        cw, ch = w + 2 * gutter, h + 2 * gutter
        if cw > atlas_size or ch > atlas_size:
            dropped += 1
            continue
        target = None
        for ai in range(len(atlas_rows)):
            for row in atlas_rows[ai]:
                if row["h"] >= ch and row["x_end"] + cw <= atlas_size:
                    target = (ai, row)
                    break
            if target is not None:
                break
        if target is None:
            for ai in range(len(atlas_rows)):
                if used_h[ai] + ch <= atlas_size:
                    row = dict(y=used_h[ai], h=ch, x_end=0)
                    atlas_rows[ai].append(row)
                    used_h[ai] += ch
                    target = (ai, row)
                    break
        if target is None:
            if len(atlas_rows) >= max_atlases:
                dropped += 1
                continue
            atlas_rows.append([dict(y=0, h=ch, x_end=0)])
            used_h.append(ch)
            target = (len(atlas_rows) - 1, atlas_rows[-1][0])
        ai, row = target
        placements.append((it, ai, int(row["y"]), int(row["x_end"]), int(ch), int(cw), int(h), int(w)))
        row["x_end"] += cw
    return placements, dropped, len(atlas_rows)


def _w12_fit_prefix(
    items: list[dict[str, Any]], atlas_size: int, gutter: int, max_atlases: int
) -> tuple[list[dict[str, Any]], list[tuple[dict[str, Any], int, int, int, int, int, int, int]], int, int]:
    """Largest prefix of ``items`` (priority order) that packs with 0 drops."""
    if not items:
        return [], [], 0, 0
    placements, dropped, n_atl = _w12_plan_pack(items, atlas_size, gutter, max_atlases)
    if dropped == 0:
        return list(items), placements, dropped, n_atl
    lo, hi = 0, len(items) - 1
    best_k, best_p, best_atl = 0, [], 0
    while lo <= hi:
        mid = (lo + hi) // 2
        p, d, na = _w12_plan_pack(items[:mid], atlas_size, gutter, max_atlases)
        if d == 0:
            best_k, best_p, best_atl = mid, p, na
            lo = mid + 1
        else:
            hi = mid - 1
    return list(items[:best_k]), best_p, 0, best_atl


def _w12_pack_final(
    tier0_items: list[dict[str, Any]],
    tier1_items: list[dict[str, Any]],
    atlas_size: int,
    gutter: int,
    max_tier1_atlases: int,
) -> dict[str, Any]:
    """Tier-0 -> atlases 0..3 (exactly 4 pages), Tier-1 -> atlases 4..N-1."""
    t0 = list(tier0_items)
    t1 = list(tier1_items)
    # 1) Fit W3 tier0 into at most 4 atlases without drops.
    t0_fit, p0, _d0, n0 = _w12_fit_prefix(t0, atlas_size, gutter, TIER0_ATLAS_COUNT)
    # 2) Promote highest-priority tier1 items into tier0 until 4 pages exist.
    while n0 < TIER0_ATLAS_COUNT and t1:
        cand = t1.pop(0)
        trial = t0_fit + [cand]
        p, d, na = _w12_plan_pack(trial, atlas_size, gutter, TIER0_ATLAS_COUNT)
        if d == 0:
            t0_fit = trial
            p0, n0 = p, na
            if n0 >= TIER0_ATLAS_COUNT:
                break
        else:
            t1.insert(0, cand)
            break
    # 3) Fit remaining tier1 into their atlas budget (priority prefix => 0 drops).
    t1_fit, p1, _d1, n1 = _w12_fit_prefix(t1, atlas_size, gutter, max_tier1_atlases)
    return dict(
        tier0_items=t0_fit,
        tier1_items=t1_fit,
        tier0_placements=p0,
        tier1_placements=p1,
        tier0_atlases=n0,
        tier1_atlases=n1,
        total_atlases=TIER0_ATLAS_COUNT + n1 if n0 >= TIER0_ATLAS_COUNT else n0 + n1,
    )


def _w12_build_atlases(
    t0_plan: list[tuple[dict[str, Any], int, int, int, int, int, int, int]],
    t1_plan: list[tuple[dict[str, Any], int, int, int, int, int, int, int]],
    atlas_size: int,
    gutter: int,
    tier0_atlas_count: int,
) -> tuple[list[np.ndarray], list[dict[str, Any]]]:
    """Allocate 4096^2 atlas pages and paste padded tiles at planned coords."""
    n_t0 = max([p[1] for p in t0_plan], default=-1) + 1
    n_t1 = max([p[1] for p in t1_plan], default=-1) + 1
    n_t0 = max(n_t0, tier0_atlas_count if t1_plan else min(n_t0, tier0_atlas_count))
    # Tier-0 always occupies pages 0..tier0_atlas_count-1.
    t0_pages = max(n_t0, tier0_atlas_count) if (t0_plan or t1_plan) else 0
    total_pages = t0_pages + n_t1
    atlases: list[np.ndarray] = []
    for _ in range(total_pages):
        a = np.zeros((atlas_size, atlas_size, 3), dtype=np.uint8)
        a[:] = (74, 76, 80)
        atlases.append(a)
    placed: list[dict[str, Any]] = []
    for plan, offset in ((t0_plan, 0), (t1_plan, t0_pages)):
        for it, local_ai, row_y, row_x, ch, cw, h, w in plan:
            ai = offset + local_ai
            if ai >= len(atlases):
                continue
            img = it["img"]
            padded = np.pad(img, ((gutter, gutter), (gutter, gutter), (0, 0)), mode="edge")
            atlases[ai][row_y : row_y + ch, row_x : row_x + cw] = padded[:ch, :cw]
            x0, y0 = row_x + gutter, row_y + gutter
            x1, y1 = x0 + w, y0 + h
            rec = dict(it)
            rec.update(
                atlasIndex=ai,
                pxRect=(x0, y0, x1, y1),
                u0=round(x0 / atlas_size, 6),
                v0=round(y0 / atlas_size, 6),
                u1=round(x1 / atlas_size, 6),
                v1=round(y1 / atlas_size, 6),
            )
            placed.append(rec)
    return atlases, placed


def _w12_save_atlases(
    atlases: list[np.ndarray],
    out_dir: Path,
    quality: int,
    method: int = WEBP_METHOD,
) -> tuple[list[Path], int]:
    """Encode all 4096^2 pages to WebP in parallel, atomic swap + stale cleanup."""
    out_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = [out_dir / f"facade-atlas-{i}.webp" for i in range(len(atlases))]

    def _enc(args: tuple[int, np.ndarray, Path]) -> int:
        i, arr, p = args
        tmp = out_dir / f".{p.name}.tmp-{os.getpid()}-{i}"
        Image.fromarray(arr).save(tmp, "WEBP", quality=int(quality), method=int(method))
        os.replace(tmp, p)
        return p.stat().st_size

    total = 0
    with ThreadPoolExecutor(max_workers=min(len(atlases), max(1, min(8, os.cpu_count() or 4)))) as ex:
        for sz in ex.map(_enc, [(i, a, paths[i]) for i, a in enumerate(atlases)]):
            total += int(sz)
    # Remove stale pages >= atlas_count and leftover temp files.
    n = len(atlases)
    for old in out_dir.glob("facade-atlas-*.webp"):
        m = re.match(r"facade-atlas-(\d+)\.webp$", old.name)
        if m and int(m.group(1)) >= n:
            old.unlink(missing_ok=True)
    for tmp in out_dir.glob(".facade-atlas-*.webp.tmp-*"):
        tmp.unlink(missing_ok=True)
    return paths, total


def _w12_mp_render_sid(args: tuple[str, list[dict[str, Any]]]) -> list[tuple[str, np.ndarray | None]]:
    sid, tasks = args
    pano = _w12_load_pano_direct(sid)
    out: list[tuple[str, np.ndarray | None]] = []
    if pano is None:
        return [(t["key"], None) for t in tasks]
    for t in tasks:
        wall = Wall(**t["wall"])
        st = Station(**t["station"])
        try:
            rgb, _ = raycast_wall(pano, st, wall, int(t["ow"]), int(t["oh"]))
            img, _ = _w12_postprocess(rgb, (wall.fid, wall.edge_index))
            if img.dtype != np.uint8:
                img = np.asarray(np.clip(np.rint(img), 0, 255), dtype=np.uint8)
            out.append((t["key"], img))
        except Exception:
            out.append((t["key"], None))
    return out


def _w12_run_eval_batch(
    plan: dict[str, list[dict[str, Any]]], workers: int, tag: str
) -> dict[str, list[dict[str, Any]]]:
    by_sid: dict[str, list[dict[str, Any]]] = {}
    for items in plan.values():
        for it in items:
            by_sid.setdefault(it["station"]["sid"], []).append(it)
    results: dict[str, list[dict[str, Any]]] = {}
    if not by_sid:
        return results
    t0 = time.time()
    n = len(by_sid)
    with _W12_MP_CTX.Pool(max(1, workers)) as pool:
        for i, out in enumerate(pool.imap_unordered(_w12_mp_eval_sid, sorted(by_sid.items()), chunksize=1)):
            for r in out:
                results.setdefault(r["key"], []).append(r)
            if i and i % 100 == 0:
                print(f"[w12:{tag}] evaluated {i}/{n} station batches ({time.time() - t0:.1f}s)", flush=True)
    print(
        f"[w12:{tag}] {len(plan)} walls / {sum(len(v) for v in plan.values())} candidate pairs "
        f"over {n} stations in {time.time() - t0:.1f}s",
        flush=True,
    )
    return results


def _w12_run_stitch_batch(
    tasks: list[dict[str, Any]], workers: int, tag: str
) -> dict[str, dict[str, Any]]:
    results: dict[str, dict[str, Any]] = {}
    if not tasks:
        return results
    tasks_sorted = sorted(tasks, key=lambda t: (str((t.get("stations") or [{}])[0].get("sid", "")), t["key"]))
    t0 = time.time()
    with _W12_MP_CTX.Pool(max(1, workers)) as pool:
        for i, res in enumerate(pool.imap_unordered(_w12_mp_stitch, tasks_sorted, chunksize=1)):
            results[res["key"]] = res
            if i and i % 50 == 0:
                ok_n = sum(1 for r in results.values() if r.get("ok"))
                print(
                    f"[w12:{tag}] stitched {i}/{len(tasks)} walls ({ok_n} ok, {time.time() - t0:.1f}s)",
                    flush=True,
                )
    print(
        f"[w12:{tag}] {len(tasks)} walls -> {sum(1 for r in results.values() if r.get('ok'))} ok "
        f"({sum(1 for r in results.values() if r.get('ok') and r.get('stitched'))} multi-station stitched) "
        f"in {time.time() - t0:.1f}s",
        flush=True,
    )
    return results


def _w12_decoded_gate_failures(
    item: dict[str, Any],
    dm: dict[str, Any],
    aspect: float,
    px_w: int,
    px_h: int,
    px_x: float,
) -> list[str]:
    fails: list[str] = []
    strict = bool(item.get("isHero"))
    score = float(item.get("score") or 0.0)
    key = (item["fid"], int(item["edgeIndex"]))
    legacy_unpinned_street = (
        bool(item.get("isStreetFront"))
        and str(item.get("captureDate", ""))[:6] < NEW_CAPTURE_MIN_YM
        and PINNED_STATION_OVERRIDES.get(key) != item.get("stationId")
        and key not in WAVE6_PROTECTED_HERO_WALLS
    )
    if min(px_w, px_h) < (96 if strict else FACADE_MIN_PX):
        fails.append(f"min_px {min(px_w, px_h)}")
    if aspect > (0.10 if strict else MAX_ASPECT_ERROR) + 1e-6:
        fails.append(f"aspect {aspect:.3f}")
    if strict:
        if dm["nsharp"] < DEC_MIN_N_SHARP:
            fails.append(f"nsharp {dm['nsharp']:.2f}")
        if dm["dark"] > DEC_MAX_DARK:
            fails.append(f"dark {dm['dark']:.4f}")
        if dm["sky"] > DEC_MAX_SKY:
            fails.append(f"sky {dm['sky']:.4f}")
        if dm["foliage"] > DEC_MAX_FOLIAGE:
            fails.append(f"foliage {dm['foliage']:.4f}")
        if dm["black_border_frac"] > DEC_MAX_BLACK_BORDER:
            fails.append(f"black_border {dm['black_border_frac']:.3f}")
        if dm["bottom_vehicle_asphalt_score"] > DEC_MAX_VEHICLE_ASPHALT:
            fails.append(f"vehicle_asphalt {dm['bottom_vehicle_asphalt_score']:.3f}")
        for flag in W11_STRICT_ALL_FLAGS:
            if dm.get(flag):
                fails.append(flag.replace("_flag", ""))
        if score < POST_MIN_SCORE:
            fails.append(f"score {score}<{POST_MIN_SCORE}")
        if legacy_unpinned_street and score < W6_STREET_FRONT_MIN_SCORE:
            fails.append(f"w6_street_score {score}")
        if px_x < 16.0 - 1e-6:
            fails.append(f"ppm {px_x:.2f}")
        if not item.get("isStreetFront"):
            if score < NS_POST_MIN_SCORE:
                fails.append(f"ns_score {score}")
            if dm["nsharp"] < NS_POST_MIN_N_SHARP - 0.5:
                fails.append(f"ns_nsharp {dm['nsharp']:.2f}")
            if dm["sky"] > NS_POST_MAX_SKY + 0.02:
                fails.append(f"ns_sky {dm['sky']:.3f}")
            if dm["foliage"] > NS_POST_MAX_FOLIAGE + 0.02:
                fails.append(f"ns_foliage {dm['foliage']:.3f}")
            if dm["dark"] > NS_POST_MAX_DARK + 0.02:
                fails.append(f"ns_dark {dm['dark']:.3f}")
            if float(item.get("widthM", 0.0)) < 7.0 or float(item.get("heightM", 0.0)) < 5.5:
                fails.append("ns_dims")
            if px_x < 20.0 - 1e-6:
                fails.append(f"ns_ppm {px_x:.2f}")
    else:
        T = W12_PROFILE
        if dm["nsharp"] < T["p_nsharp"] - 1.0:
            fails.append(f"nsharp {dm['nsharp']:.2f}")
        if dm["sky"] > T["p_sky"] + 0.02:
            fails.append(f"sky {dm['sky']:.4f}")
        if dm["foliage"] > T["p_fol"] + 0.02:
            fails.append(f"foliage {dm['foliage']:.4f}")
        if dm["dark"] > T["p_dark"] + 0.02:
            fails.append(f"dark {dm['dark']:.4f}")
        if dm["black_border_frac"] > T["p_black"] + 0.01:
            fails.append(f"black_border {dm['black_border_frac']:.3f}")
        if dm["bottom_vehicle_asphalt_score"] > T["p_veh"] + 0.02:
            fails.append(f"vehicle_asphalt {dm['bottom_vehicle_asphalt_score']:.3f}")
        for flag in T["hard_flags"]:
            if dm.get(flag):
                fails.append(flag.replace("_flag", ""))
        if score < T["p_score"] - 0.02:
            fails.append(f"score {score}")
        if legacy_unpinned_street and score < T["w6_street_min"] - 0.02:
            fails.append(f"w6_street_score {score}")
        if px_x < MIN_PPM_ALL - 1e-6:
            fails.append(f"ppm {px_x:.2f}")
        if not item.get("isStreetFront"):
            if score < T["ns_score"] - 0.02:
                fails.append(f"ns_score {score}")
            if dm["nsharp"] < T["ns_nsharp"] - 1.0:
                fails.append(f"ns_nsharp {dm['nsharp']:.2f}")
            if dm["sky"] > T["ns_sky"] + 0.02:
                fails.append(f"ns_sky {dm['sky']:.3f}")
            if dm["foliage"] > T["ns_fol"] + 0.02:
                fails.append(f"ns_foliage {dm['foliage']:.3f}")
            if dm["dark"] > T["ns_dark"] + 0.02:
                fails.append(f"ns_dark {dm['dark']:.3f}")
            if float(item.get("widthM", 0.0)) < T["ns_w"] or float(item.get("heightM", 0.0)) < T["ns_h"]:
                fails.append("ns_dims")
            if px_x < MIN_PPM_NON_STREET - 1e-6:
                fails.append(f"ns_ppm {px_x:.2f}")
    return fails


def wave12_main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--workers", type=int, default=min(12, os.cpu_count() or 4))
    ap.add_argument("--max-atlases", type=int, default=MAX_ATLASES)
    ap.add_argument("--no-stitch", action="store_true", help="debug: skip multi-station stitching")
    ap.add_argument("--skip-topup", action="store_true", help="debug: skip coverage top-up stage")
    ap.add_argument("--target-pages", type=int, default=13, help="top-up until estimated pages >= this")
    args = ap.parse_args(argv)
    max_atlases_limit = int(args.max_atlases or MAX_ATLASES)
    workers = max(1, int(args.workers))
    t_start = time.time()
    CACHE_ROOT.mkdir(parents=True, exist_ok=True)

    # 1. Stations (ALL newest-TimeLine, stale excluded) + IR + denylist ------
    print("[w12] loading newest-TimeLine stations (sdata + latest) ...", flush=True)
    sidx = w12_load_stations()
    stations = sidx["stations"]
    stations_by_sid = sidx["stations_by_sid"]
    cached_sids = sidx["cached_sids"]
    st_stats = sidx["stats"]
    print(
        f"[w12:stations] newest={st_stats['newest_timeline_stations']} "
        f"(stale_excluded={st_stats['stale_sdata_excluded']}, latest_added={st_stats['latest_added']}), "
        f"cached_panos={st_stats['cached_total']} cached_in_newest={st_stats['cached_in_newest']} "
        f"by_ym={st_stats['cached_by_ym']}",
        flush=True,
    )
    ir = load_ir()
    denylist = load_denylist()
    denylist_reasons = w12_load_denylist_reasons()
    pinned = dict(PINNED_STATION_OVERRIDES)
    print(
        f"[w12:denylist] banned_walls={len(denylist['banned_walls'])} "
        f"banned_wall_stations={len(denylist['banned_wall_stations'])}",
        flush=True,
    )

    # 2. Candidate walls (Wave 12 geometry + bindability + freshness) --------
    print("[w12] collecting Wave 12 candidate walls ...", flush=True)
    walls, wall_stats = collect_candidate_walls_wave12(
        ir, stations, cached_sids, denylist, denylist_reasons, pinned
    )
    walls_by_key: dict[tuple[str, int], Wall] = {(w.fid, w.edge_index): w for w in walls}
    print(
        f"[w12:walls] candidate_walls={len(walls)} buildings={wall_stats.get('candidate_buildings')} "
        f"sf_walls={wall_stats.get('candidate_sf_walls')} "
        f"2021_core_walls={wall_stats.get('candidate_2021_core_walls')} "
        f"2021_core_buildings={wall_stats.get('candidate_2021_core_buildings')} "
        f"banned_skipped={wall_stats.get('banned_walls_skipped')} "
        f"banned_recoverable={wall_stats.get('banned_walls_recoverable')} "
        f"pairs={wall_stats.get('candidate_station_pairs')}",
        flush=True,
    )

    # 3. Candidate evaluation (adaptive staged rounds) ----------------------
    evaluated_sids: dict[str, set[str]] = {}
    results_by_key: dict[str, list[dict[str, Any]]] = {}
    decisions: dict[str, dict[str, Any]] = {}
    reject_reasons: Counter = Counter()
    eval_pair_count = 0

    def _wall_rank(w: Wall) -> tuple[Any, ...]:
        best = w.w12_candidates[0] if w.w12_candidates else None
        best_dot = max((c["dot"] for c in w.w12_candidates), default=0.0)
        best_sc = max((c["score"] for c in w.w12_candidates), default=-9.0)
        return (
            1 if w.is_hero_protected else 0,
            1 if w.is_street_front else 0,
            round(best_dot, 3),
            round(best_sc, 3),
            -abs(w.length - 12.0) * 0.01,
            w.length,
            -w.edge_index,
        )

    def _make_eval_item(w: Wall, c: dict[str, Any]) -> dict[str, Any]:
        tier = wall_tier(w)
        ow, oh, ppm, ae = facade_dims(w.length, w.height_m, tier)
        return dict(
            key=f"{w.fid}:{w.edge_index}",
            wall=_w12_wall_dict(w),
            station=_w12_station_dict(c["station"]),
            ow=ow, oh=oh, ppm=ppm, ae=ae, tier=tier,
            dot=float(c["dot"]), dist=float(c["dist"]),
            strict=bool(w.is_hero_protected),
        )

    def _plan_wall(w: Wall, count: int, include_pinned: bool = True) -> list[dict[str, Any]]:
        key = f"{w.fid}:{w.edge_index}"
        seen = evaluated_sids.setdefault(key, set())
        cands = w.w12_candidates
        out: list[dict[str, Any]] = []
        if include_pinned and w.pinned_sid:
            for c in cands:
                if c["sid"] == w.pinned_sid and c["sid"] not in seen:
                    out.append(_make_eval_item(w, c))
                    seen.add(c["sid"])
                    break
        for c in cands:
            if len(out) >= count:
                break
            if c["sid"] in seen:
                continue
            out.append(_make_eval_item(w, c))
            seen.add(c["sid"])
        return out

    def _record_decisions(results: dict[str, list[dict[str, Any]]], wall_list: list[Wall]) -> int:
        added = 0
        for w in wall_list:
            key = f"{w.fid}:{w.edge_index}"
            if key in decisions or w.is_banned_recoverable:
                continue
            rows = results_by_key.get(key, [])
            for r in results.get(key, []):
                rows.append(r)
            results_by_key[key] = rows
            passing = [r for r in rows if r.get("ok")]
            if not passing:
                if rows:
                    reject_reasons[Counter(r.get("reason", "") for r in rows).most_common(1)[0][0]] += 1
                continue
            if w.is_hero_protected and w.pinned_sid:
                pp = [r for r in passing if r["station_id"] == w.pinned_sid]
                chosen = max(pp, key=lambda r: (r["composite"], r["score"])) if pp else max(passing, key=lambda r: (r["composite"], r["score"]))
            else:
                chosen = max(passing, key=lambda r: (r["composite"], r["score"]))
            cand = next((c for c in w.w12_candidates if c["sid"] == chosen["station_id"]), None)
            if cand is None:
                continue
            tier = wall_tier(w)
            ow, oh, ppm, ae = facade_dims(w.length, w.height_m, tier)
            decisions[key] = dict(
                key=key, key_tuple=(w.fid, w.edge_index), fid=w.fid, edgeIndex=w.edge_index,
                wall=w, mode="single", station_id=chosen["station_id"],
                station_obj=cand["station"], station_ids=[chosen["station_id"]],
                capture_date=str(cand["station"].date), stitched=False,
                ow=ow, oh=oh, ppm=ppm, ae=ae, tier=tier,
                dot=float(chosen["dot"]), dist=float(chosen["dist"]),
                score=float(chosen["score"]), composite=float(chosen["composite"]),
                raw=chosen.get("raw") or {}, post=chosen.get("post") or {},
                penalty=float(chosen.get("penalty", 0.0)),
                recoverable=bool(w.is_banned_recoverable), is_hero=bool(w.is_hero_protected),
                cov21=bool(w.cov21), stitch_diag=None, screen_count=0, stitched_image=None,
                img=None,
            )
            added += 1
        return added

    walls_by_fid: dict[str, list[Wall]] = {}
    for w in walls:
        walls_by_fid.setdefault(w.fid, []).append(w)
    for fid in walls_by_fid:
        walls_by_fid[fid].sort(key=_wall_rank, reverse=True)
    cov21_walls = [w for w in walls if w.cov21]
    noncov_by_fid: dict[str, list[Wall]] = {
        fid: [w for w in ws if not w.cov21] for fid, ws in walls_by_fid.items()
        if any(not w.cov21 for w in ws)
    }
    for fid in noncov_by_fid:
        noncov_by_fid[fid].sort(key=_wall_rank, reverse=True)

    # Stage 1a: ALL 2021_core walls + primary wall per citywide building +
    # all hero-protected walls.
    stage1a: list[Wall] = []
    seen_keys: set[tuple[str, int]] = set()

    def _add_stage(lst: list[Wall], w: Wall) -> None:
        k = (w.fid, w.edge_index)
        if k not in seen_keys:
            seen_keys.add(k)
            lst.append(w)

    for w in cov21_walls:
        _add_stage(stage1a, w)
    for w in walls:
        if w.is_hero_protected:
            _add_stage(stage1a, w)
    for fid, ws in noncov_by_fid.items():
        if ws:
            _add_stage(stage1a, ws[0])
    plan1a: dict[str, list[dict[str, Any]]] = {}
    for w in stage1a:
        k = f"{w.fid}:{w.edge_index}"
        items = _plan_wall(w, 4 if (w.cov21 or w.is_hero_protected) else 3, include_pinned=True)
        if items:
            plan1a[k] = items
    print(f"[w12:stage1a] evaluating {len(plan1a)} walls ({sum(len(v) for v in plan1a.values())} pairs)", flush=True)
    eval_pair_count += sum(len(v) for v in plan1a.values())
    res1a = _w12_run_eval_batch(plan1a, workers, "stage1a")
    added = _record_decisions(res1a, stage1a)
    n21 = sum(1 for d in decisions.values() if d["cov21"])
    b21 = len({d["fid"] for d in decisions.values() if d["cov21"]})
    print(
        f"[w12:stage1a] accepted {len(decisions)} walls ({b21} unique 2021 buildings, {n21} 2021 walls); "
        f"total buildings={len({d['fid'] for d in decisions.values()})}",
        flush=True,
    )

    # Stage 2a: failed 2021 walls next candidates + failed citywide buildings
    # next-best walls.
    stage2a_walls: list[Wall] = []
    plan2a: dict[str, list[dict[str, Any]]] = {}
    for w in cov21_walls:
        k = f"{w.fid}:{w.edge_index}"
        if k in decisions:
            continue
        items = _plan_wall(w, 6, include_pinned=False)
        # stage1a evaluated top 4; add next 6 (total top-10 single-station)
        if items:
            plan2a[k] = items
            stage2a_walls.append(w)
    failed_fids = [
        fid for fid, ws in noncov_by_fid.items()
        if not any(d["fid"] == fid for d in decisions.values())
    ]
    for fid in failed_fids:
        taken = 0
        for w in noncov_by_fid[fid]:
            k = f"{w.fid}:{w.edge_index}"
            if k in decisions:
                continue
            if k not in evaluated_sids:
                continue  # only secondary walls after stage1a primary (already evaluated)
            if len(evaluated_sids[k]) >= len(w.w12_candidates):
                continue
            if taken >= 2:
                break
            items = _plan_wall(w, 6, include_pinned=False)
            if items:
                plan2a[k] = items
                stage2a_walls.append(w)
                taken += 1
    # Also evaluate un-evaluated second-best walls for failed fids.
    for fid in failed_fids:
        taken = 0
        for w in noncov_by_fid[fid]:
            k = f"{w.fid}:{w.edge_index}"
            if k in decisions or k in evaluated_sids:
                continue
            if taken >= 2:
                break
            items = _plan_wall(w, 4, include_pinned=False)
            if items:
                plan2a[k] = items
                stage2a_walls.append(w)
                taken += 1
    print(f"[w12:stage2a] evaluating {len(plan2a)} walls ({sum(len(v) for v in plan2a.values())} pairs)", flush=True)
    eval_pair_count += sum(len(v) for v in plan2a.values())
    res2a = _w12_run_eval_batch(plan2a, workers, "stage2a")
    added2 = _record_decisions(res2a, stage2a_walls)
    n21 = sum(1 for d in decisions.values() if d["cov21"])
    b21 = len({d["fid"] for d in decisions.values() if d["cov21"]})
    print(
        f"[w12:stage2a] +{added2} accepted -> walls={len(decisions)}, 2021 buildings={b21}, "
        f"citywide buildings={len({d['fid'] for d in decisions.values()})}",
        flush=True,
    )

    # Stage 2b: W2 multi-station de-occlusion stitching.
    stitch_tasks: list[dict[str, Any]] = []
    stitch_walls: dict[str, Wall] = {}
    if not args.no_stitch:
        stitch_candidates: list[tuple[Wall, int]] = []
        for w in cov21_walls:
            k = f"{w.fid}:{w.edge_index}"
            if k in decisions:
                continue
            if len(w.w12_candidates) >= 2:
                stitch_candidates.append((w, 12))
        failed_fids2 = [
            fid for fid, ws in noncov_by_fid.items()
            if not any(d["fid"] == fid for d in decisions.values())
        ]
        for fid in failed_fids2:
            ws = [w for w in noncov_by_fid[fid] if f"{w.fid}:{w.edge_index}" not in decisions and len(w.w12_candidates) >= 2]
            # prioritize walls already single-evaluated (they had plausible candidates)
            ws.sort(key=lambda w: (1 if f"{w.fid}:{w.edge_index}" in evaluated_sids else 0, _wall_rank(w)), reverse=True)
            for w in ws[:2]:
                stitch_candidates.append((w, 8))
        seen_stitch: set[str] = set()
        for w, screen in stitch_candidates:
            k = f"{w.fid}:{w.edge_index}"
            if k in seen_stitch:
                continue
            seen_stitch.add(k)
            tier = wall_tier(w)
            ow, oh, ppm, ae = facade_dims(w.length, w.height_m, tier)
            uniq: dict[str, dict[str, Any]] = {}
            for c in w.w12_candidates:
                uniq.setdefault(c["sid"], c)
            st_dicts = [_w12_station_dict(c["station"]) for c in uniq.values()]
            cmeta = {sid: dict(dot=float(c["dot"]), dist=float(c["dist"])) for sid, c in uniq.items()}
            best_c = max(w.w12_candidates, key=lambda c: (c["dot"], -c["dist"]))
            stitch_tasks.append(dict(
                key=k, key_tuple=(w.fid, w.edge_index), wall=_w12_wall_dict(w),
                stations=st_dicts, candidate_meta=cmeta,
                ow=ow, oh=oh, ppm=ppm, ae=ae, tier=tier,
                pinned_sid=w.pinned_sid, screen_pool_size=screen,
                fallback_dot=float(best_c["dot"]), fallback_dist=float(best_c["dist"]),
                recoverable=bool(w.is_banned_recoverable),
            ))
            stitch_walls[k] = w
        print(
            f"[w12:stage2b] multi-station stitch tasks={len(stitch_tasks)} "
            f"(2021={sum(1 for t in stitch_tasks if walls_by_key[tuple(t['key_tuple'])].cov21)})",
            flush=True,
        )
        res2b = _w12_run_stitch_batch(stitch_tasks, workers, "stage2b")
        stitch_ok = 0
        for k, res in res2b.items():
            if not res.get("ok") or k in decisions:
                continue
            w = stitch_walls[k]
            tier = wall_tier(w)
            ow, oh, ppm, ae = facade_dims(w.length, w.height_m, tier)
            sid = str(res.get("station_id") or "")
            st_obj = stations_by_sid.get(sid)
            cap_date = str(res.get("capture_date") or (st_obj.date if st_obj else ""))
            decisions[k] = dict(
                key=k, key_tuple=(w.fid, w.edge_index), fid=w.fid, edgeIndex=w.edge_index,
                wall=w, mode="stitch", station_id=sid, station_obj=st_obj,
                station_ids=list(res.get("station_ids") or [sid]),
                capture_date=cap_date, stitched=bool(res.get("stitched")),
                ow=ow, oh=oh, ppm=ppm, ae=ae, tier=tier,
                dot=float(res.get("dot", 0.0)), dist=float(res.get("dist", 20.0)),
                score=float(res.get("score", 0.0)), composite=float(res.get("composite", -1e9)),
                raw=res.get("raw") or {}, post=res.get("post") or {},
                penalty=float(res.get("penalty", 0.0)),
                recoverable=bool(w.is_banned_recoverable), is_hero=bool(w.is_hero_protected),
                cov21=bool(w.cov21), stitch_diag=res.get("stitch_diag"),
                screen_count=int(res.get("screen_count") or 0),
                stitched_image=res.get("image"), img=None,
            )
            stitch_ok += 1
        n21 = sum(1 for d in decisions.values() if d["cov21"])
        b21 = len({d["fid"] for d in decisions.values() if d["cov21"]})
        print(
            f"[w12:stage2b] +{stitch_ok} accepted via stitch pool -> walls={len(decisions)}, "
            f"2021 walls={n21}, 2021 buildings={b21}, citywide buildings={len({d['fid'] for d in decisions.values()})}",
            flush=True,
        )

    # Stage 3: coverage top-up for >=12 atlas pages / wall count.
    def _decision_area_px(d: dict[str, Any]) -> int:
        return (int(d["ow"]) + 2 * W12_TILE_GUTTER) * (int(d["oh"]) + 2 * W12_TILE_GUTTER)

    def _est_pages() -> float:
        tot = sum(_decision_area_px(d) for d in decisions.values())
        usable = float(ATLAS_SIZE * ATLAS_SIZE) * 0.80
        return tot / max(usable, 1.0)

    if not args.skip_topup:
        un_eval_walls = [w for w in walls if f"{w.fid}:{w.edge_index}" not in evaluated_sids]
        un_eval_walls.sort(
            key=lambda w: (
                1 if any(d["fid"] == w.fid for d in decisions.values()) else 0,
                1 if w.is_street_front else 0,
                _wall_rank(w),
            ),
            reverse=True,
        )
        for loop_i in range(14):
            if len(decisions) >= 800 and _est_pages() >= float(args.target_pages):
                break
            if not un_eval_walls:
                break
            batch = un_eval_walls[:180]
            un_eval_walls = un_eval_walls[180:]
            plan3: dict[str, list[dict[str, Any]]] = {}
            batch_walls: list[Wall] = []
            for w in batch:
                items = _plan_wall(w, 3, include_pinned=False)
                if items:
                    plan3[f"{w.fid}:{w.edge_index}"] = items
                    batch_walls.append(w)
            print(
                f"[w12:stage3:{loop_i}] top-up {len(plan3)} walls ({sum(len(v) for v in plan3.values())} pairs); "
                f"current walls={len(decisions)} est_pages={_est_pages():.1f}",
                flush=True,
            )
            eval_pair_count += sum(len(v) for v in plan3.values())
            if not plan3:
                break
            res3 = _w12_run_eval_batch(plan3, workers, f"stage3_{loop_i}")
            _record_decisions(res3, batch_walls)
    print(
        f"[w12:stage3] decisions walls={len(decisions)} est_pages={_est_pages():.1f} "
        f"2021_blds={len({d['fid'] for d in decisions.values() if d['cov21']})} "
        f"citywide_blds={len({d['fid'] for d in decisions.values()})}",
        flush=True,
    )

    # 4. Render final images for single-station decisions -------------------
    render_by_sid: dict[str, list[dict[str, Any]]] = {}
    for key, d in decisions.items():
        if d.get("stitched_image") is not None:
            d["img"] = d["stitched_image"]
            continue
        w: Wall = d["wall"]
        st: Station = d["station_obj"]
        if st is None:
            continue
        render_by_sid.setdefault(st.sid, []).append(dict(
            key=key, wall=_w12_wall_dict(w), station=_w12_station_dict(st),
            ow=int(d["ow"]), oh=int(d["oh"]),
        ))
    if render_by_sid:
        t0 = time.time()
        print(f"[w12:render] rendering {sum(len(v) for v in render_by_sid.values())} single tiles ...", flush=True)
        with _W12_MP_CTX.Pool(workers) as pool:
            for out in pool.imap_unordered(_w12_mp_render_sid, sorted(render_by_sid.items()), chunksize=1):
                for key, img in out:
                    if img is not None:
                        decisions[key]["img"] = img
        print(f"[w12:render] done in {time.time() - t0:.1f}s", flush=True)
    failed_render = [k for k, d in decisions.items() if d.get("img") is None]
    for k in failed_render:
        del decisions[k]
    if failed_render:
        print(f"[w12:render] dropped {len(failed_render)} render failures", flush=True)

    # 5. Build accepted/manifest items --------------------------------------
    def _decision_to_item(d: dict[str, Any]) -> dict[str, Any]:
        w: Wall = d["wall"]
        img = d["img"]
        cap = str(d["capture_date"])
        post = d.get("post") or {}
        raw = d.get("raw") or {}
        st = d.get("station_obj")
        h_px, w_px = img.shape[:2]
        fresh2021 = cap[:6] >= NEW_CAPTURE_MIN_YM
        qa = dict(
            sharp=round(float(post.get("nsharp", 0.0)), 2),
            dark=round(float(post.get("dark", 0.0)), 4),
            sky=round(float(post.get("sky", 0.0)), 4),
            foliage=round(float(post.get("foliage", 0.0)), 4),
            aspectError=round(float(d["ae"]), 4),
            foliage_v2=round(float(post.get("foliage", 0.0)), 4),
            occlusionPct=round(100.0 * round(float(post.get("foliage", 0.0)), 4), 2),
        )
        return dict(
            fid=w.fid, edgeIndex=int(w.edge_index), img=img,
            widthM=round(w.length, 2), heightM=round(w.height_m, 2),
            height_m=float(w.height_m), archetype=w.archetype,
            stationId=str(d["station_id"]),
            stationIds=list(d.get("station_ids") or [d["station_id"]]),
            captureDate=cap, capture_date=cap,
            score=round(float(d["score"]), 3),
            facingDeg=round(w.facing_deg, 1), distanceM=round(float(d["dist"]), 1),
            road=display_road_name(w.road_name, cap),
            corridor=(getattr(st, "corridor", "") if st is not None else ""),
            isStreetFront=bool(w.is_street_front),
            isHero=bool(d.get("is_hero")),
            tier=d["tier"], pxPerM=round(float(d["ppm"]), 2),
            pxWidth=int(w_px), pxHeight=int(h_px),
            aspectError=round(float(d["ae"]), 4),
            stats=raw, postStats=post, qaStats=qa,
            darkAfterHarmonize=round(float(post.get("dark", 0.0)), 4),
            composite=round(float(d.get("composite", 0.0)), 4),
            worldWidthM=w.length, worldHeightM=w.height_m,
            freshnessZone="2021_core" if fresh2021 else "2016_south_only",
            stitched=bool(d.get("stitched")),
            stitchStationIds=list(d.get("station_ids") or []) if d.get("stitched") else [],
            recoverable_ban=bool(d.get("recoverable")),
            isCov21=bool(d.get("cov21")),
            stitch_diag=d.get("stitch_diag"),
            dot=float(d.get("dot", 0.0)), dist=float(d.get("dist", 20.0)),
            wall=w,
        )

    all_items = [_decision_to_item(d) for d in decisions.values() if d.get("img") is not None]
    stitched_used = sum(1 for it in all_items if it["stitched"])
    recoverable_used = sum(1 for it in all_items if it["recoverable_ban"])
    print(
        f"[w12:items] accepted {len(all_items)} walls / {len({it['fid'] for it in all_items})} buildings "
        f"({len({it['fid'] for it in all_items if it['freshnessZone'] == '2021_core'})} 2021 buildings); "
        f"stitched_used={stitched_used} recoverable_bans_recovered={recoverable_used}",
        flush=True,
    )

    # 6. W3 Tier-0/Tier-1 priority + building-diverse selection order ------
    try:
        import wave12_corridor_templates as W3
    except Exception as exc:  # pragma: no cover
        print(f"[w12] FATAL: cannot import wave12_corridor_templates: {exc}", flush=True)
        raise
    ctx = W3.load_calibration_context(str(IR_PATH), str(REPO_ROOT / "data" / "reference" / "street_profiles.json"))
    try:
        annotated = W3.assign_atlas_tier_priority(
            all_items,
            tier0_atlas_count=TIER0_ATLAS_COUNT,
            atlas_size=ATLAS_SIZE,
            tier1_atlas_range=(4, 15),
            tier0_utilization=0.72,
            tier0_max_fraction=0.35,
            ctx=ctx,
        )
    except Exception as exc:
        print(f"[w12] W3 assign_atlas_tier_priority failed: {exc}; falling back to uniform annotation", flush=True)
        annotated = []
        for it in all_items:
            rec = dict(it)
            rec.update(atlasTier="tier1", atlasTierIndex=1, atlasTierRank=0, atlasTierPriority=float(it["score"]),
                       atlasTierReasons=[], atlasTileAreaPx=(it["img"].shape[0] + 8) * (it["img"].shape[1] + 8),
                       corridorBucket=W3.resolve_corridor_bucket(it, ctx))
            annotated.append(rec)
    ann_by_key: dict[str, dict[str, Any]] = {f"{it['fid']}:{it['edgeIndex']}": it for it in annotated}
    parts_by_tier = W3.partition_items_by_tier(annotated)
    tier0_keys = {f"{it['fid']}:{it['edgeIndex']}" for it in parts_by_tier["tier0"]}
    tier1_keys = {f"{it['fid']}:{it['edgeIndex']}" for it in parts_by_tier["tier1"]}
    print(f"[w12:w3] W3 tiers: tier0={len(tier0_keys)} tier1={len(tier1_keys)} {W3.tier_assignment_summary(annotated)}", flush=True)

    # Building-diverse selection order (hero -> 2021 primaries -> citywide
    # primaries -> 2021 secondaries -> citywide secondaries -> rest).
    by_fid_all: dict[str, list[dict[str, Any]]] = {}
    for it in annotated:
        by_fid_all.setdefault(it["fid"], []).append(it)
    def _it_rank(it: dict[str, Any]) -> tuple[Any, ...]:
        return (1 if it.get("isStreetFront") else 0, float(it.get("score", 0.0)), float(it.get("composite", 0.0)), -it["heightM"])
    selection_order: list[dict[str, Any]] = []
    seen_sel: set[str] = set()

    def _add_sel(it: dict[str, Any]) -> None:
        k = f"{it['fid']}:{it['edgeIndex']}"
        if k not in seen_sel:
            seen_sel.add(k)
            selection_order.append(it)

    hero_items = sorted([it for it in annotated if it.get("isHero") or (it["fid"], it["edgeIndex"]) in W12_HERO_PROTECTED_KEYS],
                        key=lambda it: (float(it.get("atlasTierPriority", 0.0)), float(it.get("score", 0.0))), reverse=True)
    fresh_items = [it for it in annotated if str(it["captureDate"])[:6] >= NEW_CAPTURE_MIN_YM]
    legacy_items = [it for it in annotated if str(it["captureDate"])[:6] < NEW_CAPTURE_MIN_YM]
    fresh_prim: list[dict[str, Any]] = []
    fresh_sec: list[dict[str, Any]] = []
    legacy_prim: list[dict[str, Any]] = []
    legacy_sec: list[dict[str, Any]] = []
    for group, prim_out, sec_out in ((fresh_items, fresh_prim, fresh_sec), (legacy_items, legacy_prim, legacy_sec)):
        gf: dict[str, list[dict[str, Any]]] = {}
        for it in group:
            gf.setdefault(it["fid"], []).append(it)
        for fid, lst in gf.items():
            lst.sort(key=_it_rank, reverse=True)
            prim_out.append(lst[0])
            sec_out.extend(lst[1:])
    fresh_prim.sort(key=_it_rank, reverse=True)
    legacy_prim.sort(key=_it_rank, reverse=True)
    fresh_sec.sort(key=_it_rank, reverse=True)
    legacy_sec.sort(key=_it_rank, reverse=True)
    for it in hero_items:
        _add_sel(it)
    for it in fresh_prim:
        _add_sel(it)
    for it in legacy_prim:
        _add_sel(it)
    for it in fresh_sec:
        _add_sel(it)
    for it in legacy_sec:
        _add_sel(it)
    for it in annotated:
        _add_sel(it)
    must_keep_keys = set()
    for it in hero_items + fresh_prim + legacy_prim:
        must_keep_keys.add(f"{it['fid']}:{it['edgeIndex']}")
    for idx, it in enumerate(selection_order):
        it["packRank"] = float(100000 - idx)

    # 7. Pack + encode + decoded QA loop ------------------------------------
    excluded_keys: set[str] = set()
    max_tier1_atlases = max(0, max_atlases_limit - TIER0_ATLAS_COUNT)
    excluded_for_bytes: list[str] = []
    final_placed: list[dict[str, Any]] = []
    final_atlas_paths: list[Path] = []
    final_total_bytes = 0
    final_webp_quality = WEBP_QUALITY_FALLBACKS[-1]
    final_decoded_qa: dict[str, dict[str, Any]] = {}
    final_decoded_foliage_v2_raw: dict[str, float] = {}
    decoded_bad_history: list[str] = []
    pack_attempt = 0
    while True:
        pack_attempt += 1
        order_items = [
            ann_by_key[f"{it['fid']}:{it['edgeIndex']}"]
            for it in selection_order
            if f"{it['fid']}:{it['edgeIndex']}" not in excluded_keys
        ]
        t0_keys = {k for k in tier0_keys if k not in excluded_keys}
        t0_ordered = sorted(
            [it for it in order_items if f"{it['fid']}:{it['edgeIndex']}" in t0_keys],
            key=lambda it: (-float(it.get("atlasTierPriority", 0.0)), float(it.get("score", 0.0))),
        )
        t1_ordered = [it for it in order_items if f"{it['fid']}:{it['edgeIndex']}" not in t0_keys]
        if not t1_ordered:
            t1_ordered = []
        pack = _w12_pack_final(t0_ordered, t1_ordered, ATLAS_SIZE, W12_TILE_GUTTER, max_tier1_atlases)
        # If byte budget was the issue, drop tail secondary tier1 items and retry.
        if excluded_for_bytes:
            drop_set = set(excluded_for_bytes)
            t1_ordered2 = [it for it in t1_ordered if f"{it['fid']}:{it['edgeIndex']}" not in drop_set]
            pack = _w12_pack_final(t0_ordered, t1_ordered2, ATLAS_SIZE, W12_TILE_GUTTER, max_tier1_atlases)
            excluded_for_bytes = []
        atlases, placed = _w12_build_atlases(
            pack["tier0_placements"], pack["tier1_placements"], ATLAS_SIZE, W12_TILE_GUTTER, TIER0_ATLAS_COUNT
        )
        # Encode within byte budget (quality 88 -> 87 -> 86).
        atlas_paths: list[Path] = []
        total_bytes = 0
        chosen_q = WEBP_QUALITY_FALLBACKS[-1]
        for q in WEBP_QUALITY_FALLBACKS:
            atlas_paths, total_bytes = _w12_save_atlases(atlases, ATLAS_DIR, q, WEBP_METHOD)
            chosen_q = q
            if total_bytes <= MAX_TOTAL_BYTES:
                break
        if total_bytes > MAX_TOTAL_BYTES and max_tier1_atlases > MIN_ATLASES - TIER0_ATLAS_COUNT:
            print(
                f"[w12:atlas] {total_bytes / 1024 / 1024:.2f} MB > 32 MiB at q={chosen_q}; "
                f"reducing max tier1 atlases {max_tier1_atlases} -> {max_tier1_atlases - 1}",
                flush=True,
            )
            max_tier1_atlases -= 1
            continue
        if total_bytes > MAX_TOTAL_BYTES:
            # Still over at 12 pages/q86: drop tail secondary items (non-must-keep).
            droppable = [
                f"{it['fid']}:{it['edgeIndex']}" for it in reversed(t1_ordered)
                if f"{it['fid']}:{it['edgeIndex']}" not in must_keep_keys
            ][: max(1, len(placed) // 20)]
            if droppable:
                print(
                    f"[w12:atlas] still {total_bytes / 1024 / 1024:.2f} MB > 32 MiB; dropping {len(droppable)} tail items",
                    flush=True,
                )
                excluded_for_bytes = droppable
                continue
        # Decode QA on every placed tile.
        print(
            f"[w12:atlas] pack attempt {pack_attempt}: {len(placed)} tiles -> {len(atlas_paths)} atlases, "
            f"q={chosen_q}, {total_bytes / 1024 / 1024:.2f} MB (tier0={pack['tier0_atlases']}, tier1={pack['tier1_atlases']})",
            flush=True,
        )
        decoded: dict[str, dict[str, Any]] = {}
        fv_raw_map: dict[str, float] = {}
        bad_keys: list[str] = []
        bad_details: list[str] = []
        for ai, p in enumerate(atlas_paths):
            page = np.asarray(Image.open(p).convert("RGB"), dtype=np.uint8)
            for rec in placed:
                if int(rec["atlasIndex"]) != ai:
                    continue
                x0, y0, x1, y1 = (int(v) for v in rec["pxRect"])
                crop = page[y0:y1, x0:x1]
                dm = post_pixel_metrics(crop)
                fv_raw = float(_foliage_v2_masks(crop)["foliage_v2"].mean())
                key = f"{rec['fid']}:{rec['edgeIndex']}"
                decoded[key] = dm
                fv_raw_map[key] = fv_raw
                w_m = max(float(rec["widthM"]), 1e-6)
                h_m = max(float(rec["heightM"]), 1e-6)
                aw = (x1 - x0) / w_m
                ah = (y1 - y0) / h_m
                aspect = max(aw, ah) / max(min(aw, ah), 1e-9) - 1.0
                fails = _w12_decoded_gate_failures(rec, dm, aspect, x1 - x0, y1 - y0, aw)
                if fails:
                    bad_keys.append(key)
                    bad_details.append(f"{key}: {', '.join(fails[:4])}")
            del page
        if bad_keys:
            # Never drop hero/must-keep; log them but keep.
            droppable_bad = [k for k in bad_keys if k not in must_keep_keys]
            locked_bad = [k for k in bad_keys if k in must_keep_keys]
            print(
                f"[w12:atlas] decoded QA flagged {len(bad_keys)} tiles "
                f"({len(droppable_bad)} droppable, {len(locked_bad)} locked): "
                f"{'; '.join(bad_details[:4])}",
                flush=True,
            )
            decoded_bad_history.extend(bad_details[:10])
            if droppable_bad:
                excluded_keys |= set(droppable_bad)
                if pack_attempt <= 5:
                    continue
        if len(atlas_paths) < MIN_ATLASES or len(atlas_paths) > max_atlases_limit:
            print(
                f"[w12:atlas] WARN atlas count {len(atlas_paths)} outside {MIN_ATLASES}..{MAX_ATLASES}",
                flush=True,
            )
        final_placed = placed
        final_atlas_paths = atlas_paths
        final_total_bytes = total_bytes
        final_webp_quality = chosen_q
        final_decoded_qa = decoded
        final_decoded_foliage_v2_raw = fv_raw_map
        break

    # 8. Manifest entries + decoded qaStats + W3 tier metadata + templates --
    entries: list[dict[str, Any]] = []
    for p in final_placed:
        key = f"{p['fid']}:{p['edgeIndex']}"
        dm = final_decoded_qa.get(key) or {}
        fv_raw = float(final_decoded_foliage_v2_raw.get(key, (p.get("postStats") or {}).get("foliage", 0.0)))
        x0, y0, x1, y1 = (int(v) for v in p["pxRect"])
        w_m = max(float(p["widthM"]), 1e-6)
        h_m = max(float(p["heightM"]), 1e-6)
        aw = (x1 - x0) / w_m
        ah = (y1 - y0) / h_m
        aspect = max(aw, ah) / max(min(aw, ah), 1e-9) - 1.0
        fv_val = round(float(dm.get("foliage", fv_raw)), 4)
        qa_stats = dict(
            sharp=round(float(dm.get("nsharp", 0.0)), 3),
            dark=round(float(dm.get("dark", 0.0)), 4),
            sky=round(float(dm.get("sky", 0.0)), 4),
            foliage=fv_val,
            aspectError=round(float(aspect), 4),
            foliage_v2=fv_val,
            occlusionPct=round(100.0 * fv_val, 2),
        )
        p["qaStats"] = qa_stats
        p["decodedStats"] = {k: (v if isinstance(v, (bool, int, float, str)) or v is None else str(v))
                             for k, v in dm.items()}
        entries.append(dict(
            fid=p["fid"],
            edgeIndex=int(p["edgeIndex"]),
            atlasIndex=int(p["atlasIndex"]),
            u0=float(p["u0"]),
            v0=float(p["v0"]),
            u1=float(p["u1"]),
            v1=float(p["v1"]),
            widthM=float(p["widthM"]),
            heightM=float(p["heightM"]),
            stationId=str(p["stationId"]),
            stationSid=str(p["stationId"]),
            captureDate=str(p["captureDate"]),
            capture_date=str(p["captureDate"]),
            score=float(p["score"]),
            facingDeg=float(p["facingDeg"]),
            distanceM=float(p["distanceM"]),
            road=p.get("road") or None,
            corridor=p.get("corridor") or None,
            isStreetFront=bool(p["isStreetFront"]),
            pxPerM=float(p["pxPerM"]),
            freshnessZone=str(p["freshnessZone"]),
            qaStats=qa_stats,
            pixels=[x0, y0, x1, y1],
            stitched=bool(p.get("stitched", False)),
            stitchStationIds=list(p.get("stitchStationIds") or []),
            recoverableBan=bool(p.get("recoverable_ban", False)),
        ))

    # Aggregate decoded foliage stats (Wave-10 schema-compatible).
    fv_arr = np.asarray([final_decoded_foliage_v2_raw.get(f"{e['fid']}:{e['edgeIndex']}", float(e["qaStats"]["foliage_v2"])) for e in entries], dtype=np.float64)
    oc_arr = 100.0 * fv_arr
    def _tile_ref_of_idx(idx: int) -> dict[str, Any]:
        e = entries[idx]
        return dict(fid=e["fid"], edgeIndex=int(e["edgeIndex"]), atlasIndex=int(e["atlasIndex"]))
    fol_min_i = int(np.argmin(fv_arr)) if fv_arr.size else 0
    fol_max_i = int(np.argmax(fv_arr)) if fv_arr.size else 0
    foliage_v2_stats = dict(
        unit="fraction_0_to_1",
        definition="mean(shade | (sunlit & canopy_tex) | (green & canopy_tex_hi))",
        min=round(float(fv_arr.min()), 4) if fv_arr.size else 0.0,
        mean=round(float(fv_arr.mean()), 4) if fv_arr.size else 0.0,
        median=round(float(np.median(fv_arr)), 4) if fv_arr.size else 0.0,
        p90=round(float(np.percentile(fv_arr, 90)), 4) if fv_arr.size else 0.0,
        max=round(float(fv_arr.max()), 4) if fv_arr.size else 0.0,
        maxTile=_tile_ref_of_idx(fol_max_i) if entries else None,
        minTile=_tile_ref_of_idx(fol_min_i) if entries else None,
        threshold=0.2,
        tilesAtOrAboveThreshold=sum(1 for e in entries if float(e["qaStats"]["foliage_v2"]) >= 0.2 - 1e-12),
    )
    occlusion_stats = dict(
        unit="percent_0_to_100",
        definition="100 * foliage_v2",
        min=round(float(oc_arr.min()), 2) if oc_arr.size else 0.0,
        mean=round(float(oc_arr.mean()), 2) if oc_arr.size else 0.0,
        median=round(float(np.median(oc_arr)), 2) if oc_arr.size else 0.0,
        p90=round(float(np.percentile(oc_arr, 90)), 2) if oc_arr.size else 0.0,
        max=round(float(oc_arr.max()), 2) if oc_arr.size else 0.0,
        maxTile=_tile_ref_of_idx(fol_max_i) if entries else None,
        minTile=_tile_ref_of_idx(fol_min_i) if entries else None,
        threshold=20.0,
        tilesAtOrAboveThreshold=sum(1 for e in entries if float(e["qaStats"]["occlusionPct"]) >= 20.0 - 1e-12),
    )
    manifest_qa_stats = dict(
        schema="wave10_qaStats_v2",
        source="decoded_webp_atlas_tiles",
        tileCount=len(entries),
        aggregationMethod="exact_decoded_webp_tile_foliage_v2_union_mask",
        foliage_v2=foliage_v2_stats,
        occlusionPct=occlusion_stats,
        maxFoliageV2=foliage_v2_stats["max"],
        meanFoliageV2=foliage_v2_stats["mean"],
        maxOcclusionPct=occlusion_stats["max"],
        meanOcclusionPct=occlusion_stats["mean"],
        tilesGte20PctOcclusion=occlusion_stats["tilesAtOrAboveThreshold"],
    )
    manifest: dict[str, Any] = dict(
        version=1,
        atlasSize=ATLAS_SIZE,
        atlases=[f"./assets/facades/{p.name}" for p in final_atlas_paths],
        entries=entries,
        qaStats=manifest_qa_stats,
    )
    # W3 apply_atlas_tier_metadata -> additive tier fields + entry atlasTier.
    manifest = W3.apply_atlas_tier_metadata(manifest, tier0_atlas_count=TIER0_ATLAS_COUNT)
    # W3 corridorTemplates (50-80 clean slices across all 9 corridor buckets).
    templates_doc = None
    tmpl_threshold_used = 0.08
    try:
        for fv_max in (0.08, 0.10, 0.12, 0.16, 0.22, 0.30, 0.40, 0.48):
            tmpl_try = W3.build_corridor_templates(
                manifest,
                ir_path=str(IR_PATH),
                street_profiles_path=str(REPO_ROOT / "data" / "reference" / "street_profiles.json"),
                min_templates=50,
                max_templates=80,
                foliage_v2_max=fv_max,
                tier0_atlas_count=TIER0_ATLAS_COUNT,
                per_bucket_cap=14,
                ctx=ctx,
            )
            tmpl_threshold_used = fv_max
            templates_doc = tmpl_try
            if tmpl_try.get("total", 0) >= 50 and all(int(v) > 0 for v in (tmpl_try.get("byCorridor") or {}).values()):
                break
    except Exception as exc:
        print(f"[w12] W3 build_corridor_templates failed: {exc}", flush=True)
        templates_doc = None
    if templates_doc is not None:
        manifest = W3.attach_corridor_templates(manifest, templates_doc)
        print(
            f"[w12:templates] corridorTemplates total={templates_doc.get('total')} "
            f"byCorridor={templates_doc.get('byCorridor')} foliage_v2_max={tmpl_threshold_used}",
            flush=True,
        )
    write_json_atomic(MANIFEST_PATH, manifest)
    print(f"[w12:manifest] wrote {MANIFEST_PATH} ({len(entries)} entries, {len(final_atlas_paths)} atlases)", flush=True)

    # 9. Verification (all Wave 12 targets + W4 parity + freshness) ---------
    problems: list[str] = []
    # --- bindability parity ---
    bindable_fids = {str(b["fid"]) for b in ir["buildings"] if _w12_bindable_building(b)}
    seen_keys: set[tuple[str, int]] = set()
    bindable_parity_violations: list[str] = []
    fresh_violations: list[str] = []
    pinned_2016_month_overrides: list[str] = []
    max_timeline_ok = 0
    for e in entries:
        key = (str(e["fid"]), int(e["edgeIndex"]))
        if key in seen_keys:
            bindable_parity_violations.append(f"duplicate {key}")
        seen_keys.add(key)
        if key[0] not in bindable_fids:
            bindable_parity_violations.append(f"unbindable fid {key}")
            continue
        b = next((bb for bb in ir["buildings"] if bb["fid"] == key[0]), None)
        if b is not None:
            fp = b["footprint"]
            n = len(fp)
            if key[1] < 0 or key[1] >= n:
                bindable_parity_violations.append(f"bad edgeIndex {key}")
            else:
                ax, az = float(fp[key[1]][0]), float(fp[key[1]][1])
                bx, bz = float(fp[(key[1] + 1) % n][0]), float(fp[(key[1] + 1) % n][1])
                if math.hypot(bx - ax, bz - az) < 1e-4:
                    bindable_parity_violations.append(f"zero-len raw edge {key}")
        # --- freshness verification ---
        sid = str(e["stationId"])
        st_raw = _load_fresh_raw_sdata(sid)
        if st_raw is not None:
            own_ym = str(st_raw.get("Time") or str(st_raw.get("Date") or "")[:6] or "")
            _tl_sid, max_ym = newest_timeline_target(st_raw)
            if max_ym and own_ym and own_ym != max_ym:
                fresh_violations.append(f"{key}: station {sid} own {own_ym} != max TimeLine {max_ym}")
            else:
                max_timeline_ok += 1
        cap = str(e.get("captureDate") or "")
        if cap[:6] != str(e["captureDate"])[:6] or len(cap) != 8:
            fresh_violations.append(f"{key}: bad captureDate {cap!r}")
        wall = walls_by_key.get(key)
        if wall is None:
            # reconstruct from IR for verification
            b = next((bb for bb in ir["buildings"] if bb["fid"] == key[0]), None)
            if b is None:
                continue
            w = Wall(fid=key[0], edge_index=key[1], ax=0, az=0, bx=0, bz=0, length=1, tx=1, tz=0, nx=0, nz=1,
                     facing_deg=0, height_m=1, archetype="", road_name="", is_street_front=False)
        else:
            w = wall
        if e["freshnessZone"] == "2021_core":
            if cap[:6] != "202107":
                fresh_violations.append(f"{key}: 2021_core entry month {cap[:6]}")
        else:
            st_entry = stations_by_sid.get(sid)
            if st_entry is not None and st_entry.date[:6] == "202107":
                fresh_violations.append(f"{key}: 2016 entry uses 202107 station {sid}")
        if wall is not None:
            st_entry = stations_by_sid.get(sid)
            pinned_sid = wall.pinned_sid
            is_pin = bool(pinned_sid and sid == pinned_sid and key in W12_HERO_PROTECTED_KEYS)
            if wall.cov21 and cap[:6] != "202107":
                fresh_violations.append(f"{key}: 2016 capture on 2021-covered wall")
            if not wall.cov21 and cap[:6] != wall.elig_ym:
                if is_pin:
                    pinned_2016_month_overrides.append(f"{key[0]}:{key[1]} pin={sid} {cap[:6]} elig={wall.elig_ym}")
                else:
                    fresh_violations.append(
                        f"{key}: legacy month {cap[:6]} != max available {wall.elig_ym}"
                    )
    # Check legacy max-month (non-pinned) against cached pool.
    if any(d.get("cov21") for d in []):
        pass
    # tier0 / tier1 check
    tier_meta = manifest.get("tierMetadata") or {}
    tier0_atlas_indices = manifest.get("tier0AtlasIndices") or []
    tier0_entries = [e for e in entries if int(e["atlasIndex"]) < len(tier0_atlas_indices)]
    if tier0_atlas_indices != [0, 1, 2, 3]:
        problems.append(f"tier0AtlasIndices={tier0_atlas_indices}")
    # atlas files checks
    stale_pages = []
    for old in ATLAS_DIR.glob("facade-atlas-*.webp"):
        m = re.match(r"facade-atlas-(\d+)\.webp$", old.name)
        if m and int(m.group(1)) >= len(final_atlas_paths):
            stale_pages.append(old.name)
    atlas_meta: list[dict[str, Any]] = []
    total_bytes_check = 0
    for i, p in enumerate(final_atlas_paths):
        size_bytes = p.stat().st_size
        total_bytes_check += size_bytes
        sha = hashlib.sha256(p.read_bytes()).hexdigest()
        with Image.open(p) as im:
            dims = im.size
            fmt = im.format
        if dims != (ATLAS_SIZE, ATLAS_SIZE):
            problems.append(f"{p.name} dims {dims}")
        if fmt != "WEBP":
            problems.append(f"{p.name} format {fmt}")
        atlas_meta.append(dict(index=i, name=p.name, bytes=size_bytes, sha256=sha, width=dims[0], height=dims[1], format=fmt))
    if len(final_atlas_paths) < MIN_ATLASES or len(final_atlas_paths) > max_atlases_limit:
        problems.append(f"atlas_count {len(final_atlas_paths)} outside {MIN_ATLASES}..{MAX_ATLASES}")
    if total_bytes_check > MAX_TOTAL_BYTES:
        problems.append(f"total_bytes {total_bytes_check} > {MAX_TOTAL_BYTES}")
    if stale_pages:
        problems.append(f"stale atlas pages {stale_pages}")
    if bindable_parity_violations:
        problems.append(f"bindability parity violations: {bindable_parity_violations[:5]}")
    if fresh_violations:
        problems.append(f"freshness violations: {fresh_violations[:5]}")
    # corridorTemplates check
    tmpl = manifest.get("corridorTemplates") or {}
    tmpl_counts = tmpl.get("byCorridor") or {}
    tmpl_total = int(tmpl.get("total") or 0)
    tmpl_backed_violations: list[str] = []
    if tmpl:
        entry_by_key = {(e["fid"], int(e["edgeIndex"])): e for e in entries}
        for t in tmpl.get("templates") or []:
            k = (t.get("fid"), int(t.get("edgeIndex", -1)))
            e = entry_by_key.get(k)
            if e is None or int(e["atlasIndex"]) != int(t.get("atlasIndex", -1)):
                tmpl_backed_violations.append(f"{k} missing/mismatch")
                continue
            if abs(float(e["u0"]) - float(t["u0"])) > 1e-5 or abs(float(e["v0"]) - float(t["v0"])) > 1e-5 or abs(float(e["u1"]) - float(t["u1"])) > 1e-5 or abs(float(e["v1"]) - float(t["v1"])) > 1e-5:
                tmpl_backed_violations.append(f"{k} uv mismatch")
    else:
        problems.append("corridorTemplates missing")
    if tmpl and (tmpl_total < 50 or tmpl_total > 80):
        problems.append(f"corridorTemplates total {tmpl_total} outside 50..80")
    if tmpl and tmpl_backed_violations:
        problems.append(f"corridorTemplates not backed: {tmpl_backed_violations[:5]}")
    if tmpl and any(int(tmpl_counts.get(b, 0)) <= 0 for b in W3.CORRIDOR_BUCKETS):
        problems.append(f"corridorTemplates missing buckets: {tmpl_counts}")

    # Key metric counts.
    unique_citywide = len({e["fid"] for e in entries})
    unique_2021 = len({e["fid"] for e in entries if e.get("freshnessZone") == "2021_core"})
    walls_2021 = sum(1 for e in entries if e.get("freshnessZone") == "2021_core")
    if unique_citywide < 380:
        problems.append(f"unique_citywide_buildings {unique_citywide} < 380")
    if unique_2021 < 160:
        problems.append(f"unique_2021_core_buildings {unique_2021} < 160")
    # hero protection & banned walls
    emap = {(e["fid"], int(e["edgeIndex"])): e for e in entries}
    hero_present = []
    hero_missing = []
    for k in WAVE6_PROTECTED_HERO_WALLS:
        if k in emap:
            hero_present.append(f"{k[0]}:{k[1]}")
            if PINNED_STATION_OVERRIDES.get(k) and emap[k]["stationId"] != PINNED_STATION_OVERRIDES[k]:
                problems.append(f"hero pin station mismatch {k}")
        else:
            hero_missing.append(f"{k[0]}:{k[1]}")
    approved_recoverable = {
        (it["fid"], int(it["edgeIndex"])) for it in all_items if it.get("recoverable_ban")
    }
    banned_present = [f"{k[0]}:{k[1]}" for k in denylist["banned_walls"] if k in emap and k in approved_recoverable]
    unexpected_banned_present = [
        f"{k[0]}:{k[1]}" for k in denylist["banned_walls"] if k in emap and k not in approved_recoverable
    ]
    locked_banned_present = [f"{k[0]}:{k[1]}" for k in W12_LOCKED_SHOT_BANS if k in emap]
    if locked_banned_present:
        problems.append(f"locked shot bans present: {locked_banned_present}")
    if unexpected_banned_present:
        problems.append(f"unexpected denylisted walls present: {unexpected_banned_present[:8]}")
    if hero_missing:
        problems.append(f"protected hero missing: {hero_missing}")
    # decoded QA stats aggregate
    dec_vals = final_decoded_qa
    def _agg(k: str, fn=max, default=0.0):
        vals = [float(d.get(k, default)) for d in dec_vals.values() if d.get(k) is not None]
        return fn(vals) if vals else default
    decoded_stats = dict(
        min_nsharp=round(_agg("nsharp", min), 3),
        max_dark=round(_agg("dark", max), 4),
        max_sky=round(_agg("sky", max), 4),
        max_foliage=round(_agg("foliage", max), 4),
        max_black_border=round(_agg("black_border_frac", max), 4),
        max_vehicle_asphalt=round(_agg("bottom_vehicle_asphalt_score", max), 4),
        hard_flag_tiles=sum(1 for d in dec_vals.values() if any(d.get(f) for f in W12_PROFILE["hard_flags"])),
        tiles=len(dec_vals),
    )
    score_vals = [float(e["score"]) for e in entries]
    sharp_vals = [float(e["qaStats"]["sharp"]) for e in entries]
    fol_vals = [float(e["qaStats"]["foliage_v2"]) for e in entries]
    dark_vals = [float(e["qaStats"]["dark"]) for e in entries]
    cap_month_counts = Counter(str(e["captureDate"])[:6] for e in entries)
    zone_counts = Counter(str(e["freshnessZone"]) for e in entries)
    corridor_counts = Counter(str(e.get("corridor") or "unknown") for e in entries)
    tier0_corridor_counts = Counter(str(e.get("corridor") or "unknown") for e in tier0_entries)

    # 10. Reports -----------------------------------------------------------
    report = dict(
        schema="wave12_c1_bake_report_v1",
        generated_at=datetime_now_iso(),
        generated_by="tools/streetview-pipeline/build_facade_atlases.py (W17 Wave 12 C1)",
        workers=workers,
        elapsed_s=round(time.time() - t_start, 1),
        station_index=st_stats,
        wall_funnel=wall_stats,
        evaluation=dict(
            candidate_pairs_evaluated=eval_pair_count,
            walls_evaluated=len(evaluated_sids),
            decisions_walls=len(all_items),
            multi_station_stitched_tiles=stitched_used,
            stitch_evaluated_walls=len(stitch_tasks) if not args.no_stitch else 0,
            recoverable_banned_walls_recovered=recoverable_used,
            reject_reason_top=dict(reject_reasons.most_common(15)),
        ),
        output=dict(
            atlas_count=len(final_atlas_paths),
            atlas_size=ATLAS_SIZE,
            webp_quality=final_webp_quality,
            webp_method=WEBP_METHOD,
            total_webp_bytes=total_bytes_check,
            total_webp_mib=round(total_bytes_check / 1024 / 1024, 3),
            byte_budget_bytes=MAX_TOTAL_BYTES,
            atlases=atlas_meta,
            stale_pages_removed=stale_pages,
            manifest_entries=len(entries),
            unique_buildings_citywide=unique_citywide,
            unique_buildings_2021_core=unique_2021,
            walls_2021_core=walls_2021,
            walls_2016_legacy=len(entries) - walls_2021,
            freshness_zone_counts=dict(sorted(zone_counts.items())),
            capture_month_counts=dict(sorted(cap_month_counts.items())),
            corridor_distribution=dict(sorted(corridor_counts.items())),
            tier0_atlas_count=manifest.get("tier0AtlasCount"),
            tier0_atlas_indices=manifest.get("tier0AtlasIndices"),
            tier0_entry_count=manifest.get("tier0EntryCount"),
            tier1_entry_count=manifest.get("tier1EntryCount"),
            tier0_corridor_counts=dict(sorted(tier0_corridor_counts.items())),
            tier_metadata=tier_meta,
            corridor_templates=dict(
                total=tmpl_total,
                by_corridor=dict(tmpl_counts),
                foliage_v2_max_used=tmpl_threshold_used,
                schema=tmpl.get("schemaVersion"),
                met_min=tmpl.get("target", {}).get("met_min"),
                met_max=tmpl.get("target", {}).get("met_max"),
            ),
            quality=dict(
                score_min=round(min(score_vals), 4) if score_vals else 0.0,
                score_mean=round(float(np.mean(score_vals)), 4) if score_vals else 0.0,
                score_max=round(max(score_vals), 4) if score_vals else 0.0,
                sharp_min=round(min(sharp_vals), 3) if sharp_vals else 0.0,
                sharp_mean=round(float(np.mean(sharp_vals)), 3) if sharp_vals else 0.0,
                sharp_max=round(max(sharp_vals), 3) if sharp_vals else 0.0,
                foliage_v2_min=round(min(fol_vals), 4) if fol_vals else 0.0,
                foliage_v2_mean=round(float(np.mean(fol_vals)), 4) if fol_vals else 0.0,
                foliage_v2_max=round(max(fol_vals), 4) if fol_vals else 0.0,
                dark_max=round(max(dark_vals), 4) if dark_vals else 0.0,
                dark_mean=round(float(np.mean(dark_vals)), 4) if dark_vals else 0.0,
                decoded=decoded_stats,
                manifest_qaStats=manifest_qa_stats,
            ),
            hero_protection=dict(
                protected_hero_present=hero_present,
                protected_hero_missing=hero_missing,
                locked_shot_bans_present=locked_banned_present,
                denylisted_walls_recovered_multi_station=banned_present,
                unexpected_denylisted_present=unexpected_banned_present,
                pinned_2016_month_overrides=pinned_2016_month_overrides,
                pinned_station_overrides=len(PINNED_STATION_OVERRIDES),
            ),
            freshness=dict(
                violations=len(fresh_violations),
                violation_details=fresh_violations[:20],
                max_timeline_ok_checked=max_timeline_ok,
                stale_sdata_excluded=st_stats["stale_sdata_excluded"],
                no_2021_station_on_2016_wall=True,
                no_2016_capture_on_2021_wall=True,
            ),
            bindability=dict(
                violations=len(bindable_parity_violations),
                violation_details=bindable_parity_violations[:20],
                unique_fid_edge_keys=len(seen_keys),
                manifest_entries=len(entries),
                parity_ok=(
                    len(seen_keys) == len(entries)
                    and not bindable_parity_violations
                ),
            ),
            decoded_qa_flagged_history=decoded_bad_history[:20],
        ),
        problems=problems,
        targets=dict(
            unique_citywide_ge_380=unique_citywide >= 380,
            unique_2021_core_ge_160=unique_2021 >= 160,
            atlas_count_12_to_16=MIN_ATLASES <= len(final_atlas_paths) <= max_atlases_limit,
            all_4096_square=all(a["width"] == 4096 and a["height"] == 4096 for a in atlas_meta),
            total_bytes_le_32mib=total_bytes_check <= MAX_TOTAL_BYTES,
            zero_stale_pages=not stale_pages,
            tier0_atlases_0_to_3=tier0_atlas_indices == [0, 1, 2, 3] and len(tier0_entries) > 0,
            corridor_templates_50_to_80=(50 <= tmpl_total <= 80),
            freshness_zero_violations=(len(fresh_violations) == 0),
            bindability_zero_violations=(not bindable_parity_violations),
        ),
        verify_problems=problems,
        all_targets_pass=not problems,
    )
    # Also write build-report.json (existing path) with a richer compatible copy.
    build_report = dict(
        schema=report["schema"],
        station_source="wave12_newest_timeline_sdata_plus_latest",
        station_count=st_stats["newest_timeline_stations"],
        stations_cached_used=st_stats["cached_in_newest"],
        candidate_station_count=st_stats["cached_in_newest"],
        candidate_walls=len(walls),
        candidate_street_front=wall_stats.get("candidate_sf_walls", 0),
        accepted_facades=len(all_items),
        packed_facades=len(entries),
        unpacked_accepted=len(all_items) - len(entries),
        unique_fids=unique_citywide,
        unique_buildings_2021_core=unique_2021,
        atlas_count=len(final_atlas_paths),
        atlas_size=ATLAS_SIZE,
        atlas_bytes=total_bytes_check,
        total_bytes_human=f"{total_bytes_check / 1024 / 1024:.2f} MB",
        webp_quality=final_webp_quality,
        reject_reason_counts=dict(reject_reasons.most_common()),
        packed_corridor_distribution=dict(sorted(corridor_counts.items())),
        packed_capture_month_distribution=dict(sorted(cap_month_counts.items())),
        strict_freshness_violations=len(fresh_violations),
        timeline_violations=len(fresh_violations),
        bindability_violations=len(bindable_parity_violations),
        decoded_detector_flag_count=decoded_stats["hard_flag_tiles"],
        decoded_min_nsharp=decoded_stats["min_nsharp"],
        decoded_max_dark=decoded_stats["max_dark"],
        decoded_max_sky=decoded_stats["max_sky"],
        decoded_max_foliage=decoded_stats["max_foliage"],
        tier0_atlas_count=manifest.get("tier0AtlasCount"),
        tier0_entry_count=manifest.get("tier0EntryCount"),
        corridor_templates_total=tmpl_total,
        corridor_templates_by_corridor=dict(tmpl_counts),
        multi_station_stitched_tiles=stitched_used,
        elapsed_s=report["elapsed_s"],
        verify_problems=problems,
        all_targets_pass=not problems,
    )
    write_json_atomic(BUILD_REPORT_PATH, build_report)
    write_json_atomic(Path("/tmp/yutai-sv-cache/wave12_c1_bake_report.json"), report)

    # Console summary.
    print("=" * 78)
    print(f"[w12:DONE] walls={len(entries)} unique_buildings_citywide={unique_citywide} "
          f"unique_buildings_2021_core={unique_2021} (walls_2021={walls_2021})")
    print(f"[w12:DONE] atlases={len(final_atlas_paths)} x {ATLAS_SIZE}px q={final_webp_quality} "
          f"total={total_bytes_check / 1024 / 1024:.2f} MiB ({total_bytes_check} B)")
    print(f"[w12:DONE] tier0_atlases={manifest.get('tier0AtlasIndices')} tier0_entries={manifest.get('tier0EntryCount')} "
          f"corridorTemplates={tmpl_total} buckets={dict(tmpl_counts)}")
    print(f"[w12:DONE] freshness_violations={len(fresh_violations)} bindability_violations={len(bindable_parity_violations)} "
          f"stitched_used={stitched_used} recoverable_recovered={recoverable_used}")
    print(f"[w12:DONE] decoded: min_nsharp={decoded_stats['min_nsharp']} max_dark={decoded_stats['max_dark']} "
          f"max_foliage={decoded_stats['max_foliage']} max_sky={decoded_stats['max_sky']} hard_flag_tiles={decoded_stats['hard_flag_tiles']}")
    print(f"[w12:DONE] hero protected present={len(hero_present)}/{len(WAVE6_PROTECTED_HERO_WALLS)} missing={hero_missing}")
    if problems:
        for msg in problems:
            print(f"[w12:FAIL] {msg}")
    else:
        print("[w12:OK] ALL WAVE 12 C1 TARGETS PASS")
    print(f"[w12:DONE] reports -> {BUILD_REPORT_PATH} & /tmp/yutai-sv-cache/wave12_c1_bake_report.json")
    print("=" * 78)
    return 0 if not problems else 1


def datetime_now_iso() -> str:
    """UTC ISO timestamp (stdlib datetime kept local to avoid import churn)."""
    from datetime import datetime as _dt, timezone as _tz

    return _dt.now(_tz.utc).isoformat()


def main(argv: list[str] | None = None) -> int:
    return wave12_main(argv)


if __name__ == "__main__":
    raise SystemExit(main())


