#!/usr/bin/env python3
"""Verify Wave 12 Campaign A "real streetscape" deliverables for Yutai.

This script is a standalone, read-only acceptance verifier.  It audits:

1. Coordinate projection and spatial accuracy
   * reads the canonical origin / AEQD projection from ``config/region.toml``
     and the compiled City IR (``public/assets/yutai-ir.json.gz`` or
     ``public/data/yutai-ir.json.gz``), and cross-checks any projection /
     origin declarations found under ``tools/osm-pipeline/``;
   * verifies every POI and street-view station has finite local ``(x, z)``
     and WGS-84 ``(lon, lat)``, lies inside the Yutai urban bounds, and that
     ``WGS-84 -> AEQD local`` matches the supplied ``(x, z)`` within 2.0 m;
   * diagnoses GCJ-02 / BD-09 / north-axis conversion errors when a mismatch
     occurs.

2. ``src/data/yutaiRealStreetscape.ts`` and
   ``/tmp/yutai-real-streetscape-summary.json``
   * statically checks that the TS module exports ``YUTAI_REAL_POIS`` and
     ``YUTAI_CORRIDOR_PROFILES``;
   * gates on >= 1,000 deduplicated real POIs, exact duplicate
     ``(name, round(x), round(z))`` pairs, category diversity, and coverage
     of all ten major corridors (including spelling aliases such as
     湖凌三路 / 湖陵三路 and 湖陵四路 / 湖凌四路).

3. ``public/assets/streetview-stations.json``
   * gates on <= 358,400 bytes, 800..1,200 stations, required fields,
     spatial distribution, and freshness;
   * reports the captureDate histogram and cross-checks local street-view
     station indexes (``/tmp/yutai-sv-freshness/latest_yutai_stations.json``,
     cached sdata / station lists, and any station index under
     ``tools/streetview-pipeline/``) so that no pre-2021-07 capture is used
     where a 2021-07 capture is known at the same spot or core corridor.

Usage
-----
    .venv/bin/python tools/osm-pipeline/verify_real_streetscape.py
    .venv/bin/python tools/osm-pipeline/verify_real_streetscape.py --json
    .venv/bin/python tools/osm-pipeline/verify_real_streetscape.py --allow-missing

Exit codes
----------
0  all hard gates passed (or missing deliverables were explicitly allowed)
1  one or more hard gates failed
2  fatal environment / configuration error (missing region config or IR)
"""

from __future__ import annotations

import argparse
import ast
import datetime as _dt
import gzip
import json
import math
import re
import sys
import tomllib
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Iterable, Sequence

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]

SCHEMA = "yutai-real-streetscape-verification-v1"

DEFAULT_REGION_PATH = REPO_ROOT / "config" / "region.toml"
DEFAULT_IR_CANDIDATES = (
    REPO_ROOT / "public" / "assets" / "yutai-ir.json.gz",
    REPO_ROOT / "public" / "data" / "yutai-ir.json.gz",
    REPO_ROOT / "public" / "assets" / "yutai-ir.json",
    REPO_ROOT / "public" / "data" / "yutai-ir.json",
)
DEFAULT_SUMMARY_PATH = Path("/tmp/yutai-real-streetscape-summary.json")
DEFAULT_TS_PATH = REPO_ROOT / "src" / "data" / "yutaiRealStreetscape.ts"
DEFAULT_STATIONS_PATH = REPO_ROOT / "public" / "assets" / "streetview-stations.json"
STREETVIEW_PIPELINE_DIR = REPO_ROOT / "tools" / "streetview-pipeline"
PIPELINE_DIR = HERE

PROJECTION_TOLERANCE_M = 2.0
ORIGIN_CONSISTENCY_TOLERANCE_M = 0.05
STATION_MAX_BYTES = 358_400  # 350 KiB
STATION_MIN_COUNT = 800
STATION_MAX_COUNT = 1_200
POI_MIN_COUNT = 1_000

FRESHNESS_SDATA_DIRS = (
    Path("/tmp/yutai-sv-freshness/sdata"),
    Path("/tmp/yutai-sv-cache/sdata"),
    Path("/tmp/yutai-sv-probe/sdata"),
)
ROAD_FRESHNESS_PATH = Path("/tmp/yutai-sv-freshness/road_freshness.json")

# --------------------------------------------------------------------------- #
# Corridors / categories
# --------------------------------------------------------------------------- #

REQUIRED_CORRIDORS: tuple[str, ...] = (
    "观鱼大街",
    "湖陵二路",
    "建设路",
    "湖凌三路",
    "孝贤大道",
    "湖陵一路",
    "湖陵四路",
    "北环路",
    "鱼新一路",
    "鱼新二路",
)

CORRIDOR_ALIASES: dict[str, tuple[str, ...]] = {
    "观鱼大街": ("观鱼大街", "观鱼大道", "guanyu"),
    "湖陵二路": ("湖陵二路", "湖凌二路", "huling2"),
    "建设路": ("建设路", "jianshe"),
    "湖凌三路": ("湖凌三路", "湖陵三路", "huling3"),
    "孝贤大道": (
        "孝贤大道",
        "湖陵二路北段",
        "湖陵二路（北段）",
        "湖陵二路(北段)",
        "huling2_north",
        "xiaoxian",
        "spine",
    ),
    "湖陵一路": ("湖陵一路", "湖凌一路", "huling1"),
    "湖陵四路": ("湖陵四路", "湖凌四路", "huling4"),
    "北环路": ("北环路", "滨湖大道", "beihuan"),
    "鱼新一路": ("鱼新一路", "yuxin1"),
    "鱼新二路": ("鱼新二路", "yuxin2"),
}

# Check 孝贤大道 (north 湖陵二路) before generic 湖陵二路 so that
# "湖陵二路北段" / "huling2_north_xiaoxian" do not get misclassified.
CORRIDOR_MATCH_ORDER: tuple[str, ...] = (
    "孝贤大道",
    "观鱼大街",
    "湖陵二路",
    "建设路",
    "湖凌三路",
    "湖陵一路",
    "湖陵四路",
    "北环路",
    "鱼新一路",
    "鱼新二路",
)

CATEGORY_LABELS: dict[str, str] = {
    "shops": "shops",
    "banks": "banks",
    "hospitals_pharmacies": "hospitals/pharmacies",
    "schools": "schools",
    "hotels": "hotels",
    "supermarkets": "supermarkets",
    "restaurants": "restaurants",
    "hardware_building_materials": "hardware/building materials",
    "residential_compound_gates": "residential compound gates",
    "government_public_institutions": "government/public institutions",
}

REQUIRED_CATEGORIES: tuple[str, ...] = tuple(CATEGORY_LABELS.keys())

# Ordered: specific / institutional categories win over the broad retail
# fallback.  Patterns are matched case-insensitively against category fields
# plus the POI name.
CATEGORY_PATTERNS: tuple[tuple[str, str], ...] = (
    (
        "banks",
        r"银行|信用社|农商行|农村商业银行|农业银行|工商银行|建设银行|中国银行|邮储|邮政储蓄|"
        r"农行|工行|建行|中行|\batm\b|\bbanks?\b|credit\s*union|\bicbc\b|\bccb\b|\babc\b|\bboc\b|\bpsbc\b",
    ),
    (
        "hospitals_pharmacies",
        r"医院|卫生院|卫生室|卫生服务中心|卫生服务站|诊所|门诊部|药房|药店|大药房|医药|医疗器械|"
        r"hospital|clinic|pharmac(?:y|ies)|drug\s*store|drugstore|medical|health\s*care|healthcare",
    ),
    (
        "government_public_institutions",
        r"人民政府|政府|管委会|管理委员会|委员会|街道办|办事处|派出所|公安局|法院|检察院|司法局|政务|"
        r"市民中心|行政服务中心|便民服务中心|博物馆|图书馆|文化馆|体育馆|档案馆|汽车站|火车站|客运站|"
        r"公交站|邮局|邮政局|税务局|财政局|住建局|自然资源局|生态环境局|市场监督管理|应急管理|"
        r"人力资源和社会保障|医疗保障|发展和改革|教育局|教体局|文旅局|交通运输局|水利局|农业农村局|"
        r"商务局|审计局|统计局|气象局|消防救援|武警|人民武装|公共机构|事业单位|机关|局|"
        r"government|public\s+institution|\bbureau\b|\bpolice\b|\bcourt\b|\bmuseum\b|\blibrary\b|town\s*hall",
    ),
    (
        "schools",
        r"小学|中学|高中|学校|幼儿园|学前|学院|大学|教育|培训学校|school|kindergarten|college|"
        r"university|education|academy",
    ),
    (
        "hotels",
        r"酒店|宾馆|旅馆|招待所|民宿|客栈|住宿|hotel|\binn\b|hostel|lodge|guest\s*house|guesthouse",
    ),
    (
        "hardware_building_materials",
        r"五金|建材|装饰材料|建筑材|家居建材|水暖|卫浴|陶瓷|瓷砖|钢材|木材|板材|油漆|涂料|门窗|"
        r"灯饰|五金机电|hardware|building\s+material|construction\s+material|decorat",
    ),
    (
        "supermarkets",
        r"超市|商超|大润发|华联|家家悦|购物中心|购物广场|人民商场|商场|商厦|supermarket|"
        r"hypermarket|megamart|shopping\s+(?:center|mall|plaza)",
    ),
    (
        "restaurants",
        r"餐厅|餐馆|饭店|小吃|火锅|烧烤|咖啡|奶茶|茶饮|烘焙|面包|蛋糕|快餐|汉堡|面馆|米线|"
        r"麻辣烫|羊肉汤|餐饮|食府|酒楼|肯德基|麦当劳|德克士|瑞幸|蜜雪冰城|restaurant|dining|"
        r"cafe|coffee|\bfood\b|bakery|fast\s+food",
    ),
    (
        "residential_compound_gates",
        r"小区|花园|家园|公寓|新村|宿舍|住宅|社区|庭院|佳苑|名苑|华府|国际城|家属院|"
        r"小区(东|西|南|北)?门|小区.*出入口|(东|西|南|北|大|正|侧)门|residential|compound|community|"
        r"apartment|housing|estate|\bgate\b",
    ),
    (
        "shops",
        r"商店|商铺|店铺|门店|商户|便利店|百货|购物|服装|鞋|手机|数码|电器|眼镜|理发|美容|美发|洗车|汽修|维修|"
        r"商行|商贸|经营部|门市|专卖|零售|批发|文具|书店|礼品|鲜花|母婴|烟酒|茶叶|"
        r"shop|store|retail|convenience|boutique|clothing|salon|barber|\bmall\b",
    ),
)

# Core corridors that have verified 2021-07 Baidu coverage.  Mirrors
# tools/streetview-pipeline/build_facade_atlases.py::CORRIDOR_SPECS and
# /tmp/yutai-sv-freshness/road_freshness.json.
CORE_2021_BOXES: tuple[dict[str, Any], ...] = (
    {
        "corridor": "孝贤大道",
        "label": "孝贤大道 + 湖陵二路北段",
        "box": (-125.0, 45.0, -1170.0, 110.0),
    },
    {
        "corridor": "建设路",
        "label": "建设路",
        "box": (-995.0, 435.0, -345.0, -220.0),
    },
    {
        "corridor": "建设路",
        "label": "建设路东延",
        "box": (915.0, 1005.0, -355.0, -325.0),
    },
    {
        "corridor": "观鱼大街",
        "label": "观鱼大街",
        "box": (-995.0, 1005.0, -785.0, -615.0),
    },
    {
        "corridor": "湖凌三路",
        "label": "湖凌三路",
        "box": (-600.0, -495.0, -1165.0, 45.0),
    },
)

# --------------------------------------------------------------------------- #
# Small utilities
# --------------------------------------------------------------------------- #


@lru_cache(maxsize=8192)
def _norm_key_cached(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.lower())


def norm_key(value: Any) -> str:
    """Normalize an ASCII object key for tolerant lookups."""
    return _norm_key_cached(str(value))


@lru_cache(maxsize=8192)
def _norm_corridor_text_cached(value: str) -> str:
    return re.sub(r"[\s_\-–—()（）\[\]【】]+", "", value.lower())


def norm_corridor_text(value: Any) -> str:
    return _norm_corridor_text_cached(str(value or ""))


def is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def is_finite_number(value: Any) -> bool:
    return is_number(value) and math.isfinite(float(value))


def safe_round_int(value: float | None) -> Any:
    if value is None or not math.isfinite(value):
        return None
    return int(round(value))


def get_field(raw: Any, names: Sequence[str]) -> tuple[Any, bool]:
    """Return (value, present) using case/underscore-insensitive key match."""
    if not isinstance(raw, dict):
        return None, False
    mapping: dict[str, Any] = {}
    for key, value in raw.items():
        mapping.setdefault(norm_key(key), value)
    for name in names:
        key = norm_key(name)
        if key in mapping:
            return mapping[key], True
    return None, False


def first_str(raw: Any, names: Sequence[str]) -> str | None:
    value, present = get_field(raw, names)
    if not present or value is None:
        return None
    if isinstance(value, str):
        text = value.strip()
        return text or None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    return None


def number_value(value: Any) -> float | None:
    if is_number(value):
        return float(value)
    return None


def count_value(value: Any) -> int | None:
    """Best-effort integer from summary aggregates (numeric or numeric string)."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value) if math.isfinite(float(value)) else None
    if isinstance(value, str):
        text = value.strip()
        if re.fullmatch(r"\d+", text):
            return int(text)
    return None


def jdump_compact(value: Any) -> str:
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)
    except Exception:
        return str(value)


def sample_list(items: Sequence[Any], limit: int = 12) -> list[Any]:
    return list(items[:limit])


def add_gate(
    gates: list[dict[str, Any]],
    gate_id: str,
    title: str,
    *,
    passed: bool | None,
    message: str,
    details: dict[str, Any] | None = None,
    skipped: bool = False,
) -> None:
    if skipped:
        status = "skipped"
    else:
        status = "pass" if passed else "fail"
    entry: dict[str, Any] = {
        "id": gate_id,
        "title": title,
        "status": status,
        "message": message,
    }
    if details:
        entry["details"] = details
    gates.append(entry)


# --------------------------------------------------------------------------- #
# Coordinate conversions
# --------------------------------------------------------------------------- #

PI = math.pi
X_PI = PI * 3000.0 / 180.0
GCJ_A = 6378245.0
GCJ_EE = 0.00669342162296594323


def _out_of_china(lng: float, lat: float) -> bool:
    return not (73.66 < lng < 135.05 and 3.86 < lat < 53.55)


def _gcj_transform_lat(x: float, y: float) -> float:
    ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * PI) + 20.0 * math.sin(2.0 * x * PI)) * 2.0 / 3.0
    ret += (20.0 * math.sin(y * PI) + 40.0 * math.sin(y / 3.0 * PI)) * 2.0 / 3.0
    ret += (160.0 * math.sin(y / 12.0 * PI) + 320.0 * math.sin(y * PI / 30.0)) * 2.0 / 3.0
    return ret


def _gcj_transform_lng(x: float, y: float) -> float:
    ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * PI) + 20.0 * math.sin(2.0 * x * PI)) * 2.0 / 3.0
    ret += (20.0 * math.sin(x * PI) + 40.0 * math.sin(x / 3.0 * PI)) * 2.0 / 3.0
    ret += (150.0 * math.sin(x / 12.0 * PI) + 300.0 * math.sin(x / 30.0 * PI)) * 2.0 / 3.0
    return ret


def wgs84_to_gcj02(lng: float, lat: float) -> tuple[float, float]:
    if _out_of_china(lng, lat):
        return lng, lat
    dlat = _gcj_transform_lat(lng - 105.0, lat - 35.0)
    dlng = _gcj_transform_lng(lng - 105.0, lat - 35.0)
    radlat = lat / 180.0 * PI
    magic = math.sin(radlat)
    magic = 1.0 - GCJ_EE * magic * magic
    sqrtmagic = math.sqrt(magic)
    dlat = (dlat * 180.0) / ((GCJ_A * (1.0 - GCJ_EE)) / (magic * sqrtmagic) * PI)
    dlng = (dlng * 180.0) / (GCJ_A / sqrtmagic * math.cos(radlat) * PI)
    return lng + dlng, lat + dlat


def gcj02_to_wgs84(lng: float, lat: float) -> tuple[float, float]:
    wlng, wlat = lng, lat
    for _ in range(30):
        glng, glat = wgs84_to_gcj02(wlng, wlat)
        dlng, dlat = glng - lng, glat - lat
        wlng -= dlng
        wlat -= dlat
        if abs(dlng) < 1e-12 and abs(dlat) < 1e-12:
            break
    return wlng, wlat


def gcj02_to_bd09(lng: float, lat: float) -> tuple[float, float]:
    z = math.sqrt(lng * lng + lat * lat) + 0.00002 * math.sin(lat * X_PI)
    theta = math.atan2(lat, lng) + 0.000003 * math.cos(lng * X_PI)
    return z * math.cos(theta) + 0.0065, z * math.sin(theta) + 0.006


def bd09_to_gcj02(lng: float, lat: float) -> tuple[float, float]:
    x = lng - 0.0065
    y = lat - 0.006
    z = math.sqrt(x * x + y * y) - 0.00002 * math.sin(y * X_PI)
    theta = math.atan2(y, x) - 0.000003 * math.cos(x * X_PI)
    return z * math.cos(theta), z * math.sin(theta)


# BD09MC <-> BD09 (standard Baidu Mercator polynomial tables, mirrored from
# tools/streetview-pipeline/sv_coords.py for standalone raw-sdata fallback).
_LLBAND = [75, 60, 45, 30, 15, 0]
_LL2MC = [
    [-0.0015702102444, 111320.7020616939, 1704480524535203.0, -10338987376042340.0, 26112667856603880.0, -35149669176653700.0, 26595700718403920.0, -10725012454188240.0, 1800819912950474.0, 82.5],
    [0.0008277824516172526, 111320.7020463578, 647795574.6671607, -4082003173.641316, 10774905663.51142, -15171875531.51559, 12053065338.62167, -5124939663.577472, 913311935.9512032, 67.5],
    [0.00337398766765, 111320.7020202162, 4481351.045890365, -23393751.19931662, 79682215.47186455, -115964993.2797253, 97236711.15602145, -43661946.33752821, 8477230.501135234, 52.5],
    [0.00220636496208, 111320.7020209128, 51751.86112841131, 3796837.749470245, 992013.7397791013, -1221952.21711287, 1340652.697009075, -620943.6990984312, 144416.9293806241, 37.5],
    [-0.0003441963504368392, 111320.7020576856, 278.2353980772752, 2485758.690035394, 6070.750963243378, 54821.18345352118, 9540.606633304236, -2710.55326746645, 1405.483844121726, 22.5],
    [-0.0003218135878613132, 111320.7020701615, 0.00369383431289, 823725.6402795718, 0.46104986909093, 2351.343141331292, 1.58060784298199, 8.77738589078284, 0.37238884252424, 7.45],
]
_MCBAND = [12890594.86, 8362377.87, 5591021.0, 3481989.83, 1678043.12, 0]
_MC2LL = [
    [1.410526172116255e-8, 0.00000898305509648872, -1.9939833816331, 200.9824383106796, -187.2403703815547, 91.6087516669843, -23.38765649603339, 2.57121317296198, -0.03801003308653, 17337981.2],
    [-7.435856389565537e-9, 0.000008983055097726239, -0.78625201886289, 96.32687599759846, -1.85204757529826, -59.36935905485877, 47.40033549296737, -16.50741931063887, 2.28786674699375, 10260144.86],
    [-3.030883460898826e-8, 0.00000898305509983578, 0.30071316287616, 59.74293618442277, 7.357984074871, -25.38371002664745, 13.45380521110908, -3.29883767235584, 0.32710905363475, 6856817.37],
    [-1.981981304930552e-8, 0.000008983055099779535, 0.03278182852591, 40.31678527705744, 0.65659298677277, -4.44255534477492, 0.85341911805263, 0.12923347998204, -0.04625736007561, 4482777.06],
    [3.09191371068437e-9, 0.000008983055096812155, 0.00006995724062, 23.10934304144901, -0.00023663490511, -0.6321817810242, -0.00663494467273, 0.03430082397953, -0.00466043876332, 2555164.4],
    [2.890871144776878e-9, 0.000008983055095805407, -3.068298e-8, 7.47137025468032, -0.00000353937994, -0.02145144861037, -0.00001234426596, 0.00010322952773, -0.00000323890364, 826088.5],
]


def _get_loop(x: float, a: float, b: float) -> float:
    while x > b:
        x -= b - a
    while x < a:
        x += b - a
    return x


def _mc_convertor(x: float, y: float, factors: list[float]) -> tuple[float, float]:
    t = factors[0] + factors[1] * abs(x)
    c = abs(y) / factors[9]
    d = (
        factors[2]
        + factors[3] * c
        + factors[4] * c**2
        + factors[5] * c**3
        + factors[6] * c**4
        + factors[7] * c**5
        + factors[8] * c**6
    )
    return (t if x >= 0 else -t), (d if y >= 0 else -d)


def bd09_to_bd09mc(lng: float, lat: float) -> tuple[float, float]:
    lng = _get_loop(lng, -180.0, 180.0)
    lat = max(-74.0, min(74.0, lat))
    factors = _LL2MC[-1]
    for i, b in enumerate(_LLBAND):
        if lat >= b:
            factors = _LL2MC[i]
            break
    return _mc_convertor(lng, lat, factors)


def bd09mc_to_bd09(mx: float, my: float) -> tuple[float, float]:
    factors = _MC2LL[-1]
    for i, b in enumerate(_MCBAND):
        if abs(my) >= b:
            factors = _MC2LL[i]
            break
    return _mc_convertor(mx, my, factors)


def bd09mc_to_wgs84(mx: float, my: float) -> tuple[float, float]:
    blng, blat = bd09mc_to_bd09(mx, my)
    glng, glat = bd09_to_gcj02(blng, blat)
    return gcj02_to_wgs84(glng, glat)


def bd09mc_to_local(proj: "Projection", mx: float, my: float) -> tuple[float, float]:
    lon, lat = bd09mc_to_wgs84(mx, my)
    return proj.to_local(lon, lat)


@dataclass
class Projection:
    """WGS-84 lon/lat <-> AEQD local metres (x east, z south)."""

    lon0: float
    lat0: float

    def __post_init__(self) -> None:
        self.proj4 = (
            f"+proj=aeqd +lat_0={self.lat0} +lon_0={self.lon0} "
            "+datum=WGS84 +units=m +no_defs"
        )
        self._fwd = None
        self._inv = None
        self.method = "ellipsoidal-local-fallback"
        try:
            from pyproj import Transformer  # type: ignore

            self._fwd = Transformer.from_crs("EPSG:4326", self.proj4, always_xy=True)
            self._inv = Transformer.from_crs(self.proj4, "EPSG:4326", always_xy=True)
            self.method = "pyproj-aeqd"
        except Exception:
            # Fallback: local tangent-plane ellipsoid radii.  At Yutai's
            # ~2 km radius this stays well inside the 2 m gate, but it is
            # slightly less exact than pyproj's AEQD.
            lat_rad = math.radians(self.lat0)
            self._m_per_rad_lat = 6367449.1458 - 16038.5087 * math.cos(2 * lat_rad) + 16.8326 * math.cos(4 * lat_rad)
            self._m_per_rad_lon = (6378137.0 / math.sqrt(1 - 0.00669437999014 * math.sin(lat_rad) ** 2)) * math.cos(lat_rad)

    def to_local(self, lon: float, lat: float) -> tuple[float, float]:
        if self._fwd is not None:
            x_east, y_north = self._fwd.transform(lon, lat)
            return float(x_east), float(-y_north)
        dx = math.radians(lon - self.lon0) * self._m_per_rad_lon
        dy = math.radians(lat - self.lat0) * self._m_per_rad_lat
        return dx, -dy

    def to_wgs84(self, x_east: float, z_south: float) -> tuple[float, float]:
        if self._inv is not None:
            lon, lat = self._inv.transform(x_east, -z_south)
            return float(lon), float(lat)
        lon = self.lon0 + math.degrees(x_east / self._m_per_rad_lon)
        lat = self.lat0 - math.degrees(z_south / self._m_per_rad_lat)
        return lon, lat


# --------------------------------------------------------------------------- #
# Generic JSON / TS parsers
# --------------------------------------------------------------------------- #


def load_json_file(path: Path) -> Any:
    with path.open("rb") as fh:
        raw = fh.read()
    if path.suffix == ".gz" or raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return json.loads(raw.decode("utf-8"))


def resolve_ir_path(explicit: str | None) -> Path | None:
    if explicit:
        p = Path(explicit).expanduser()
        return p if p.exists() else None
    for candidate in DEFAULT_IR_CANDIDATES:
        if candidate.exists():
            return candidate
    return None


class JsLiteralError(ValueError):
    pass


class JsLiteralParser:
    """Small parser for static JS/TS array+object data literals."""

    def __init__(self, text: str, pos: int = 0) -> None:
        self.text = text
        self.pos = pos
        self.n = len(text)

    def skip_ws(self) -> None:
        while self.pos < self.n:
            ch = self.text[self.pos]
            if ch.isspace():
                self.pos += 1
            elif self.text.startswith("//", self.pos):
                nl = self.text.find("\n", self.pos + 2)
                self.pos = self.n if nl < 0 else nl + 1
            elif self.text.startswith("/*", self.pos):
                end = self.text.find("*/", self.pos + 2)
                self.pos = self.n if end < 0 else end + 2
            else:
                break

    def parse(self) -> Any:
        self.skip_ws()
        return self.parse_value()

    def parse_value(self) -> Any:
        self.skip_ws()
        if self.pos >= self.n:
            raise JsLiteralError("unexpected end of literal")
        ch = self.text[self.pos]
        if ch == "[":
            return self.parse_array()
        if ch == "{":
            return self.parse_object()
        if ch in ('"', "'", "`"):
            return self.parse_string()
        if ch == "-" or ch.isdigit():
            return self.parse_number()
        for literal, value in (("true", True), ("false", False), ("null", None), ("undefined", None)):
            if self.text.startswith(literal, self.pos):
                self.pos += len(literal)
                return value
        raise JsLiteralError(f"unexpected token at {self.pos}: {self.text[self.pos:self.pos+24]!r}")

    def parse_number(self) -> float:
        match = re.match(r"-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?", self.text[self.pos:])
        if not match:
            raise JsLiteralError(f"bad number at {self.pos}")
        token = match.group(0)
        self.pos += len(token)
        return float(token) if any(c in token for c in ".eE") else int(token)

    def parse_string(self) -> str:
        quote = self.text[self.pos]
        self.pos += 1
        chars: list[str] = []
        while self.pos < self.n:
            ch = self.text[self.pos]
            if ch == quote:
                self.pos += 1
                return "".join(chars)
            if ch == "\\":
                self.pos += 1
                if self.pos >= self.n:
                    raise JsLiteralError("unterminated escape")
                esc = self.text[self.pos]
                self.pos += 1
                mapping = {
                    "n": "\n",
                    "r": "\r",
                    "t": "\t",
                    "b": "\b",
                    "f": "\f",
                    "v": "\v",
                    "0": "\0",
                    "\\": "\\",
                    "/": "/",
                    '"': '"',
                    "'": "'",
                    "`": "`",
                }
                if esc in mapping:
                    chars.append(mapping[esc])
                elif esc == "u":
                    hex4 = self.text[self.pos : self.pos + 4]
                    if len(hex4) < 4 or not re.fullmatch(r"[0-9a-fA-F]{4}", hex4):
                        raise JsLiteralError("bad \\u escape")
                    chars.append(chr(int(hex4, 16)))
                    self.pos += 4
                elif esc == "x":
                    hex2 = self.text[self.pos : self.pos + 2]
                    if len(hex2) < 2 or not re.fullmatch(r"[0-9a-fA-F]{2}", hex2):
                        raise JsLiteralError("bad \\x escape")
                    chars.append(chr(int(hex2, 16)))
                    self.pos += 2
                elif esc == "\n":
                    continue
                else:
                    chars.append(esc)
            else:
                if quote == "`" and ch == "$" and self.text.startswith("${", self.pos):
                    raise JsLiteralError("template interpolation is not static data")
                chars.append(ch)
                self.pos += 1
        raise JsLiteralError("unterminated string")

    def parse_array(self) -> list[Any]:
        self.pos += 1
        out: list[Any] = []
        while True:
            self.skip_ws()
            if self.pos >= self.n:
                raise JsLiteralError("unterminated array")
            if self.text[self.pos] == "]":
                self.pos += 1
                return out
            out.append(self.parse_value())
            self.skip_ws()
            if self.pos < self.n and self.text[self.pos] == ",":
                self.pos += 1
                continue
            if self.pos < self.n and self.text[self.pos] == "]":
                self.pos += 1
                return out
            raise JsLiteralError(f"expected ',' or ']' at {self.pos}")

    def parse_object(self) -> dict[str, Any]:
        self.pos += 1
        out: dict[str, Any] = {}
        while True:
            self.skip_ws()
            if self.pos >= self.n:
                raise JsLiteralError("unterminated object")
            if self.text[self.pos] == "}":
                self.pos += 1
                return out
            ch = self.text[self.pos]
            if ch in ('"', "'", "`"):
                key = self.parse_string()
            else:
                match = re.match(r"[A-Za-z_$-￿][\w$]*", self.text[self.pos:])
                if not match:
                    raise JsLiteralError(f"bad object key at {self.pos}")
                key = match.group(0)
                self.pos += len(key)
            self.skip_ws()
            if self.pos >= self.n or self.text[self.pos] != ":":
                raise JsLiteralError(f"expected ':' at {self.pos}")
            self.pos += 1
            out[key] = self.parse_value()
            self.skip_ws()
            if self.pos < self.n and self.text[self.pos] == ",":
                self.pos += 1
                continue
            if self.pos < self.n and self.text[self.pos] == "}":
                self.pos += 1
                return out
            raise JsLiteralError(f"expected ',' or '}}' at {self.pos}")


def has_ts_export(text: str, symbol: str) -> bool:
    esc = re.escape(symbol)
    # Anchor declarations at a real statement line so `// export const ...`
    # comments do not count as an export.
    if re.search(rf"(?m)^\s*export\s+(?:declare\s+)?(?:const|let|var)\s+{esc}\b", text):
        return True
    # export { A, YUTAI_REAL_POIS } / export { X as YUTAI_REAL_POIS }
    if re.search(rf"(?m)^\s*export\s*\{{[^}}]*\b{esc}\b[^}}]*\}}", text, re.S):
        return True
    return False


def extract_ts_export_literal(text: str, symbol: str) -> Any:
    esc = re.escape(symbol)
    match = re.search(rf"(?m)^\s*export\s+(?:declare\s+)?(?:const|let|var)\s+{esc}\b", text)
    if not match:
        return None
    eq = text.find("=", match.end())
    if eq < 0:
        return None
    # Find the first array/object opener after the assignment.  Type
    # annotations before the '=' are skipped by starting at eq + 1.
    start = None
    for idx in range(eq + 1, len(text)):
        ch = text[idx]
        if ch.isspace():
            continue
        if ch in "[{":
            start = idx
            break
        if ch in ";\n":
            break
        # A type assertion or `as` before a value is not expected; keep looking
        # only until a plausible opener.
        if ch.isalpha() or ch in "()<>,[]":
            continue
        break
    if start is None:
        return None
    return JsLiteralParser(text, start).parse()


# --------------------------------------------------------------------------- #
# Normalization of POIs and stations
# --------------------------------------------------------------------------- #


def _extract_pair_from_container(value: Any, *, xy: bool) -> tuple[float | None, float | None]:
    """Extract (x, z) or (lon, lat) from a list/tuple/dict container."""
    if isinstance(value, (list, tuple)) and len(value) >= 2:
        a, b = value[0], value[1]
        if is_number(a) and is_number(b):
            fa, fb = float(a), float(b)
            if not xy and not (40.0 <= fa <= 140.0 and 0.0 <= fb <= 60.0):
                # Local coordinate arrays such as [500, 700] are not lon/lat.
                return None, None
            return fa, fb
    if isinstance(value, dict):
        if xy:
            a, ap = get_field(value, ["x", "east", "local_x", "localX"])
            b, bp = get_field(value, ["z", "south", "local_z", "localZ"])
            if ap and bp and is_number(a) and is_number(b):
                return float(a), float(b)
        else:
            a, ap = get_field(value, ["lon", "lng", "longitude", "lon_deg"])
            b, bp = get_field(value, ["lat", "latitude", "lat_deg"])
            if ap and bp and is_number(a) and is_number(b):
                return float(a), float(b)
            if isinstance(value.get("coordinates"), (list, tuple)) and len(value["coordinates"]) >= 2:
                return _extract_pair_from_container(value["coordinates"], xy=False)
    return None, None


def extract_local_xy(raw: Any) -> tuple[float | None, float | None, list[str]]:
    issues: list[str] = []
    x, x_present = get_field(raw, ["x", "local_x", "localX", "x_east", "east"])
    z, z_present = get_field(raw, ["z", "local_z", "localZ", "z_south", "south"])
    x_val: float | None = None
    z_val: float | None = None
    if x_present:
        if is_number(x):
            x_val = float(x)
        else:
            issues.append("x_non_numeric")
    else:
        issues.append("x_missing")
    if z_present:
        if is_number(z):
            z_val = float(z)
        else:
            issues.append("z_non_numeric")
    else:
        issues.append("z_missing")

    if x_val is None or z_val is None:
        for key in ("local", "position", "pos", "localxz", "local_xz", "xy", "xz", "coord", "planar"):
            value, present = get_field(raw, [key])
            if not present:
                continue
            px, pz = _extract_pair_from_container(value, xy=True)
            if px is None or pz is None:
                continue
            if not x_present and x_val is None:
                x_val = px
                if "x_missing" in issues:
                    issues.remove("x_missing")
            if not z_present and z_val is None:
                z_val = pz
                if "z_missing" in issues:
                    issues.remove("z_missing")
            if x_val is not None and z_val is not None:
                break
    return x_val, z_val, issues


def extract_lonlat(raw: Any) -> tuple[float | None, float | None, list[str]]:
    issues: list[str] = []
    lon, lon_present = get_field(raw, ["lon", "lng", "longitude", "lon_deg", "lonDeg", "wgs84_lon"])
    lat, lat_present = get_field(raw, ["lat", "latitude", "lat_deg", "latDeg", "wgs84_lat"])
    lon_val: float | None = None
    lat_val: float | None = None
    if lon_present:
        if is_number(lon):
            lon_val = float(lon)
        else:
            issues.append("lon_non_numeric")
    else:
        issues.append("lon_missing")
    if lat_present:
        if is_number(lat):
            lat_val = float(lat)
        else:
            issues.append("lat_non_numeric")
    else:
        issues.append("lat_missing")

    if lon_val is None or lat_val is None:
        for key in (
            "wgs84",
            "wgs84lonlat",
            "wgs84_lonlat",
            "lonlat",
            "lnglat",
            "geo",
            "geopoint",
            "geographic",
            "location",
            "center",
            "centroid",
            "coordinates",
            "geometry",
        ):
            value, present = get_field(raw, [key])
            if not present:
                continue
            plon, plat = _extract_pair_from_container(value, xy=False)
            if plon is None or plat is None:
                continue
            if not lon_present and lon_val is None:
                lon_val = plon
                if "lon_missing" in issues:
                    issues.remove("lon_missing")
            if not lat_present and lat_val is None:
                lat_val = plat
                if "lat_missing" in issues:
                    issues.remove("lat_missing")
            if lon_val is not None and lat_val is not None:
                break
    return lon_val, lat_val, issues


@lru_cache(maxsize=8192)
def _canonical_corridor_cached(raw_value: str) -> str | None:
    text = norm_corridor_text(raw_value)
    if not text:
        return None
    for canonical in CORRIDOR_MATCH_ORDER:
        for alias in CORRIDOR_ALIASES[canonical]:
            if norm_corridor_text(alias) in text:
                return canonical
    return None


def canonical_corridor(value: Any) -> str | None:
    if value is None:
        return None
    return _canonical_corridor_cached(str(value))


def _flatten_text(value: Any, depth: int = 0) -> str:
    if depth > 5 or value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    if isinstance(value, (list, tuple)):
        return " ".join(_flatten_text(v, depth + 1) for v in value)
    if isinstance(value, dict):
        return " ".join(f"{k} {_flatten_text(v, depth + 1)}" for k, v in value.items())
    return ""


def _collect_category_text(raw: dict[str, Any]) -> str:
    parts: list[str] = []
    fields = (
        "category",
        "cat",
        "type",
        "kind",
        "poiType",
        "poi_type",
        "primaryCategory",
        "primary_category",
        "subCategory",
        "sub_category",
        "subcategory",
        "group",
        "class",
        "classification",
        "tags",
        "tagList",
        "businessType",
        "amenity",
        "shop",
        "tourism",
        "office",
    )
    for field in fields:
        value, present = get_field(raw, [field])
        if present and value is not None:
            parts.append(_flatten_text(value))
    return " ".join(p for p in parts if p).strip()


def classify_category(raw_category: str | None, name: str | None) -> str | None:
    text = f"{raw_category or ''} {name or ''}".lower()
    text = re.sub(r"[　]+", " ", text)
    if not text.strip():
        return None
    for category, pattern in CATEGORY_PATTERNS:
        if re.search(pattern, text, re.I):
            return category
    return None


def normalize_poi(raw: Any, index: int) -> dict[str, Any]:
    record: dict[str, Any] = {
        "index": index,
        "raw": raw,
        "name": None,
        "x": None,
        "z": None,
        "lon": None,
        "lat": None,
        "coord_issues": [],
        "category_raw": "",
        "corridor_raw": None,
    }
    if not isinstance(raw, dict):
        record["coord_issues"] = ["record_not_object"]
        return record
    record["name"] = first_str(
        raw,
        ("name", "name_zh", "nameZh", "title", "label", "poiName", "poi_name", "displayName", "display_name", "shopName", "shop_name"),
    )
    if record["name"] is None:
        tags, tags_present = get_field(raw, ["tags"])
        if tags_present and isinstance(tags, dict):
            record["name"] = first_str(tags, ["name", "name:zh", "name_zh", "brand"])
    x, z, xy_issues = extract_local_xy(raw)
    lon, lat, lon_issues = extract_lonlat(raw)
    record.update(x=x, z=z, lon=lon, lat=lat)
    record["coord_issues"] = xy_issues + lon_issues
    record["category_raw"] = _collect_category_text(raw)
    record["corridor_raw"] = first_str(
        raw,
        (
            "corridor",
            "corridorName",
            "corridor_name",
            "corridorId",
            "corridor_id",
            "road",
            "roadName",
            "road_name",
            "street",
            "streetName",
            "street_name",
            "address",
        ),
    )
    return record


def normalize_capture_date(value: Any) -> str | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        text = str(value)
    elif isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            return None
        text = str(int(value))
    elif isinstance(value, str):
        text = value.strip()
    else:
        return None
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        text = text.replace("-", "")
    if not re.fullmatch(r"\d{8}", text):
        return None
    try:
        date = _dt.date(int(text[0:4]), int(text[4:6]), int(text[6:8]))
    except ValueError:
        return None
    if not (1990 <= date.year <= 2100):
        return None
    return text


def normalize_station(raw: Any, index: int) -> dict[str, Any]:
    record: dict[str, Any] = {
        "index": index,
        "raw": raw,
        "sid": "",
        "x": None,
        "z": None,
        "lon": None,
        "lat": None,
        "roadName": "",
        "captureDate": None,
        "headingDeg": None,
        "issues": [],
    }
    if not isinstance(raw, dict):
        record["issues"] = ["record_not_object"]
        return record

    sid_val, sid_present = get_field(raw, ["sid", "stationId", "station_id", "id"])
    if not sid_present:
        record["issues"].append("sid_missing")
    elif not isinstance(sid_val, str) or not sid_val.strip():
        record["issues"].append("sid_invalid")
    else:
        sid = sid_val.strip()
        record["sid"] = sid
        if len(sid) < 4 or re.search(r"\s", sid):
            record["issues"].append("sid_invalid")

    x, z, xy_issues = extract_local_xy(raw)
    lon, lat, lon_issues = extract_lonlat(raw)
    record.update(x=x, z=z, lon=lon, lat=lat)
    coord_issues = xy_issues + lon_issues

    for field, value in (("x", x), ("z", z), ("lon", lon), ("lat", lat)):
        missing_code = f"{field}_missing"
        nonnum_code = f"{field}_non_numeric"
        if missing_code in coord_issues:
            record["issues"].append(missing_code)
        if nonnum_code in coord_issues:
            record["issues"].append(nonnum_code)
        if value is not None and not math.isfinite(value):
            record["issues"].append(f"{field}_non_finite")
    if lon is not None and math.isfinite(lon) and not (-180.0 <= lon <= 180.0):
        record["issues"].append("lon_out_of_range")
    if lat is not None and math.isfinite(lat) and not (-90.0 <= lat <= 90.0):
        record["issues"].append("lat_out_of_range")

    road_val, road_present = get_field(raw, ["roadName", "road_name", "road", "street", "streetName", "street_name"])
    if not road_present:
        record["issues"].append("roadName_missing")
    elif not isinstance(road_val, str) or not road_val.strip():
        record["issues"].append("roadName_invalid")
    else:
        record["roadName"] = road_val.strip()

    cp_val, cp_present = get_field(raw, ["captureDate", "capture_date", "date", "latest_date_exact", "latestDate"])
    cp = normalize_capture_date(cp_val) if cp_present else None
    if not cp_present:
        record["issues"].append("captureDate_missing")
    elif cp is None:
        record["issues"].append("captureDate_invalid")
    record["captureDate"] = cp

    heading_val, heading_present = get_field(raw, ["headingDeg", "heading_deg", "heading", "Heading"])
    if not heading_present:
        record["issues"].append("headingDeg_missing")
    elif not is_number(heading_val):
        record["issues"].append("headingDeg_invalid")
    else:
        heading = float(heading_val)
        record["headingDeg"] = heading
        if not math.isfinite(heading) or not (0.0 <= heading <= 360.0):
            record["issues"].append("headingDeg_invalid")
    record["coord_issues"] = coord_issues
    return record


# --------------------------------------------------------------------------- #
# Projection configuration scanning
# --------------------------------------------------------------------------- #


def _geographic_pair(a: Any, b: Any) -> tuple[float, float, bool] | None:
    if not is_number(a) or not is_number(b):
        return None
    fa, fb = float(a), float(b)
    if 60.0 <= fa <= 140.0 and 0.0 <= fb <= 60.0:
        return fa, fb, False
    if 0.0 <= fa <= 60.0 and 60.0 <= fb <= 140.0:
        return fb, fa, True
    return None


def _origin_pairs_from_value(value: Any, context: str, depth: int = 0) -> list[tuple[float, float, bool]]:
    if depth > 6:
        return []
    pairs: list[tuple[float, float, bool]] = []
    if isinstance(value, dict):
        direct = _geographic_pair(
            value.get("lon", value.get("lng", value.get("longitude"))),
            value.get("lat", value.get("latitude")),
        )
        if direct is not None and ("origin" in context.lower() or {"lon", "lng", "longitude"} & set(value)):
            pairs.append(direct)
        elif "lat" in value and any(k in value for k in ("lon", "lng", "longitude")):
            pair = _geographic_pair(value.get("lon", value.get("lng")), value.get("lat"))
            if pair is not None:
                pairs.append(pair)
        for key, sub in value.items():
            lower_key = str(key).lower()
            if isinstance(sub, (dict, list, tuple)) and ("origin" in lower_key or "wgs" in lower_key or "geo" in lower_key):
                pairs.extend(_origin_pairs_from_value(sub, str(key), depth + 1))
    elif isinstance(value, (list, tuple)) and len(value) == 2:
        pair = _geographic_pair(value[0], value[1])
        if pair is not None:
            pairs.append(pair)
    return pairs


def scan_pipeline_projection(pipeline_dir: Path, proj: Projection) -> dict[str, Any]:
    files_scanned: list[str] = []
    declarations: list[dict[str, Any]] = []
    proj_strings: list[dict[str, Any]] = []
    refs_datum_helpers: list[str] = []
    parse_warnings: list[str] = []

    if pipeline_dir.exists():
        paths = sorted(
            p
            for p in pipeline_dir.rglob("*")
            if p.is_file()
            and p.suffix in {".py", ".toml", ".json", ".ts", ".js"}
            and p.resolve() != Path(__file__).resolve()
            and p.stat().st_size <= 8 * 1024 * 1024
        )
    else:
        paths = []

    def record_declaration(path: Path, line: int, symbol: str, pair: tuple[float, float, bool]) -> None:
        lon, lat, swapped = pair
        dx, dz = proj.to_local(lon, lat)
        delta_m = math.hypot(dx, dz)
        declarations.append(
            {
                "file": str(path.relative_to(REPO_ROOT)) if path.is_relative_to(REPO_ROOT) else str(path),
                "line": line,
                "symbol": symbol,
                "lon": lon,
                "lat": lat,
                "swapped_lonlat": swapped,
                "delta_m": round(delta_m, 4),
                "matches": (not swapped) and delta_m <= ORIGIN_CONSISTENCY_TOLERANCE_M,
            }
        )

    def record_proj_string(path: Path, line: int, seg: str) -> None:
        lon_m = re.search(r"lon_0\s*=\s*([-+0-9.eE]+)", seg)
        lat_m = re.search(r"lat_0\s*=\s*([-+0-9.eE]+)", seg)
        if not lon_m or not lat_m:
            return
        try:
            lon = float(lon_m.group(1))
            lat = float(lat_m.group(1))
        except ValueError:
            return
        dx, dz = proj.to_local(lon, lat)
        delta_m = math.hypot(dx, dz)
        proj_strings.append(
            {
                "file": str(path.relative_to(REPO_ROOT)) if path.is_relative_to(REPO_ROOT) else str(path),
                "line": line,
                "proj": seg.strip(),
                "lon_0": lon,
                "lat_0": lat,
                "delta_m": round(delta_m, 4),
                "matches": delta_m <= ORIGIN_CONSISTENCY_TOLERANCE_M,
            }
        )

    for path in paths:
        files_scanned.append(str(path.relative_to(REPO_ROOT)) if path.is_relative_to(REPO_ROOT) else str(path))
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except Exception as exc:
            parse_warnings.append(f"could not read {path.name}: {exc}")
            continue

        if re.search(r"gcj02|bd09|wgs84_to_gcj|bd09mc", text, re.I):
            refs_datum_helpers.append(str(path.relative_to(REPO_ROOT)) if path.is_relative_to(REPO_ROOT) else str(path))

        for match in re.finditer(r"\+?proj\s*=\s*aeqd[^\n'\"`]*", text):
            line = text.count("\n", 0, match.start()) + 1
            record_proj_string(path, line, match.group(0))

        if path.suffix == ".py":
            try:
                tree = ast.parse(text)
            except SyntaxError as exc:
                parse_warnings.append(f"AST parse skipped for {path.name}: {exc}")
                continue
            scalar_lons: list[tuple[str, float, int]] = []
            scalar_lats: list[tuple[str, float, int]] = []
            for node in ast.walk(tree):
                if isinstance(node, (ast.Assign, ast.AnnAssign)):
                    value_node = node.value
                    if value_node is None:
                        continue
                    targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                    try:
                        literal = ast.literal_eval(value_node)
                    except Exception:
                        literal = None
                    line = getattr(node, "lineno", 0)
                    for target in targets:
                        if isinstance(target, ast.Name):
                            name = target.id
                            lower = name.lower()
                            if literal is not None:
                                looks_like_bbox_name = any(
                                    token in lower
                                    for token in ("bbox", "bound", "corner", "horizon", "grid", "min_", "max_")
                                )
                                if ("origin" in lower or "wgs84" in lower) and not looks_like_bbox_name:
                                    pairs = _origin_pairs_from_value(literal, name)
                                    for pair in pairs:
                                        record_declaration(path, line, name, pair)
                                if isinstance(literal, (int, float)) and not isinstance(literal, bool):
                                    if re.search(r"(origin.*(lon|lng)|(lon|lng).*origin|^lon_?0$)", lower):
                                        scalar_lons.append((name, float(literal), line))
                                    elif re.search(r"(origin.*lat|lat.*origin|^lat_?0$)", lower):
                                        scalar_lats.append((name, float(literal), line))
                        elif isinstance(target, (ast.Tuple, ast.List)) and isinstance(literal, (tuple, list)):
                            names = [t.id for t in target.elts if isinstance(t, ast.Name)]
                            for idx, name in enumerate(names):
                                if idx >= len(literal):
                                    continue
                                lower = name.lower()
                                if isinstance(literal[idx], (int, float)) and not isinstance(literal[idx], bool):
                                    if re.search(r"(origin.*(lon|lng)|(lon|lng).*origin|^lon_?0$)", lower):
                                        scalar_lons.append((name, float(literal[idx]), line))
                                    elif re.search(r"(origin.*lat|lat.*origin|^lat_?0$)", lower):
                                        scalar_lats.append((name, float(literal[idx]), line))
            for lon_name, lon_val, lon_line in scalar_lons:
                for lat_name, lat_val, lat_line in scalar_lats:
                    pair = _geographic_pair(lon_val, lat_val)
                    if pair is not None:
                        record_declaration(path, lon_line, f"{lon_name}/{lat_name}", pair)
        elif path.suffix == ".json":
            try:
                doc = json.loads(text)
                for pair in _origin_pairs_from_value(doc, "origin"):
                    record_declaration(path, 0, "<json-origin>", pair)
            except Exception:
                pass
        elif path.suffix == ".toml":
            try:
                doc = tomllib.loads(text)
                for pair in _origin_pairs_from_value(doc, "origin"):
                    record_declaration(path, 0, "<toml-origin>", pair)
            except Exception:
                pass

    return {
        "directory": str(pipeline_dir),
        "files_scanned": files_scanned,
        "origin_declarations": declarations,
        "proj_strings": proj_strings,
        "datum_helper_files": sorted(set(refs_datum_helpers)),
        "parse_warnings": parse_warnings,
    }


# --------------------------------------------------------------------------- #
# IR / bounds loading
# --------------------------------------------------------------------------- #


def load_ir_context(ir_path: Path, region: dict[str, Any]) -> dict[str, Any]:
    ir = load_json_file(ir_path)
    header = ir.get("header", ir) if isinstance(ir, dict) else {}
    region_origin = region.get("origin_wgs84", {})
    lon0 = float(region_origin.get("lon", 0.0))
    lat0 = float(region_origin.get("lat", 0.0))
    proj = Projection(lon0, lat0)

    def bounds_from_header(key: str) -> dict[str, float] | None:
        box = header.get(key) if isinstance(header, dict) else None
        if isinstance(box, dict) and all(k in box for k in ("min_x", "max_x", "min_z", "max_z")):
            return {
                "min_x": float(box["min_x"]),
                "max_x": float(box["max_x"]),
                "min_z": float(box["min_z"]),
                "max_z": float(box["max_z"]),
            }
        return None

    def project_bbox(bbox: dict[str, Any] | None) -> dict[str, float] | None:
        if not isinstance(bbox, dict):
            return None
        if not all(k in bbox for k in ("min_lon", "max_lon", "min_lat", "max_lat")):
            return None
        min_lon, max_lon = float(bbox["min_lon"]), float(bbox["max_lon"])
        min_lat, max_lat = float(bbox["min_lat"]), float(bbox["max_lat"])
        pts = [
            proj.to_local(min_lon, min_lat),
            proj.to_local(min_lon, max_lat),
            proj.to_local(max_lon, min_lat),
            proj.to_local(max_lon, max_lat),
        ]
        xs = [p[0] for p in pts]
        zs = [p[1] for p in pts]
        return {"min_x": min(xs), "max_x": max(xs), "min_z": min(zs), "max_z": max(zs)}

    horizon_bounds = bounds_from_header("horizon_bounds_local")
    if horizon_bounds is None:
        horizon_bounds = project_bbox(header.get("horizon_bbox_wgs84")) or project_bbox(region.get("horizon"))
    core_bounds = bounds_from_header("core_bounds_local")
    if core_bounds is None:
        core_bounds = project_bbox(header.get("core_bbox_wgs84")) or project_bbox(region.get("core"))
    if horizon_bounds is None:
        horizon_bounds = core_bounds
    if core_bounds is None:
        core_bounds = horizon_bounds

    return {
        "ir": ir,
        "header": header,
        "region": region,
        "region_origin": region_origin,
        "proj": proj,
        "horizon_bounds": horizon_bounds,
        "core_bounds": core_bounds,
    }


# --------------------------------------------------------------------------- #
# Coordinate audit
# --------------------------------------------------------------------------- #


def percentile(values: Sequence[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    rank = (len(ordered) - 1) * pct
    low = int(math.floor(rank))
    high = int(math.ceil(rank))
    if low == high:
        return ordered[low]
    frac = rank - low
    return ordered[low] * (1.0 - frac) + ordered[high] * frac


def audit_coordinates(
    records: Sequence[dict[str, Any]],
    *,
    label: str,
    id_field: str,
    proj: Projection,
    urban_bounds: dict[str, float] | None,
    core_bounds: dict[str, float] | None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Audit finite, bounds, and WGS-84->local projection for records."""
    total = len(records)
    issue_counter: Counter[str] = Counter()
    nan_inf_count = 0
    bounds_failures: list[dict[str, Any]] = []
    projection_failures: list[dict[str, Any]] = []
    residuals: list[float] = []
    inside_core = 0
    inside_urban = 0
    have_projection = 0

    hyp_labels = {
        "wgs84_direct": "matches WGS-84 -> AEQD (correct)",
        "gcj02_offset": "GCJ-02 coordinates not converted to WGS-84",
        "bd09_offset": "BD-09 coordinates not converted to WGS-84 (via GCJ-02)",
        "z_north_sign": "z-axis sign error (+Z north instead of south)",
    }
    failure_hypothesis_counts: Counter[str] = Counter()
    failure_hypothesis_residuals: dict[str, list[float]] = {k: [] for k in hyp_labels}

    for rec in records:
        idx = rec.get("index")
        ident = rec.get(id_field) or rec.get("name") or ""
        coord_issues = list(rec.get("coord_issues") or rec.get("issues") or [])
        for code in coord_issues:
            issue_counter[code] += 1

        x = rec.get("x")
        z = rec.get("z")
        lon = rec.get("lon")
        lat = rec.get("lat")
        finite_xz = x is not None and z is not None and math.isfinite(float(x)) and math.isfinite(float(z))
        finite_lonlat = (
            lon is not None and lat is not None and math.isfinite(float(lon)) and math.isfinite(float(lat))
        )
        if any(v is not None and not math.isfinite(float(v)) for v in (x, z, lon, lat)):
            nan_inf_count += 1

        if finite_xz:
            if urban_bounds and not (
                urban_bounds["min_x"] <= float(x) <= urban_bounds["max_x"]
                and urban_bounds["min_z"] <= float(z) <= urban_bounds["max_z"]
            ):
                bounds_failures.append(
                    {
                        "index": idx,
                        "id": ident,
                        "x": round(float(x), 3),
                        "z": round(float(z), 3),
                    }
                )
            else:
                inside_urban += 1
            if core_bounds and (
                core_bounds["min_x"] <= float(x) <= core_bounds["max_x"]
                and core_bounds["min_z"] <= float(z) <= core_bounds["max_z"]
            ):
                inside_core += 1

        if finite_xz and finite_lonlat:
            have_projection += 1
            ex, ez = proj.to_local(float(lon), float(lat))
            residual = math.hypot(float(x) - ex, float(z) - ez)
            residuals.append(residual)
            if residual > PROJECTION_TOLERANCE_M:
                gcj_lon, gcj_lat = gcj02_to_wgs84(float(lon), float(lat))
                gx, gz = proj.to_local(gcj_lon, gcj_lat)
                res_gcj = math.hypot(float(x) - gx, float(z) - gz)
                bd_lon, bd_lat = bd09_to_gcj02(float(lon), float(lat))
                bw_lon, bw_lat = gcj02_to_wgs84(bd_lon, bd_lat)
                bx, bz = proj.to_local(bw_lon, bw_lat)
                res_bd = math.hypot(float(x) - bx, float(z) - bz)
                res_zflip = math.hypot(float(x) - ex, float(z) + ez)
                hypotheses = {
                    "wgs84_direct": residual,
                    "gcj02_offset": res_gcj,
                    "bd09_offset": res_bd,
                    "z_north_sign": res_zflip,
                }
                best_key = min(hypotheses, key=hypotheses.get)
                for key, val in hypotheses.items():
                    failure_hypothesis_residuals[key].append(val)
                if best_key == "wgs84_direct" or hypotheses[best_key] > PROJECTION_TOLERANCE_M:
                    # Even if the closest alternate datum is still over 2 m,
                    # the direct hypothesis remains the closest for diagnosis.
                    best_label = "wgs84_direct" if best_key == "wgs84_direct" else best_key
                else:
                    best_label = best_key
                failure_hypothesis_counts[best_label] += 1
                projection_failures.append(
                    {
                        "index": idx,
                        "id": ident,
                        "x": round(float(x), 3),
                        "z": round(float(z), 3),
                        "lon": float(lon),
                        "lat": float(lat),
                        "expected_x": round(ex, 3),
                        "expected_z": round(ez, 3),
                        "residual_m": round(residual, 3),
                        "best_hypothesis": best_label,
                        "best_hypothesis_residual_m": round(hypotheses[best_label], 3),
                    }
                )

    residual_count = len(residuals)
    over_count = sum(1 for r in residuals if r > PROJECTION_TOLERANCE_M)
    report: dict[str, Any] = {
        "label": label,
        "total": total,
        "finite_xz_count": sum(
            1 for r in records if r.get("x") is not None and r.get("z") is not None and math.isfinite(float(r["x"])) and math.isfinite(float(r["z"]))
        ),
        "projection_checked_count": have_projection,
        "nan_inf_count": nan_inf_count,
        "out_of_urban_bounds_count": len(bounds_failures),
        "inside_urban_bounds_count": inside_urban,
        "inside_core_bounds_count": inside_core,
        "urban_bounds": urban_bounds,
        "core_bounds": core_bounds,
        "projection_tolerance_m": PROJECTION_TOLERANCE_M,
        "projection_mismatch_count": len(projection_failures),
        "residual_over_tolerance_count": over_count,
        "residual_max_m": round(max(residuals), 4) if residuals else None,
        "residual_mean_m": round(sum(residuals) / residual_count, 4) if residuals else None,
        "residual_p95_m": round(percentile(residuals, 0.95), 4) if residuals else None,
        "residual_median_m": round(percentile(residuals, 0.5), 4) if residuals else None,
        "coordinate_issue_counts": dict(sorted(issue_counter.items())),
        "missing_or_invalid_coordinate_count": (
            total - min(total, have_projection)
        ),
        "bounds_failure_samples": sample_list(bounds_failures, 10),
        "projection_failure_samples": sample_list(sorted(projection_failures, key=lambda f: -f["residual_m"]), 10),
        "datum_hypothesis_counts_on_failures": {
            hyp_labels.get(k, k): v for k, v in failure_hypothesis_counts.items()
        },
        "datum_hypothesis_median_residuals_m": {
            hyp_labels.get(k, k): (round(percentile(vals, 0.5), 3) if vals else None)
            for k, vals in failure_hypothesis_residuals.items()
        },
    }
    failures = projection_failures
    return report, failures


def coordinate_gate_pass(report: dict[str, Any]) -> bool:
    return (
        report["total"] > 0
        and report["nan_inf_count"] == 0
        and report["out_of_urban_bounds_count"] == 0
        and report["projection_mismatch_count"] == 0
        and report["residual_over_tolerance_count"] == 0
        and report["projection_checked_count"] == report["total"]
    )


# --------------------------------------------------------------------------- #
# Streetscape summary / TS extraction
# --------------------------------------------------------------------------- #


def walk_dicts(obj: Any, depth: int = 0, path: tuple[str, ...] = ()) -> Iterable[tuple[tuple[str, ...], dict[str, Any]]]:
    if isinstance(obj, dict):
        yield path, obj
        if depth < 6:
            for key, value in obj.items():
                if isinstance(value, dict):
                    yield from walk_dicts(value, depth + 1, path + (str(key),))
                elif isinstance(value, list) and len(value) <= 12 and all(isinstance(v, dict) for v in value):
                    # Summary containers occasionally wrap a small list of
                    # profiles/entries in an outer object; keep depth bounded
                    # and avoid descending into the huge POI list.
                    for i, item in enumerate(value):
                        yield from walk_dicts(item, depth + 1, path + (str(key), f"[{i}]"))


def find_first_container(
    doc: Any,
    candidate_keys: Sequence[str],
    *,
    accept: Any = None,
    skip_root_lists: bool = True,
) -> tuple[Any, str | None]:
    norms = [(i, norm_key(k), k) for i, k in enumerate(candidate_keys)]
    norm_map: dict[str, tuple[int, str]] = {}
    for priority, nk, original in sorted(norms, key=lambda item: item[0]):
        norm_map.setdefault(nk, (priority, original))
    matches: list[tuple[int, int, str, Any]] = []
    for path, mapping in walk_dicts(doc):
        if skip_root_lists and path and any(part.startswith("[") for part in path):
            pass
        for key, value in mapping.items():
            nk = norm_key(key)
            if nk not in norm_map:
                continue
            priority, _canonical = norm_map[nk]
            if accept is not None and not accept(value):
                continue
            matches.append((priority, len(path), "/".join(path + (str(key),)), value))
    if not matches:
        return None, None
    matches.sort(key=lambda item: (item[0], item[1]))
    _, _, path_str, value = matches[0]
    return value, path_str


def _looks_like_poi_record(value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    keys = {norm_key(k) for k in value.keys()}
    has_name = bool(
        keys
        & {
            "name",
            "namezh",
            "title",
            "label",
            "poiname",
            "displayname",
            "shopname",
            "n",
        }
    )
    has_geo_or_cat = bool(
        keys
        & {
            "x",
            "localx",
            "z",
            "localz",
            "lon",
            "lng",
            "longitude",
            "lat",
            "wgs84",
            "category",
            "cat",
            "corridor",
            "road",
            "roadname",
            "type",
            "kind",
        }
    )
    return has_name and has_geo_or_cat


def _map_to_poi_list(value: Any) -> list[Any] | None:
    if not isinstance(value, dict) or not value:
        return None
    dict_values = [v for v in value.values() if isinstance(v, dict)]
    if len(dict_values) < max(1, int(len(value) * 0.8)):
        return None
    if not all(_looks_like_poi_record(v) for v in dict_values[: min(20, len(dict_values))]):
        return None
    out: list[Any] = []
    for key, val in value.items():
        if not isinstance(val, dict):
            out.append(val)
            continue
        rec = dict(val)
        if not any(k in rec for k in ("name", "name_zh", "nameZh", "title", "label", "poiName", "displayName")):
            rec["name"] = str(key)
        out.append(rec)
    return out


def extract_poi_list(doc: Any) -> tuple[list[Any], str | None]:
    if isinstance(doc, list):
        if not doc or any(isinstance(x, dict) for x in doc[:5]):
            return doc, "$"
        return [], None

    def looks_like_list(value: Any) -> bool:
        return isinstance(value, list)

    key_order = (
        "pois",
        "real_pois",
        "realPois",
        "YUTAI_REAL_POIS",
        "poiList",
        "poi_list",
        "poiRecords",
        "poi_records",
        "records",
        "items",
        "places",
        "points",
        "entries",
        "rows",
        "data",
    )
    value, path = find_first_container(doc, key_order, accept=looks_like_list)
    if isinstance(value, list) and value:
        return value, path
    if isinstance(value, list):
        return value, path
    # Also accept a keyed mapping {poi_id: {name, x, z, ...}}.
    value_map, path_map = find_first_container(
        doc, key_order, accept=lambda v: isinstance(v, dict) and _map_to_poi_list(v) is not None
    )
    mapped = _map_to_poi_list(value_map)
    if mapped:
        return mapped, path_map
    # Some summaries wrap the list in {"pois": {"items": [...]}}.  walk_dicts
    # will already find nested "items"; do a second pass for non-empty lists.
    for key in key_order:
        match = None
        for path_tuple, mapping in walk_dicts(doc):
            for mk, mv in mapping.items():
                if norm_key(mk) == norm_key(key) and isinstance(mv, list) and mv:
                    match = mv
                    break
            if match is not None:
                break
        if match is not None:
            return match, f"$.../{key}"
    return [], None


def extract_summary_reported_count(doc: Any) -> tuple[int | None, list[dict[str, Any]]]:
    candidates = (
        "totalDeduped",
        "total_deduped",
        "dedupedPois",
        "deduped_pois",
        "dedupedCount",
        "deduped_count",
        "deduplicatedPois",
        "deduplicated_pois",
        "deduplicatedCount",
        "uniquePois",
        "unique_pois",
        "uniqueCount",
        "unique_count",
        "poiCountDeduped",
        "poi_count_deduped",
        "poisTotal",
        "pois_total",
        "totalPois",
        "total_pois",
        "totalRealPois",
        "total_real_pois",
        "realPoiCount",
        "real_poi_count",
        "poiCount",
        "poi_count",
        "pois",
        "total",
        "count",
    )
    norms = [(i, norm_key(k), k) for i, k in enumerate(candidates)]
    norm_map: dict[str, tuple[int, str]] = {}
    for priority, nk, original in sorted(norms, key=lambda item: item[0]):
        norm_map.setdefault(nk, (priority, original))
    found: list[dict[str, Any]] = []
    for path, mapping in walk_dicts(doc):
        for key, value in mapping.items():
            nk = norm_key(key)
            if nk in norm_map:
                cnt = count_value(value)
                if cnt is not None:
                    priority, canonical = norm_map[nk]
                    found.append(
                        {
                            "_priority": priority,
                            "_depth": len(path),
                            "key": canonical,
                            "path": "/".join(path + (str(key),)),
                            "value": cnt,
                        }
                    )
    if not found:
        return None, []
    found.sort(key=lambda x: (x["_priority"], x["_depth"]))
    reported = found[0]["value"]
    return reported, [
        {"key": f["key"], "path": f["path"], "value": f["value"]} for f in found[:20]
    ]


def normalize_pois(raw_pois: Sequence[Any]) -> list[dict[str, Any]]:
    return [normalize_poi(raw, idx) for idx, raw in enumerate(raw_pois)]


def duplicate_key(rec: dict[str, Any]) -> tuple[Any, Any, Any]:
    name = rec.get("name")
    name_key = name if isinstance(name, str) else None
    x = rec.get("x")
    z = rec.get("z")
    return (
        name_key,
        safe_round_int(x) if x is not None and math.isfinite(x) else ("bad", repr(x)),
        safe_round_int(z) if z is not None and math.isfinite(z) else ("bad", repr(z)),
    )


def audit_poi_dedup(records: Sequence[dict[str, Any]]) -> dict[str, Any]:
    counts: Counter[tuple[Any, Any, Any]] = Counter()
    indices: dict[tuple[Any, Any, Any], list[int]] = {}
    for rec in records:
        key = duplicate_key(rec)
        counts[key] += 1
        indices.setdefault(key, []).append(rec.get("index"))
    duplicates: list[dict[str, Any]] = []
    for key, count in counts.items():
        if count > 1:
            duplicates.append(
                {
                    "name": key[0],
                    "round_x": key[1],
                    "round_z": key[2],
                    "occurrences": count,
                    "indices": sample_list(indices[key], 10),
                }
            )
    duplicates.sort(key=lambda d: (-d["occurrences"], str(d["name"]), str(d["round_x"]), str(d["round_z"])))
    # Also report whitespace-folded duplicates as advisory only.
    folded: Counter[tuple[Any, Any, Any]] = Counter()
    for rec in records:
        name = rec.get("name")
        folded_name = re.sub(r"\s+", "", name) if isinstance(name, str) else None
        x = rec.get("x")
        z = rec.get("z")
        folded[
            (
                folded_name,
                safe_round_int(x) if x is not None and math.isfinite(x) else None,
                safe_round_int(z) if z is not None and math.isfinite(z) else None,
            )
        ] += 1
    folded_dupes = sum(v - 1 for v in folded.values() if v > 1)
    return {
        "deduped_count": len(counts),
        "duplicate_count": len(records) - len(counts),
        "duplicate_group_count": len(duplicates),
        "duplicates_sample": sample_list(duplicates, 12),
        "whitespace_folded_extra_duplicates": folded_dupes,
    }


def audit_poi_categories(records: Sequence[dict[str, Any]]) -> dict[str, Any]:
    counts: Counter[str] = Counter()
    unmatched = 0
    unmatched_samples: list[str] = []
    for rec in records:
        category = classify_category(rec.get("category_raw"), rec.get("name"))
        if category is None:
            unmatched += 1
            if len(unmatched_samples) < 15:
                unmatched_samples.append(str(rec.get("name") or rec.get("category_raw") or ""))
            continue
        counts[category] += 1
    return {
        "counts": {CATEGORY_LABELS[k]: counts.get(k, 0) for k in REQUIRED_CATEGORIES},
        "raw_counts": {k: counts.get(k, 0) for k in REQUIRED_CATEGORIES},
        "missing": [CATEGORY_LABELS[k] for k in REQUIRED_CATEGORIES if counts.get(k, 0) <= 0],
        "unmatched_count": unmatched,
        "unmatched_samples": unmatched_samples,
        "total_categorized": sum(counts.values()),
    }


def _summary_category_counts(value: Any) -> dict[str, int]:
    counts: Counter[str] = Counter()

    def consume(item: Any) -> None:
        if isinstance(item, dict):
            # Could be {category: count} or a single {name/category, count} row.
            name_value, name_present = get_field(
                item, ["category", "name", "label", "type", "kind", "key", "id"]
            )
            count_value_raw, count_present = get_field(
                item, ["count", "poiCount", "poi_count", "n", "total", "value"]
            )
            if name_present and count_present:
                canonical = classify_category(str(name_value), "")
                if canonical is None:
                    canonical = classify_category(str(item.get("key", "")), str(name_value))
                n = _summary_value_to_count(count_value_raw)
                if canonical is not None and n is not None:
                    counts[canonical] += n
                    return
            for key, val in item.items():
                canonical = classify_category(str(key), "")
                n = _summary_value_to_count(val)
                if canonical is not None and n is not None:
                    counts[canonical] += n
                elif isinstance(val, dict):
                    sub = _summary_category_counts(val)
                    for k, v in sub.items():
                        counts[k] += v
                elif isinstance(val, list) and not any(isinstance(x, (dict, list)) for x in val):
                    canonical = classify_category(str(key), "")
                    if canonical is not None:
                        counts[canonical] += len(val)
        elif isinstance(item, list):
            for entry in item:
                if isinstance(entry, str):
                    canonical = classify_category(entry, "")
                    if canonical is not None:
                        counts[canonical] += 1
                elif isinstance(entry, dict):
                    name_value, name_present = get_field(
                        entry, ["category", "name", "label", "type", "kind", "key", "id"]
                    )
                    count_raw, count_present = get_field(
                        entry, ["count", "poiCount", "poi_count", "n", "total", "value"]
                    )
                    if name_present:
                        canonical = classify_category(str(name_value), "")
                        n = _summary_value_to_count(count_raw) if count_present else 1
                        if canonical is not None and n is not None:
                            counts[canonical] += n
        elif isinstance(item, str):
            canonical = classify_category(item, "")
            if canonical is not None:
                counts[canonical] += 1

    consume(value)
    return {k: counts.get(k, 0) for k in REQUIRED_CATEGORIES}


def _summary_value_to_count(value: Any) -> int | None:
    n = count_value(value)
    if n is not None:
        return n
    if isinstance(value, dict):
        for key in ("count", "total", "poiCount", "poi_count", "n"):
            v, present = get_field(value, [key])
            if present:
                n = count_value(v)
                if n is not None:
                    return n
    if isinstance(value, list):
        return len(value)
    return None


def _flatten_profile_entries(value: Any, inherited_name: str | None = None) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    if isinstance(value, list):
        for item in value:
            if isinstance(item, str):
                entries.append({"name": item, "raw": item})
            elif isinstance(item, dict):
                entries.extend(_flatten_profile_entries(item, inherited_name))
        return entries
    if isinstance(value, dict):
        # Detect a single profile object.
        name, name_present = get_field(
            value, ["corridor", "corridorName", "corridor_name", "corridorId", "corridor_id", "roadName", "road_name", "road", "name", "label", "id"]
        )
        if name_present and name is not None:
            entry = dict(value)
            if inherited_name and "name" not in entry:
                entry["name"] = inherited_name
            entries.append(entry)
            return entries
        if inherited_name:
            # A category/corridor count map row.
            entries.append({"name": inherited_name, "count": value, "raw": value})
            if isinstance(value, dict):
                # Also expose nested fields (counts etc.).
                for k, v in value.items():
                    if k not in ("name", "count"):
                        entries[-1][str(k)] = v
            return entries
        for key, val in value.items():
            if isinstance(val, (dict, list)):
                entries.extend(_flatten_profile_entries(val, str(key)))
            elif isinstance(val, (int, float)) and not isinstance(val, bool):
                entries.append({"name": str(key), "count": val})
            elif isinstance(val, bool):
                entries.append({"name": str(key), "present": val})
            elif isinstance(val, str):
                entries.append({"name": str(key), "value": val})
    return entries


def _profile_entry_text(entry: dict[str, Any]) -> str:
    parts = []
    for key in ("name", "corridor", "corridorName", "corridor_name", "roadName", "road_name", "road", "label", "id", "aliases", "alias", "description"):
        if key in entry:
            parts.append(_flatten_text(entry[key]))
    if not any(parts):
        parts.append(_flatten_text({k: v for k, v in entry.items() if k not in ("raw",)}))
    return " ".join(parts)


def _profile_entry_count(entry: dict[str, Any]) -> int | None:
    for key in ("poiCount", "poi_count", "poisCount", "pois_count", "count", "total", "n"):
        if key in entry:
            n = count_value(entry[key])
            if n is not None:
                return n
    for key in ("pois", "poiIds", "poi_ids", "poiList"):
        if key in entry and isinstance(entry[key], (list, tuple)):
            return len(entry[key])
    return None


def _corridor_alias_match(norm_text: str, corridor: str) -> bool:
    """Match aliases in normalized text with one specificity guard.

    The north section of 湖陵二路 is separately required as "孝贤大道"; a
    profile named only "湖陵二路北段" / "spine_2021" must not falsely satisfy
    the separate "湖陵二路" corridor, while a combined entry such as
    "观鱼大街 / 北环路" may cover both named corridors.
    """
    aliases = CORRIDOR_ALIASES[corridor]
    if corridor == "湖陵二路":
        north_only = any(token in norm_text for token in ("孝贤", "北段", "xiaoxian", "spine", "huling2north"))
        has_south = "南段" in norm_text or "huling2south" in norm_text
        if north_only and not has_south:
            return False
    return any(norm_corridor_text(alias) in norm_text for alias in aliases)


def _profile_covers(entry: dict[str, Any], corridor: str) -> bool:
    """True when a profile entry covers this corridor (name/alias match)."""
    name_text = ""
    for key in ("name", "corridor", "corridorName", "corridor_name", "roadName", "road_name", "road", "label", "id"):
        if isinstance(entry.get(key), str):
            name_text += " " + entry[key]
    norm_name = norm_corridor_text(name_text)
    if norm_name and _corridor_alias_match(norm_name, corridor):
        return True
    # Fallback: scan all scalar string/list values in the entry (aliases,
    # notes, nested calibration structs).
    full_text = norm_corridor_text(_profile_entry_text(entry))
    return bool(full_text) and _corridor_alias_match(full_text, corridor)


def build_corridor_coverage(
    records: Sequence[dict[str, Any]] | None,
    profile_entries: Sequence[dict[str, Any]],
) -> dict[str, Any]:
    poi_counts: Counter[str] = Counter()
    if records:
        for rec in records:
            canonical = canonical_corridor(rec.get("corridor_raw"))
            if canonical is not None:
                poi_counts[canonical] += 1

    profile_covered: dict[str, bool] = {}
    profile_details: dict[str, dict[str, Any]] = {}
    for corridor in REQUIRED_CORRIDORS:
        matched_entries = [entry for entry in profile_entries if _profile_covers(entry, corridor)]
        positive_entries = []
        for entry in matched_entries:
            n = _profile_entry_count(entry)
            if n is None or n > 0:
                positive_entries.append(entry)
        covered = len(positive_entries) > 0
        profile_covered[corridor] = covered
        names = []
        counts = []
        for entry in matched_entries[:6]:
            names.append(
                str(
                    entry.get("name")
                    or entry.get("corridor")
                    or entry.get("corridorName")
                    or entry.get("roadName")
                    or entry.get("road")
                    or entry.get("id")
                    or "<entry>"
                )
            )
            counts.append(_profile_entry_count(entry))
        profile_details[corridor] = {
            "covered": covered,
            "matched_profile_count": len(matched_entries),
            "matched_profile_names": names,
            "matched_profile_counts": counts,
        }

    poi_covered = {corridor: poi_counts.get(corridor, 0) > 0 for corridor in REQUIRED_CORRIDORS}
    return {
        "required_corridors": list(REQUIRED_CORRIDORS),
        "profile_sources_count": len(profile_entries),
        "profile_covered": profile_covered,
        "profile_details": profile_details,
        "profile_missing": [c for c in REQUIRED_CORRIDORS if not profile_covered[c]],
        "poi_counts": {c: poi_counts.get(c, 0) for c in REQUIRED_CORRIDORS},
        "poi_covered": poi_covered,
        "poi_missing": [c for c in REQUIRED_CORRIDORS if not poi_covered[c]],
    }


# --------------------------------------------------------------------------- #
# Station parsing / spatial distribution
# --------------------------------------------------------------------------- #


def extract_station_list(doc: Any) -> tuple[list[Any], str | None]:
    if isinstance(doc, list):
        return doc, "$"
    if not isinstance(doc, dict):
        return [], None
    for key in ("stations", "stationList", "station_list", "items", "records", "data", "results"):
        value, present = get_field(doc, [key])
        if present:
            if isinstance(value, list):
                return value, key
            if isinstance(value, dict):
                nested, _ = extract_station_list(value)
                if nested:
                    return nested, key
    if isinstance(doc.get("features"), list):
        return doc["features"], "features"
    # Root object keyed by sid.
    if doc and all(isinstance(v, dict) for v in doc.values()):
        out: list[dict[str, Any]] = []
        for key, val in doc.items():
            if not isinstance(val, dict):
                continue
            rec = dict(val)
            if not any(k in rec for k in ("sid", "stationId", "station_id", "id", "ID")):
                rec["sid"] = key
            out.append(rec)
        if out:
            return out, "sid_map"
    if any(k in doc for k in ("sid", "stationId", "station_id")):
        return [doc], "single_object"
    return [], None


def extract_bounds_union(bounds: dict[str, float] | None) -> bool:
    return bounds is not None and all(
        math.isfinite(bounds[k]) for k in ("min_x", "max_x", "min_z", "max_z")
    )


def audit_station_distribution(
    records: Sequence[dict[str, Any]],
    *,
    core_bounds: dict[str, float] | None,
    urban_bounds: dict[str, float] | None,
) -> dict[str, Any]:
    valid = [
        rec
        for rec in records
        if rec.get("x") is not None
        and rec.get("z") is not None
        and math.isfinite(float(rec["x"]))
        and math.isfinite(float(rec["z"]))
    ]
    if not valid:
        return {
            "valid_coordinate_count": 0,
            "inside_core_count": 0,
            "occupied_cells": 0,
            "total_cells": 64,
            "grid": {"rows": 8, "cols": 8},
            "distribution_ok": False,
            "reasons": ["no valid station coordinates"],
        }
    xs = [float(r["x"]) for r in valid]
    zs = [float(r["z"]) for r in valid]
    lons = [float(r["lon"]) for r in valid if r.get("lon") is not None and math.isfinite(float(r["lon"]))]
    lats = [float(r["lat"]) for r in valid if r.get("lat") is not None and math.isfinite(float(r["lat"]))]
    grid_bounds = core_bounds if extract_bounds_union(core_bounds) else urban_bounds
    rows = cols = 8
    cell_counts: Counter[tuple[int, int]] = Counter()
    inside = 0
    if grid_bounds:
        x0, x1 = grid_bounds["min_x"], grid_bounds["max_x"]
        z0, z1 = grid_bounds["min_z"], grid_bounds["max_z"]
        width = max(x1 - x0, 1e-9)
        height = max(z1 - z0, 1e-9)
        for x, z in zip(xs, zs):
            if x0 <= x <= x1 and z0 <= z <= z1:
                ix = min(cols - 1, max(0, int((x - x0) / width * cols)))
                iz = min(rows - 1, max(0, int((z - z0) / height * rows)))
                cell_counts[(ix, iz)] += 1
                inside += 1
    else:
        width = max(max(xs) - min(xs), 1e-9)
        height = max(max(zs) - min(zs), 1e-9)
        x0, z0 = min(xs), min(zs)
        for x, z in zip(xs, zs):
            ix = min(cols - 1, max(0, int((x - x0) / width * cols)))
            iz = min(rows - 1, max(0, int((z - z0) / height * rows)))
            cell_counts[(ix, iz)] += 1
            inside += 1

    occupied = len(cell_counts)
    total_cells = rows * cols
    grid_total = sum(cell_counts.values())
    max_share = max(cell_counts.values()) / grid_total if grid_total else 0.0
    if grid_total > 0:
        entropy = -sum((v / grid_total) * math.log(v / grid_total) for v in cell_counts.values())
        norm_entropy = entropy / math.log(total_cells)
    else:
        norm_entropy = 0.0

    span_x = max(xs) - min(xs)
    span_z = max(zs) - min(zs)
    span_x_ratio = span_x / (grid_bounds["max_x"] - grid_bounds["min_x"]) if grid_bounds else None
    span_z_ratio = span_z / (grid_bounds["max_z"] - grid_bounds["min_z"]) if grid_bounds else None
    inside_core_ratio = inside / len(valid) if valid else 0.0

    reasons: list[str] = []
    if occupied < 20:
        reasons.append(f"only {occupied}/64 grid cells occupied (need >=20)")
    if max_share > 0.25:
        reasons.append(f"max single-cell share {max_share:.3f} > 0.25")
    if norm_entropy < 0.60:
        reasons.append(f"normalized cell entropy {norm_entropy:.3f} < 0.60")
    if inside_core_ratio < 0.50:
        reasons.append(f"only {inside_core_ratio*100:.1f}% of stations fall inside core bounds (need >=50%)")
    if span_x_ratio is not None and span_x_ratio < 0.70:
        reasons.append(f"bbox x-span {span_x_ratio*100:.1f}% of core width (need >=70%)")
    if span_z_ratio is not None and span_z_ratio < 0.70:
        reasons.append(f"bbox z-span {span_z_ratio*100:.1f}% of core height (need >=70%)")

    top_cells = [
        {"col": ix, "row": iz, "count": count}
        for (ix, iz), count in cell_counts.most_common(8)
    ]
    road_counts = Counter(
        rec.get("roadName") for rec in records if isinstance(rec.get("roadName"), str) and rec["roadName"].strip()
    )
    corridor_counts: Counter[str] = Counter()
    for rec in records:
        canonical = canonical_corridor(rec.get("roadName"))
        if canonical is not None:
            corridor_counts[canonical] += 1

    return {
        "valid_coordinate_count": len(valid),
        "inside_core_count": inside,
        "inside_core_ratio": round(inside_core_ratio, 4),
        "grid": {
            "rows": rows,
            "cols": cols,
            "bounds_local": grid_bounds,
            "total_cells": total_cells,
            "occupied_cells": occupied,
            "coverage_pct": round(100.0 * occupied / total_cells, 2),
            "max_cell_share": round(max_share, 4),
            "normalized_entropy": round(norm_entropy, 4),
            "top_cells": top_cells,
        },
        "bbox_local": {
            "min_x": round(min(xs), 3),
            "max_x": round(max(xs), 3),
            "min_z": round(min(zs), 3),
            "max_z": round(max(zs), 3),
            "span_x_m": round(span_x, 3),
            "span_z_m": round(span_z, 3),
            "span_x_core_ratio": round(span_x_ratio, 4) if span_x_ratio is not None else None,
            "span_z_core_ratio": round(span_z_ratio, 4) if span_z_ratio is not None else None,
        },
        "bbox_wgs84": {
            "min_lon": round(min(lons), 7) if lons else None,
            "max_lon": round(max(lons), 7) if lons else None,
            "min_lat": round(min(lats), 7) if lats else None,
            "max_lat": round(max(lats), 7) if lats else None,
            "span_lon_deg": round(max(lons) - min(lons), 7) if lons else None,
            "span_lat_deg": round(max(lats) - min(lats), 7) if lats else None,
        },
        "road_name_histogram_top15": road_counts.most_common(15),
        "corridor_counts": {c: corridor_counts.get(c, 0) for c in REQUIRED_CORRIDORS},
        "occupied_cells": occupied,
        "total_cells": total_cells,
        "distribution_ok": not reasons,
        "reasons": reasons,
    }


# --------------------------------------------------------------------------- #
# Local street-view index + freshness
# --------------------------------------------------------------------------- #


def _standardize_index_record(item: Any, proj: Projection, map_key: str | None = None) -> dict[str, Any] | None:
    if not isinstance(item, dict):
        return None
    sid_val = item.get("sid", item.get("ID", item.get("stationId", item.get("station_id", map_key))))
    if sid_val is None:
        return None
    sid = str(sid_val).strip()
    if not sid:
        return None

    x: float | None = None
    z: float | None = None
    for kx, kz in (("local_x", "local_z"), ("localX", "localZ"), ("x", "z"), ("x_east", "z_south")):
        vx = item.get(kx)
        vz = item.get(kz)
        if is_number(vx) and is_number(vz) and math.isfinite(float(vx)) and math.isfinite(float(vz)):
            x, z = float(vx), float(vz)
            break
    if x is None or z is None:
        # latest_yutai_stations: bd09mc_x / bd09mc_y are metres.
        mx = item.get("bd09mc_x")
        my = item.get("bd09mc_y")
        if is_number(mx) and is_number(my) and math.isfinite(float(mx)) and math.isfinite(float(my)):
            x, z = bd09mc_to_local(proj, float(mx), float(my))
        else:
            # Raw sdata: X/Y are centimetres.
            rx = item.get("X")
            ry = item.get("Y")
            if is_number(rx) and is_number(ry) and math.isfinite(float(rx)) and math.isfinite(float(ry)):
                x, z = bd09mc_to_local(proj, float(rx) / 100.0, float(ry) / 100.0)
    if x is None or z is None:
        lon = item.get("lon", item.get("lng"))
        lat = item.get("lat")
        if is_number(lon) and is_number(lat) and math.isfinite(float(lon)) and math.isfinite(float(lat)):
            x, z = proj.to_local(float(lon), float(lat))

    date_exact = ""
    date_val = item.get("latest_date_exact", item.get("Date", item.get("captureDate", item.get("capture_date", item.get("date")))))
    if date_val is not None:
        parsed = normalize_capture_date(date_val)
        if parsed:
            date_exact = parsed
        else:
            text = str(date_val).strip()
            if re.fullmatch(r"\d{8}", text):
                date_exact = text
            elif re.fullmatch(r"\d{6}", text):
                date_exact = text + "00"
    ym_val = item.get("latest_date", item.get("Time"))
    date_ym = str(ym_val).strip() if ym_val is not None else ""
    if not re.fullmatch(r"\d{6}", date_ym):
        date_ym = date_exact[:6] if re.fullmatch(r"\d{8}", date_exact) else ""
    if not date_ym and date_exact:
        date_ym = date_exact[:6]
    if not date_exact and date_ym and re.fullmatch(r"\d{6}", date_ym):
        date_exact = date_ym + "00"

    timeline_yms: list[str] = []
    tl = item.get("TimeLine")
    if isinstance(tl, list):
        for entry in tl:
            if isinstance(entry, dict) and entry.get("TimeLine"):
                text = str(entry["TimeLine"]).strip()
                if re.fullmatch(r"\d{6}", text):
                    timeline_yms.append(text)
    all_tl = item.get("all_timeline_dates")
    if isinstance(all_tl, list):
        for entry in all_tl:
            text = str(entry).strip()
            if re.fullmatch(r"\d{6}", text):
                timeline_yms.append(text)
    if date_ym and re.fullmatch(r"\d{6}", date_ym):
        timeline_yms.append(date_ym)
    max_timeline_ym = max(timeline_yms) if timeline_yms else ""
    if max_timeline_ym and date_ym and max_timeline_ym > date_ym:
        date_ym = max_timeline_ym

    road = ""
    for key in ("road_name", "roadName", "Rname", "RoadName", "road", "street"):
        val = item.get(key)
        if isinstance(val, str) and val.strip():
            road = val.strip()
            break

    # Auxiliary dictionaries such as seed_sids.json map sid -> {qs_hits}
    # without any capture date or coordinates; they are not station indexes.
    if not date_exact and not date_ym and x is None and z is None:
        return None

    return {
        "sid": sid,
        "x": x,
        "z": z,
        "date_exact": date_exact,
        "date_ym": date_ym,
        "road": road,
        "max_timeline_ym": max_timeline_ym,
        "all_timeline_dates": sorted(set(timeline_yms)),
    }


def _process_index_doc(doc: Any, path: Path, proj: Projection, out: list[dict[str, Any]]) -> int:
    before = len(out)

    def consume_item(item: Any, map_key: str | None = None) -> None:
        rec = _standardize_index_record(item, proj, map_key)
        if rec is not None:
            rec["source"] = str(path)
            out.append(rec)

    if isinstance(doc, list):
        for item in doc:
            consume_item(item)
    elif isinstance(doc, dict):
        if "content" in doc:
            content = doc["content"]
            if isinstance(content, list):
                for item in content:
                    consume_item(item)
            elif isinstance(content, dict):
                consume_item(content)
        else:
            handled = False
            for key in ("stations", "stationList", "items", "records", "data", "results"):
                val = doc.get(key)
                if isinstance(val, list):
                    for item in val:
                        consume_item(item)
                    handled = True
                    break
                if isinstance(val, dict):
                    for k, v in val.items():
                        consume_item(v, str(k))
                    handled = True
                    break
            if not handled:
                if any(k in doc for k in ("sid", "ID", "stationId")):
                    consume_item(doc)
                elif doc and all(isinstance(v, dict) for v in doc.values()):
                    for key, val in doc.items():
                        consume_item(val, str(key))
    return len(out) - before


def load_local_station_index(
    *,
    proj: Projection,
    explicit_paths: Sequence[str],
    pipeline_dir: Path,
) -> dict[str, Any]:
    candidate_paths: list[Path] = []
    for explicit in explicit_paths:
        candidate_paths.append(Path(explicit).expanduser())
    for default in (
        Path("/tmp/yutai-sv-freshness/latest_yutai_stations.json"),
        Path("/tmp/yutai-sv-freshness/seed_sids.json"),
        Path("/tmp/yutai-sv-freshness/seen_sids.json"),
        Path("/tmp/yutai-sv-cache/stations-latest-sdata.json"),
        Path("/tmp/yutai-sv-cache/stations-extra.json"),
        Path("/tmp/yutai-sv-probe/sdata_all.json"),
    ):
        candidate_paths.append(default)
    if pipeline_dir.exists():
        try:
            for p in sorted(pipeline_dir.rglob("*.json")):
                candidate_paths.append(p)
        except OSError:
            pass

    seen: set[Path] = set()
    unique_paths: list[Path] = []
    for p in candidate_paths:
        try:
            resolved = p.resolve()
        except OSError:
            resolved = p
        if resolved in seen:
            continue
        seen.add(resolved)
        if resolved.is_file():
            unique_paths.append(resolved)

    records: list[dict[str, Any]] = []
    sources: list[dict[str, Any]] = []
    scan_errors: list[str] = []
    pipeline_json_scanned = 0
    for path in unique_paths:
        try:
            if path.stat().st_size > 25 * 1024 * 1024:
                scan_errors.append(f"skipped large index file {path}")
                continue
            doc = load_json_file(path)
            added = _process_index_doc(doc, path, proj, records)
            if added:
                sources.append({"path": str(path), "records": added})
            if pipeline_dir.exists():
                try:
                    path.relative_to(pipeline_dir.resolve())
                    pipeline_json_scanned += 1
                except ValueError:
                    pass
        except Exception as exc:
            scan_errors.append(f"{path}: {exc}")

    # Prefer records with coordinates and newest date per sid.
    by_sid: dict[str, dict[str, Any]] = {}
    for rec in records:
        sid = rec["sid"]
        prev = by_sid.get(sid)
        if prev is None:
            by_sid[sid] = rec
            continue
        new_key = (rec.get("date_exact") or "", rec.get("date_ym") or "")
        old_key = (prev.get("date_exact") or "", prev.get("date_ym") or "")
        if new_key >= old_key:
            by_sid[sid] = rec

    known_2021: list[dict[str, Any]] = []
    seen_2021_sids: set[str] = set()
    for rec in records:
        ym = rec.get("date_ym") or (rec.get("date_exact") or "")[:6]
        if ym >= "202107" and rec.get("x") is not None and rec.get("z") is not None:
            if rec["sid"] in seen_2021_sids:
                continue
            if math.isfinite(float(rec["x"])) and math.isfinite(float(rec["z"])):
                known_2021.append(rec)
                seen_2021_sids.add(rec["sid"])

    date_hist = Counter(rec.get("date_exact") or "<unknown>" for rec in by_sid.values())
    ym_hist = Counter((rec.get("date_exact") or "")[:6] or "<unknown>" for rec in by_sid.values())
    return {
        "sources": sources,
        "scan_errors": scan_errors,
        "pipeline_json_scanned": pipeline_json_scanned,
        "total_records": len(records),
        "unique_sids": len(by_sid),
        "latest_index_date_histogram": dict(sorted(date_hist.items(), reverse=True)),
        "latest_index_ym_histogram": dict(sorted(ym_hist.items(), reverse=True)),
        "known_2021_count": len(known_2021),
        "known_2021_points": known_2021,
        "by_sid": by_sid,
    }


def load_road_freshness() -> dict[str, Any]:
    if not ROAD_FRESHNESS_PATH.exists():
        return {}
    try:
        doc = load_json_file(ROAD_FRESHNESS_PATH)
        return doc if isinstance(doc, dict) else {}
    except Exception:
        return {}


def load_raw_sdata_for_sid(sid: str) -> dict[str, Any] | None:
    if not sid:
        return None
    for base in FRESHNESS_SDATA_DIRS:
        p = base / f"{sid}.json"
        if not p.is_file():
            continue
        try:
            doc = load_json_file(p)
        except Exception:
            continue
        if isinstance(doc, dict) and "content" in doc:
            content = doc["content"]
            if isinstance(content, list) and content and isinstance(content[0], dict):
                return content[0]
            if isinstance(content, dict):
                return content
        if isinstance(doc, dict):
            return doc
    return None


def _timeline_max_ym(raw: dict[str, Any]) -> tuple[str, str | None]:
    own_ym = str(raw.get("Time") or str(raw.get("Date") or "")[:6] or "").strip()
    best_ym = own_ym
    best_id = str(raw.get("ID") or "").strip() or None
    if re.fullmatch(r"\d{4}-\d{2}", own_ym):
        own_ym = own_ym.replace("-", "")
        best_ym = own_ym
    entries = raw.get("TimeLine")
    if isinstance(entries, list):
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            ym = str(entry.get("TimeLine") or entry.get("Year") or "").strip()
            if re.fullmatch(r"\d{4}-\d{2}", ym):
                ym = ym.replace("-", "")
            if not re.fullmatch(r"\d{6}", ym):
                continue
            entry_id = str(entry.get("ID") or "")
            if (ym, entry_id) > (best_ym, best_id or ""):
                best_ym = ym
                best_id = entry_id or best_id
    return best_ym, best_id


def nearest_2021(
    x: float,
    z: float,
    points: Sequence[dict[str, Any]],
) -> tuple[float | None, dict[str, Any] | None]:
    """Nearest point in an already corridor-filtered 2021 station list."""
    best_d: float | None = None
    best_rec: dict[str, Any] | None = None
    for rec in points:
        px = rec.get("x")
        pz = rec.get("z")
        if px is None or pz is None:
            continue
        d = math.hypot(float(x) - float(px), float(z) - float(pz))
        if best_d is None or d < best_d:
            best_d = d
            best_rec = rec
    return best_d, best_rec


def audit_freshness(
    station_records: Sequence[dict[str, Any]],
    *,
    index: dict[str, Any],
    road_freshness: dict[str, Any],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    valid_dates = [rec["captureDate"] for rec in station_records if rec.get("captureDate")]
    exact_hist = Counter(valid_dates)
    ym_hist = Counter(d[:6] for d in valid_dates)
    epoch_counts = Counter()
    for date in valid_dates:
        ym = date[:6]
        if ym >= "202107":
            epoch_counts["202107+"] += 1
        elif ym.startswith("2016"):
            epoch_counts["2016-03/04"] += 1
        elif ym.startswith("2019"):
            epoch_counts["2019-08"] += 1
        else:
            epoch_counts[ym] += 1

    known_points: list[dict[str, Any]] = index.get("known_2021_points") or []
    known_by_corridor: dict[str, list[dict[str, Any]]] = {}
    for point in known_points:
        canonical = canonical_corridor(point.get("road"))
        if canonical is not None:
            known_by_corridor.setdefault(canonical, []).append(point)
    by_sid: dict[str, dict[str, Any]] = index.get("by_sid") or {}

    # Preload raw sdata TimeLine blocks once per unique station sid.  File I/O
    # dominates runtime, so fan out over a small thread pool.
    unique_sids = sorted({rec.get("sid") for rec in station_records if rec.get("sid")})
    raw_sdata_by_sid: dict[str, dict[str, Any] | None] = {}
    if unique_sids:
        max_workers = min(16, max(1, len(unique_sids)))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            for sid, raw in zip(unique_sids, pool.map(load_raw_sdata_for_sid, unique_sids)):
                raw_sdata_by_sid[sid] = raw

    corridor_ranges: dict[str, dict[str, Any]] = {}
    raw_corr = road_freshness.get("corridors_202107") if isinstance(road_freshness, dict) else None
    if isinstance(raw_corr, dict):
        for road, details in raw_corr.items():
            canonical = canonical_corridor(road)
            if canonical is None or not isinstance(details, dict):
                continue
            xr = details.get("x_range")
            zr = details.get("z_range")
            if isinstance(xr, list) and len(xr) == 2 and isinstance(zr, list) and len(zr) == 2:
                corridor_ranges.setdefault(canonical, []).append(
                    {
                        "x_min": float(xr[0]),
                        "x_max": float(xr[1]),
                        "z_min": float(zr[0]),
                        "z_max": float(zr[1]),
                        "spots": details.get("spots"),
                        "source": "road_freshness.json",
                    }
                )

    box_report: dict[str, dict[str, Any]] = {}
    for box_def in CORE_2021_BOXES:
        box = box_def["box"]
        corridor = box_def["corridor"]
        matching = [
            rec
            for rec in station_records
            if rec.get("x") is not None
            and rec.get("z") is not None
            and math.isfinite(float(rec["x"]))
            and math.isfinite(float(rec["z"]))
            and box[0] <= float(rec["x"]) <= box[1]
            and box[2] <= float(rec["z"]) <= box[3]
        ]
        dates = [rec.get("captureDate") or "" for rec in matching]
        box_report[box_def["label"]] = {
            "corridor": corridor,
            "box": list(box),
            "total": len(matching),
            "202107_plus": sum(1 for d in dates if d[:6] >= "202107"),
            "pre_202107": sum(1 for d in dates if d and d[:6] < "202107"),
            "missing_date": sum(1 for d in dates if not d),
        }

    violations: dict[int, dict[str, Any]] = {}
    sdata_checked = 0
    sdata_missing = 0

    def add_reason(rec: dict[str, Any], reason: str, **extra: Any) -> None:
        idx = rec["index"]
        item = violations.setdefault(
            idx,
            {
                "index": idx,
                "sid": rec.get("sid"),
                "captureDate": rec.get("captureDate"),
                "roadName": rec.get("roadName"),
                "x": round(float(rec["x"]), 3) if rec.get("x") is not None and math.isfinite(float(rec["x"])) else None,
                "z": round(float(rec["z"]), 3) if rec.get("z") is not None and math.isfinite(float(rec["z"])) else None,
                "reasons": [],
            },
        )
        if reason not in item["reasons"]:
            item["reasons"].append(reason)
        if extra:
            item.setdefault("evidence", {}).update(extra)

    for rec in station_records:
        date = rec.get("captureDate")
        if not date:
            continue
        ym = date[:6]
        is_pre_2021 = ym < "202107"
        x = rec.get("x")
        z = rec.get("z")
        finite_xz = x is not None and z is not None and math.isfinite(float(x)) and math.isfinite(float(z))
        sid = rec.get("sid") or ""

        # 1) Same sid known newer in a local latest-per-spot index.
        if sid and sid in by_sid:
            known = by_sid[sid]
            known_date = known.get("date_exact") or ""
            known_ym = known.get("date_ym") or known_date[:6]
            if known_date and date < known_date:
                add_reason(
                    rec,
                    "stale_sid_vs_latest_index",
                    index_captureDate=known_date,
                    index_date_ym=known_ym,
                    index_source=known.get("source"),
                )
            elif known_ym and ym < known_ym:
                add_reason(
                    rec,
                    "stale_sid_vs_latest_index",
                    index_captureDate=known_date,
                    index_date_ym=known_ym,
                    index_source=known.get("source"),
                )

        corridor = canonical_corridor(rec.get("roadName"))

        # 2) Same physical spot on the same corridor: a 2021-07+ latest
        #    station exists within 12 m.  Cross-street stations at nearby
        #    intersections are handled by rule 3 only when their own corridor
        #    has verified 2021 coverage there, avoiding false positives on
        #    legitimate 2016 side-street stations (e.g. 湖凌四路).
        nearest_dist: float | None = None
        nearest_rec: dict[str, Any] | None = None
        if is_pre_2021 and finite_xz and corridor is not None:
            nearest_dist, nearest_rec = nearest_2021(
                float(x), float(z), known_by_corridor.get(corridor, [])
            )
            if nearest_dist is not None and nearest_dist <= 12.0:
                add_reason(
                    rec,
                    "nearby_2021_capture_known_same_corridor",
                    nearest_2021_distance_m=round(nearest_dist, 2),
                    nearest_2021_sid=nearest_rec.get("sid") if nearest_rec else None,
                    nearest_2021_date=nearest_rec.get("date_exact") if nearest_rec else None,
                    nearest_2021_road=nearest_rec.get("road") if nearest_rec else None,
                )

        # 3) Station lies on a core corridor whose verified 2021 coverage
        #    spans this position, yet it uses an older capture.  Prefer the
        #    exact 2021 station coordinate ranges from road_freshness.json;
        #    fall back to the corridor selection boxes when that cache is not
        #    available.
        if is_pre_2021 and finite_xz and corridor is not None:
            ranges = corridor_ranges.get(corridor, [])
            if ranges:
                for rng in ranges:
                    margin = 8.0
                    if (
                        rng["x_min"] - margin <= float(x) <= rng["x_max"] + margin
                        and rng["z_min"] - margin <= float(z) <= rng["z_max"] + margin
                    ):
                        add_reason(
                            rec,
                            "pre_202107_in_known_2021_corridor_range",
                            corridor=corridor,
                            range=rng,
                        )
            else:
                for box_def in CORE_2021_BOXES:
                    if box_def["corridor"] != corridor:
                        continue
                    bx = box_def["box"]
                    if bx[0] <= float(x) <= bx[1] and bx[2] <= float(z) <= bx[3]:
                        add_reason(
                            rec,
                            "pre_202107_in_2021_core_corridor_box",
                            corridor=corridor,
                            corridor_label=box_def["label"],
                        )

        # 4) Raw sdata.TimeLine / Date maximum rule for this station's sid.
        if sid:
            raw = raw_sdata_by_sid.get(sid)
            if raw is None:
                sdata_missing += 1
            else:
                sdata_checked += 1
                max_ym, newest_id = _timeline_max_ym(raw)
                own_date = normalize_capture_date(raw.get("Date")) or ""
                if max_ym and ym < max_ym:
                    add_reason(
                        rec,
                        "sdata_timeline_newer",
                        sdata_timeline_max_ym=max_ym,
                        sdata_newest_id=newest_id,
                        sdata_own_date=own_date or None,
                    )
                elif own_date and date < own_date:
                    add_reason(
                        rec,
                        "sdata_date_newer",
                        sdata_own_date=own_date,
                        sdata_timeline_max_ym=max_ym or None,
                    )

    violation_list = sorted(violations.values(), key=lambda v: v["index"])
    report: dict[str, Any] = {
        "capture_date_histogram": dict(sorted(exact_hist.items(), reverse=True)),
        "capture_date_ym_histogram": dict(sorted(ym_hist.items(), reverse=True)),
        "epoch_counts": dict(epoch_counts),
        "newest_capture_date": max(valid_dates) if valid_dates else None,
        "oldest_capture_date": min(valid_dates) if valid_dates else None,
        "count_202107_plus": sum(1 for d in valid_dates if d[:6] >= "202107"),
        "count_2016": sum(1 for d in valid_dates if d.startswith("2016")),
        "count_pre_202107": sum(1 for d in valid_dates if d[:6] < "202107"),
        "missing_capture_date_count": len(station_records) - len(valid_dates),
        "local_index": {
            "sources": index.get("sources", []),
            "scan_errors": index.get("scan_errors", []),
            "pipeline_json_scanned": index.get("pipeline_json_scanned", 0),
            "total_records": index.get("total_records", 0),
            "unique_sids": index.get("unique_sids", 0),
            "known_2021_count": index.get("known_2021_count", 0),
            "latest_index_date_histogram": index.get("latest_index_date_histogram", {}),
            "latest_index_ym_histogram": index.get("latest_index_ym_histogram", {}),
            "road_freshness_loaded": bool(corridor_ranges),
            "road_freshness_corridors_202107": corridor_ranges,
        },
        "core_2021_corridor_coverage": box_report,
        "sdata_checked_count": sdata_checked,
        "sdata_missing_count": sdata_missing,
        "violation_count": len(violation_list),
        "violations": sample_list(violation_list, 50),
        "violations_truncated": max(0, len(violation_list) - 50),
        "gate_pass": len(violation_list) == 0,
    }
    return report, violation_list


# --------------------------------------------------------------------------- #
# Main verification
# --------------------------------------------------------------------------- #


def build_report(args: argparse.Namespace) -> tuple[dict[str, Any], int]:
    gates: list[dict[str, Any]] = []
    warnings: list[str] = []
    report: dict[str, Any] = {
        "schema": SCHEMA,
        "generated_at": _dt.datetime.now(_dt.timezone.utc).isoformat(),
        "ok": False,
        "allow_missing": bool(args.allow_missing),
        "paths": {},
        "projection": {},
        "coordinate_audit": {},
        "streetscape": {},
        "streetview_stations": {},
        "freshness": {},
        "gates": gates,
        "warnings": warnings,
        "failures": [],
    }

    # ---------------- Projection / IR ----------------
    region_path = Path(args.region).expanduser()
    if not region_path.is_file():
        raise RuntimeError(f"region config not found: {region_path}")
    with region_path.open("rb") as fh:
        region = tomllib.load(fh)
    origin_region = region.get("origin_wgs84") or {}
    if not is_finite_number(origin_region.get("lon")) or not is_finite_number(origin_region.get("lat")):
        raise RuntimeError(f"invalid origin_wgs84 in {region_path}")
    ir_path = resolve_ir_path(args.ir)
    if ir_path is None:
        raise RuntimeError(
            "City IR not found; looked in: " + ", ".join(str(p) for p in DEFAULT_IR_CANDIDATES)
        )
    ctx = load_ir_context(ir_path, region)
    proj: Projection = ctx["proj"]
    header = ctx["header"]
    ir_origin = header.get("origin_wgs84", {}) if isinstance(header, dict) else {}
    ir_projection = header.get("projection", {}) if isinstance(header, dict) else {}

    report["paths"] = {
        "region_toml": str(region_path),
        "ir": str(ir_path),
        "summary_json": str(Path(args.summary).expanduser()),
        "ts": str(Path(args.ts).expanduser()),
        "streetview_stations": str(Path(args.stations).expanduser()),
    }

    # Region/IR origin & projection consistency.
    projection_issues: list[str] = []
    ir_lon = ir_origin.get("lon") if isinstance(ir_origin, dict) else None
    ir_lat = ir_origin.get("lat") if isinstance(ir_origin, dict) else None
    if not is_finite_number(ir_lon) or not is_finite_number(ir_lat):
        projection_issues.append("IR header origin_wgs84 missing or non-finite")
        ir_delta_m = None
    else:
        dx, dz = proj.to_local(float(ir_lon), float(ir_lat))
        ir_delta_m = math.hypot(dx, dz)
        if ir_delta_m > ORIGIN_CONSISTENCY_TOLERANCE_M:
            projection_issues.append(
                f"IR origin ({ir_lon}, {ir_lat}) differs from config origin by {ir_delta_m:.3f} m"
            )
    if isinstance(ir_projection, dict):
        method = str(ir_projection.get("method", "")).lower()
        datum = str(ir_projection.get("datum", "")).upper()
        units = str(ir_projection.get("units", "")).lower()
        if method != "aeqd":
            projection_issues.append(f"IR projection.method={method!r} (expected 'aeqd')")
        if "WGS" not in datum:
            projection_issues.append(f"IR projection.datum={datum!r} (expected WGS84)")
        if units != "m":
            projection_issues.append(f"IR projection.units={units!r} (expected 'm')")
        for label, val in (("lon_0", ir_projection.get("lon_0")), ("lat_0", ir_projection.get("lat_0"))):
            if val is not None and is_number(val):
                delta = math.hypot(*proj.to_local(float(val), float(ctx["region_origin"]["lat"]))) if label == "lon_0" else math.hypot(*proj.to_local(float(ctx["region_origin"]["lon"]), float(val)))
                if delta > ORIGIN_CONSISTENCY_TOLERANCE_M:
                    projection_issues.append(f"IR projection.{label}={val} differs from config by {delta:.3f} m")
            else:
                projection_issues.append(f"IR projection.{label} missing")
    else:
        projection_issues.append("IR header projection block missing")

    origin_roundtrip = proj.to_local(float(ctx["region_origin"]["lon"]), float(ctx["region_origin"]["lat"]))
    inv_origin = proj.to_wgs84(0.0, 0.0)
    roundtrip_error_m = math.hypot(
        proj.to_local(inv_origin[0], inv_origin[1])[0],
        proj.to_local(inv_origin[0], inv_origin[1])[1],
    )

    pipeline_scan = scan_pipeline_projection(PIPELINE_DIR, proj)
    bad_pipeline_decls = [
        d for d in pipeline_scan["origin_declarations"] if not d["matches"]
    ] + [p for p in pipeline_scan["proj_strings"] if not p["matches"]]
    if pipeline_scan["parse_warnings"]:
        warnings.extend(pipeline_scan["parse_warnings"])

    report["projection"] = {
        "config_origin_wgs84": {
            "lon": float(ctx["region_origin"]["lon"]),
            "lat": float(ctx["region_origin"]["lat"]),
            "name": ctx["region_origin"].get("name"),
        },
        "ir_origin_wgs84": ir_origin,
        "ir_origin_delta_m": round(ir_delta_m, 6) if ir_delta_m is not None else None,
        "ir_projection": ir_projection,
        "ir_coordinate_system": header.get("coordinate_system") if isinstance(header, dict) else None,
        "method": proj.method,
        "proj4": proj.proj4,
        "axes": {"x": "east", "z": "south", "y": "up"},
        "origin_local_roundtrip_m": [round(origin_roundtrip[0], 9), round(origin_roundtrip[1], 9)],
        "inverse_roundtrip_error_m": round(roundtrip_error_m, 9),
        "urban_bounds_local": ctx["horizon_bounds"],
        "core_bounds_local": ctx["core_bounds"],
        "pipeline_scan": pipeline_scan,
        "issues": projection_issues,
    }

    add_gate(
        gates,
        "projection.origin_ir_region",
        "Region config and City IR origin/projection match",
        passed=not projection_issues,
        message=(
            "origin and AEQD projection match"
            if not projection_issues
            else "; ".join(projection_issues)
        ),
        details={
            "region_origin": report["projection"]["config_origin_wgs84"],
            "ir_origin": ir_origin,
            "ir_origin_delta_m": report["projection"]["ir_origin_delta_m"],
            "ir_projection": ir_projection,
            "proj4": proj.proj4,
        },
    )

    pipeline_decl_count = len(pipeline_scan["origin_declarations"]) + len(pipeline_scan["proj_strings"])
    if bad_pipeline_decls:
        pipeline_msg = (
            f"{len(bad_pipeline_decls)} tools/osm-pipeline projection/origin declaration(s) "
            "disagree with config/region.toml"
        )
    elif pipeline_decl_count:
        pipeline_msg = (
            f"{pipeline_decl_count} tools/osm-pipeline projection/origin declaration(s) match config"
        )
    else:
        pipeline_msg = "no explicit origin/projection constants found under tools/osm-pipeline (checked)"
    add_gate(
        gates,
        "projection.pipeline_consistency",
        "tools/osm-pipeline projection/origin declarations match",
        passed=not bad_pipeline_decls,
        message=pipeline_msg,
        details={
            "files_scanned": pipeline_scan["files_scanned"],
            "origin_declarations": pipeline_scan["origin_declarations"],
            "proj_strings": pipeline_scan["proj_strings"],
            "mismatches": sample_list(bad_pipeline_decls, 12),
        },
    )

    # ---------------- Local street-view index (for freshness) ----------------
    index = load_local_station_index(
        proj=proj,
        explicit_paths=args.station_index or [],
        pipeline_dir=STREETVIEW_PIPELINE_DIR,
    )
    road_freshness = load_road_freshness()

    # ---------------- Streetscape: summary + TS ----------------
    summary_path = Path(args.summary).expanduser()
    ts_path = Path(args.ts).expanduser()
    summary_exists = summary_path.is_file()
    summary_doc: Any = None
    summary_error: str | None = None
    if summary_exists:
        try:
            summary_doc = load_json_file(summary_path)
        except Exception as exc:
            summary_error = str(exc)
    add_gate(
        gates,
        "artifact.summary_json",
        "Summary JSON exists and is valid JSON",
        passed=summary_exists and summary_error is None,
        message=(
            f"missing: {summary_path}"
            if not summary_exists
            else (f"parse error: {summary_error}" if summary_error else f"loaded {summary_path}")
        ),
        skipped=(not summary_exists and bool(args.allow_missing)),
        details={"path": str(summary_path), "exists": summary_exists, "parse_error": summary_error},
    )

    ts_exists = ts_path.is_file()
    ts_text = ""
    ts_error: str | None = None
    if ts_exists:
        try:
            ts_text = ts_path.read_text(encoding="utf-8")
        except Exception as exc:
            ts_error = str(exc)
    ts_poi_export = bool(ts_text) and has_ts_export(ts_text, "YUTAI_REAL_POIS")
    ts_profile_export = bool(ts_text) and has_ts_export(ts_text, "YUTAI_CORRIDOR_PROFILES")
    ts_pois_parsed: Any = None
    ts_profiles_parsed: Any = None
    ts_parse_errors: list[str] = []
    if ts_text:
        for symbol, attr in (("YUTAI_REAL_POIS", "pois"), ("YUTAI_CORRIDOR_PROFILES", "profiles")):
            try:
                value = extract_ts_export_literal(ts_text, symbol)
                if attr == "pois":
                    ts_pois_parsed = value
                else:
                    ts_profiles_parsed = value
            except Exception as exc:
                ts_parse_errors.append(f"{symbol}: {exc}")

    add_gate(
        gates,
        "artifact.streetscape_ts",
        "src/data/yutaiRealStreetscape.ts exists",
        passed=ts_exists and ts_error is None,
        message=(
            f"missing: {ts_path}"
            if not ts_exists
            else (f"read error: {ts_error}" if ts_error else f"loaded {ts_path}")
        ),
        skipped=(not ts_exists and bool(args.allow_missing)),
        details={"path": str(ts_path), "exists": ts_exists, "read_error": ts_error},
    )

    exports_ok = ts_exists and ts_error is None and ts_poi_export and ts_profile_export
    if ts_exists and ts_error is None:
        missing_exports = [
            sym
            for sym, ok in (
                ("YUTAI_REAL_POIS", ts_poi_export),
                ("YUTAI_CORRIDOR_PROFILES", ts_profile_export),
            )
            if not ok
        ]
        add_gate(
            gates,
            "streetscape.ts_exports",
            "TS module exports YUTAI_REAL_POIS and YUTAI_CORRIDOR_PROFILES",
            passed=exports_ok,
            message=(
                "both exports present"
                if exports_ok
                else "missing export(s): " + ", ".join(missing_exports)
            ),
            details={
                "YUTAI_REAL_POIS": ts_poi_export,
                "YUTAI_CORRIDOR_PROFILES": ts_profile_export,
                "parsed_poi_array_count": len(ts_pois_parsed) if isinstance(ts_pois_parsed, list) else None,
                "parsed_corridor_profile_count": len(ts_profiles_parsed) if isinstance(ts_profiles_parsed, list) else None,
                "parse_errors": ts_parse_errors,
            },
        )
    else:
        add_gate(
            gates,
            "streetscape.ts_exports",
            "TS module exports YUTAI_REAL_POIS and YUTAI_CORRIDOR_PROFILES",
            passed=False,
            message="skipped because TS file is missing/unreadable",
            skipped=True,
        )
    if ts_parse_errors:
        warnings.extend(f"TS literal parse warning: {err}" for err in ts_parse_errors)

    # Extract POI list: summary first, then parsed TS array.
    summary_pois: list[Any] = []
    summary_poi_path: str | None = None
    if summary_doc is not None:
        summary_pois, summary_poi_path = extract_poi_list(summary_doc)
    ts_pois_list = ts_pois_parsed if isinstance(ts_pois_parsed, list) else []
    poi_source: str | None = None
    raw_pois: list[Any] = []
    if summary_pois:
        raw_pois = summary_pois
        poi_source = f"summary_json:{summary_poi_path}"
    elif ts_pois_list:
        raw_pois = ts_pois_list
        poi_source = "ts:YUTAI_REAL_POIS"
    elif summary_doc is not None and summary_poi_path is not None:
        raw_pois = []
        poi_source = f"summary_json:{summary_poi_path}(empty)"
    elif ts_pois_parsed is not None:
        raw_pois = []
        poi_source = "ts:YUTAI_REAL_POIS(empty)"

    poi_records = normalize_pois(raw_pois) if raw_pois else []

    # Cross-fill missing lon/lat when both summary and TS supply the same POI
    # (matched by name + rounded coordinates), never altering record count.
    if poi_records:
        other_pois: list[Any] = []
        if poi_source and poi_source.startswith("summary") and ts_pois_list:
            other_pois = ts_pois_list
        elif poi_source and poi_source.startswith("ts") and summary_pois:
            other_pois = summary_pois
        needs_companion_fields = any(
            rec.get("lon") is None or rec.get("lat") is None or not rec.get("corridor_raw")
            for rec in poi_records
        )
        other_records: list[dict[str, Any]] = []
        if other_pois and needs_companion_fields:
            other_records = normalize_pois(other_pois)
        if other_records:
            lookup = {duplicate_key(r): r for r in other_records}
            filled = 0
            for rec in poi_records:
                match = lookup.get(duplicate_key(rec))
                if match is None:
                    continue
                if rec["lon"] is None and match.get("lon") is not None:
                    rec["lon"] = match["lon"]
                    filled += 1
                if rec["lat"] is None and match.get("lat") is not None:
                    rec["lat"] = match["lat"]
                    filled += 1
                if not rec.get("corridor_raw") and match.get("corridor_raw"):
                    rec["corridor_raw"] = match["corridor_raw"]
            if filled:
                warnings.append(f"cross-filled {filled} missing lon/lat POI field(s) from the companion artifact")

    summary_reported_count, summary_count_candidates = (
        extract_summary_reported_count(summary_doc) if summary_doc is not None else (None, [])
    )
    if summary_pois and ts_pois_list and len(summary_pois) != len(ts_pois_list):
        warnings.append(
            f"summary POI array ({len(summary_pois)}) and TS YUTAI_REAL_POIS "
            f"({len(ts_pois_list)}) have different lengths; verifier uses {poi_source}"
        )
    allow_missing_records_skip = bool(args.allow_missing) and (not summary_exists or not ts_exists)
    both_streetscape_inputs_missing = (not summary_exists) and (not ts_exists)
    skip_poi_gates = allow_missing_records_skip or both_streetscape_inputs_missing
    if not raw_pois:
        # No records: still report summary aggregates when available.
        missing_inputs = [
            name
            for name, exists in (("summary JSON", summary_exists), ("TS module", ts_exists))
            if not exists
        ]
        if skip_poi_gates:
            if allow_missing_records_skip:
                skip_reason = (
                    "skipped: no POI array available yet (missing: "
                    + (", ".join(missing_inputs) or "artifact")
                    + "; --allow-missing)"
                )
            else:
                skip_reason = (
                    "skipped: summary JSON and TS module are missing "
                    "(their artifact gates failed)"
                )
            add_gate(
                gates,
                "streetscape.poi_records_available",
                "POI records available for verification",
                passed=False,
                message=skip_reason,
                skipped=True,
            )
        else:
            add_gate(
                gates,
                "streetscape.poi_records_available",
                "POI records available for verification",
                passed=False,
                message=(
                    "no POI array found in summary JSON or statically parsed from TS; "
                    "expected a `pois` array (need records for dedup/projection/category gates)"
                ),
            )
    else:
        add_gate(
            gates,
            "streetscape.poi_records_available",
            "POI records available for verification",
            passed=True,
            message=f"{len(raw_pois)} POI record(s) loaded from {poi_source}",
            details={"source": poi_source, "record_count": len(raw_pois)},
        )

    # Reported category / corridor aggregates from summary & TS.
    summary_cat_container = None
    summary_cat_path = None
    if summary_doc is not None:
        summary_cat_container, summary_cat_path = find_first_container(
            summary_doc,
            (
                "categoryCounts",
                "category_counts",
                "categories",
                "byCategory",
                "by_category",
                "categoryBreakdown",
                "category_breakdown",
                "categoryDistribution",
                "category_distribution",
                "poiCategories",
                "poi_categories",
                "categoryStats",
                "category_stats",
                "categorySummary",
                "category_summary",
            ),
        )
    summary_category_counts = (
        _summary_category_counts(summary_cat_container)
        if summary_cat_container is not None
        else {k: 0 for k in REQUIRED_CATEGORIES}
    )

    profile_entries: list[dict[str, Any]] = []
    profile_source_paths: list[str] = []
    summary_profile_container = None
    summary_profile_path = None
    if summary_doc is not None:
        summary_profile_container, summary_profile_path = find_first_container(
            summary_doc,
            (
                "corridorProfiles",
                "corridor_profiles",
                "YUTAI_CORRIDOR_PROFILES",
                "corridorCoverage",
                "corridor_coverage",
                "corridors",
                "corridorStats",
                "corridor_stats",
                "corridorSummary",
                "corridor_summary",
                "corridorMetrics",
                "corridor_metrics",
            ),
        )
        if summary_profile_container is not None:
            entries = _flatten_profile_entries(summary_profile_container)
            profile_entries.extend(entries)
            profile_source_paths.append(f"summary_json:{summary_profile_path}({len(entries)})")
    if ts_profiles_parsed is not None:
        entries = _flatten_profile_entries(ts_profiles_parsed)
        profile_entries.extend(entries)
        profile_source_paths.append(f"ts:YUTAI_CORRIDOR_PROFILES({len(entries)})")

    dedup_report = audit_poi_dedup(poi_records) if poi_records else {}
    if poi_records:
        deduped_count = dedup_report["deduped_count"]
        count_source = f"computed from {poi_source}"
    else:
        deduped_count = summary_reported_count
        count_source = "summary aggregate" if summary_reported_count is not None else None

    # Count gate.
    if poi_records or summary_reported_count is not None:
        count_ok = deduped_count is not None and deduped_count >= POI_MIN_COUNT
        add_gate(
            gates,
            "streetscape.poi_count",
            f"Deduplicated real POIs >= {POI_MIN_COUNT:,}",
            passed=count_ok,
            message=(
                f"{deduped_count:,} deduplicated POIs ({count_source})"
                if count_ok
                else f"only {deduped_count} deduplicated POIs ({count_source}); need >= {POI_MIN_COUNT:,}"
            ),
            details={
                "deduped_count": deduped_count,
                "summary_reported_count": summary_reported_count,
                "count_source": count_source,
            },
        )
    else:
        skipped = skip_poi_gates
        add_gate(
            gates,
            "streetscape.poi_count",
            f"Deduplicated real POIs >= {POI_MIN_COUNT:,}",
            passed=False,
            message="skipped: no POI count available (summary/TS missing)" if skipped else "no POI count could be determined",
            skipped=skipped,
        )

    # Dedup gate.
    if poi_records:
        dup_count = dedup_report["duplicate_count"]
        add_gate(
            gates,
            "streetscape.poi_dedup",
            "No exact duplicate (name, round(x), round(z)) POIs",
            passed=dup_count == 0,
            message=(
                "0 exact duplicates"
                if dup_count == 0
                else f"{dup_count} duplicate record(s) in {dedup_report['duplicate_group_count']} group(s)"
            ),
            details=dedup_report,
        )
    else:
        skipped = skip_poi_gates
        add_gate(
            gates,
            "streetscape.poi_dedup",
            "No exact duplicate (name, round(x), round(z)) POIs",
            passed=False,
            message="POI records unavailable for dedup check",
            skipped=skipped,
        )

    # Coordinate gate for POIs.
    if poi_records:
        poi_coord_report, _ = audit_coordinates(
            poi_records,
            label="poi",
            id_field="name",
            proj=proj,
            urban_bounds=ctx["horizon_bounds"],
            core_bounds=ctx["core_bounds"],
        )
        poi_coord_ok = coordinate_gate_pass(poi_coord_report)
        if not poi_coord_ok:
            reasons = []
            if poi_coord_report["nan_inf_count"]:
                reasons.append(f"{poi_coord_report['nan_inf_count']} NaN/Inf POI(s)")
            if poi_coord_report["out_of_urban_bounds_count"]:
                reasons.append(f"{poi_coord_report['out_of_urban_bounds_count']} outside Yutai urban bounds")
            if poi_coord_report["projection_mismatch_count"]:
                reasons.append(
                    f"{poi_coord_report['projection_mismatch_count']} WGS-84->local residual > "
                    f"{PROJECTION_TOLERANCE_M:.1f} m"
                )
            missing = poi_coord_report["total"] - poi_coord_report["projection_checked_count"]
            if missing:
                reasons.append(f"{missing} POI(s) missing finite x/z/lon/lat")
            add_gate(
                gates,
                "coords.poi_projection_bounds",
                "POI coordinates finite, in bounds, and WGS-84->local within 2.0 m",
                passed=False,
                message="; ".join(reasons) or "POI coordinate audit failed",
                details=poi_coord_report,
            )
        else:
            add_gate(
                gates,
                "coords.poi_projection_bounds",
                "POI coordinates finite, in bounds, and WGS-84->local within 2.0 m",
                passed=True,
                message=(
                    f"{poi_coord_report['total']:,} POIs finite & in bounds; max residual "
                    f"{poi_coord_report['residual_max_m']} m"
                ),
                details=poi_coord_report,
            )
    else:
        poi_coord_report = {}
        skipped = skip_poi_gates
        add_gate(
            gates,
            "coords.poi_projection_bounds",
            "POI coordinates finite, in bounds, and WGS-84->local within 2.0 m",
            passed=False,
            message="POI records unavailable for coordinate audit",
            skipped=skipped,
        )

    # Category gate.
    if poi_records:
        category_report = audit_poi_categories(poi_records)
        category_ok = not category_report["missing"]
        category_message = (
            "all 10 required categories present: "
            + ", ".join(f"{name}={category_report['counts'][CATEGORY_LABELS[key]]}" for key, name in ((k, CATEGORY_LABELS[k]) for k in REQUIRED_CATEGORIES))
            if category_ok
            else "missing required categories: " + ", ".join(category_report["missing"])
        )
        add_gate(
            gates,
            "streetscape.category_diversity",
            "POI category diversity covers all 10 required categories",
            passed=category_ok,
            message=category_message,
            details={
                **category_report,
                "summary_category_counts": {CATEGORY_LABELS[k]: summary_category_counts.get(k, 0) for k in REQUIRED_CATEGORIES},
                "summary_category_path": summary_cat_path,
            },
        )
    elif summary_cat_container is not None:
        missing = [CATEGORY_LABELS[k] for k in REQUIRED_CATEGORIES if summary_category_counts.get(k, 0) <= 0]
        add_gate(
            gates,
            "streetscape.category_diversity",
            "POI category diversity covers all 10 required categories",
            passed=not missing,
            message=(
                "all 10 required categories reported by summary"
                if not missing
                else "summary missing required categories: " + ", ".join(missing)
            ),
            details={
                "summary_category_counts": {CATEGORY_LABELS[k]: summary_category_counts.get(k, 0) for k in REQUIRED_CATEGORIES},
                "summary_category_path": summary_cat_path,
                "note": "derived from summary aggregates because POI records were unavailable",
            },
        )
    else:
        skipped = skip_poi_gates
        add_gate(
            gates,
            "streetscape.category_diversity",
            "POI category diversity covers all 10 required categories",
            passed=False,
            message="no POI records or summary category counts available",
            skipped=skipped,
        )

    # Corridor coverage gate.
    corridor_coverage = build_corridor_coverage(poi_records or None, profile_entries)
    if profile_entries:
        missing = corridor_coverage["profile_missing"]
        corridor_ok = not missing
        if corridor_ok:
            corridor_message = (
                f"all 10 major corridors covered by {len(profile_entries)} corridor profile entries"
            )
        else:
            corridor_message = "corridor profiles missing: " + ", ".join(missing)
        add_gate(
            gates,
            "streetscape.corridor_coverage",
            "Corridor profile coverage across all 10 major corridors",
            passed=corridor_ok,
            message=corridor_message,
            details={
                **corridor_coverage,
                "profile_sources": profile_source_paths,
            },
        )
    elif poi_records and any(corridor_coverage["poi_counts"].values()):
        missing = corridor_coverage["poi_missing"]
        corridor_ok = not missing
        warnings.append(
            "no corridor profile records found in summary/TS; corridor coverage derived from POI corridor fields"
        )
        add_gate(
            gates,
            "streetscape.corridor_coverage",
            "Corridor profile coverage across all 10 major corridors",
            passed=corridor_ok,
            message=(
                "all 10 major corridors represented in POI corridor assignments (no profile metadata found)"
                if corridor_ok
                else "POI corridor fields missing: " + ", ".join(missing)
            ),
            details={**corridor_coverage, "profile_sources": profile_source_paths},
        )
    else:
        skipped = skip_poi_gates
        add_gate(
            gates,
            "streetscape.corridor_coverage",
            "Corridor profile coverage across all 10 major corridors",
            passed=False,
            message="no corridor profile data found in summary/TS",
            skipped=skipped,
        )

    report["streetscape"] = {
        "summary_json": {
            "path": str(summary_path),
            "exists": summary_exists,
            "parse_error": summary_error,
            "poi_array_path": summary_poi_path,
            "poi_array_count": len(summary_pois),
            "reported_count": summary_reported_count,
            "count_candidates": summary_count_candidates,
            "category_counts_path": summary_cat_path,
            "category_counts_from_summary": {
                CATEGORY_LABELS[k]: summary_category_counts.get(k, 0) for k in REQUIRED_CATEGORIES
            },
            "corridor_profiles_path": summary_profile_path,
        },
        "ts": {
            "path": str(ts_path),
            "exists": ts_exists,
            "read_error": ts_error,
            "exports": {
                "YUTAI_REAL_POIS": ts_poi_export,
                "YUTAI_CORRIDOR_PROFILES": ts_profile_export,
            },
            "parsed_poi_array_count": len(ts_pois_list) if ts_pois_list else (0 if ts_pois_parsed is not None else None),
            "parsed_corridor_profile_count": len(ts_profiles_parsed) if isinstance(ts_profiles_parsed, list) else None,
            "parse_errors": ts_parse_errors,
        },
        "poi_source": poi_source,
        "poi_record_count": len(poi_records),
        "deduped_count": deduped_count,
        "dedup": dedup_report,
        "coordinates": poi_coord_report,
        "categories": (
            audit_poi_categories(poi_records)
            if poi_records
            else {
                "counts": {CATEGORY_LABELS[k]: summary_category_counts.get(k, 0) for k in REQUIRED_CATEGORIES},
                "source": "summary_aggregates_only",
            }
        ),
        "corridor_coverage": corridor_coverage,
        "corridor_profile_sources": profile_source_paths,
    }

    # ---------------- Streetview stations ----------------
    stations_path = Path(args.stations).expanduser()
    stations_exists = stations_path.is_file()
    stations_size: int | None = None
    stations_doc: Any = None
    stations_error: str | None = None
    raw_stations: list[Any] = []
    station_path_label: str | None = None
    if stations_exists:
        try:
            stations_size = stations_path.stat().st_size
            stations_doc = load_json_file(stations_path)
            raw_stations, station_path_label = extract_station_list(stations_doc)
        except Exception as exc:
            stations_error = str(exc)

    add_gate(
        gates,
        "artifact.streetview_stations",
        "public/assets/streetview-stations.json exists and is valid JSON",
        passed=stations_exists and stations_error is None,
        message=(
            f"missing: {stations_path}"
            if not stations_exists
            else (f"parse error: {stations_error}" if stations_error else f"loaded {stations_path}")
        ),
        skipped=(not stations_exists and bool(args.allow_missing)),
        details={
            "path": str(stations_path),
            "exists": stations_exists,
            "bytes": stations_size,
            "parse_error": stations_error,
            "list_path": station_path_label,
        },
    )

    station_records: list[dict[str, Any]] = []
    stations_available = stations_exists and stations_error is None
    if stations_available:
        if stations_size is None:
            stations_size = stations_path.stat().st_size
        size_ok = stations_size <= STATION_MAX_BYTES
        add_gate(
            gates,
            "stations.file_size",
            f"streetview-stations.json <= {STATION_MAX_BYTES:,} bytes (350 KiB)",
            passed=size_ok,
            message=(
                f"{stations_size:,} bytes ({stations_size / 1024:.1f} KiB)"
                if size_ok
                else f"{stations_size:,} bytes > {STATION_MAX_BYTES:,} byte budget by {stations_size - STATION_MAX_BYTES:,} bytes"
            ),
            details={"bytes": stations_size, "limit_bytes": STATION_MAX_BYTES, "kib": round(stations_size / 1024, 2)},
        )

        station_records = [normalize_station(raw, idx) for idx, raw in enumerate(raw_stations)]
        count = len(station_records)
        count_ok = STATION_MIN_COUNT <= count <= STATION_MAX_COUNT
        add_gate(
            gates,
            "stations.count",
            f"Station count in [{STATION_MIN_COUNT:,}, {STATION_MAX_COUNT:,}]",
            passed=count_ok,
            message=(
                f"{count:,} stations"
                if count_ok
                else f"{count:,} stations outside required range {STATION_MIN_COUNT:,}..{STATION_MAX_COUNT:,}"
            ),
            details={"count": count, "min": STATION_MIN_COUNT, "max": STATION_MAX_COUNT},
        )

        invalid = [rec for rec in station_records if rec.get("issues")]
        sid_counts = Counter(rec.get("sid") for rec in station_records if rec.get("sid"))
        duplicate_sids = [
            {"sid": sid, "count": n} for sid, n in sid_counts.items() if n > 1
        ]
        fields_ok = bool(station_records) and not invalid and not duplicate_sids
        issue_hist = Counter(code for rec in invalid for code in rec.get("issues", []))
        if fields_ok:
            fields_message = f"all {count:,} stations have valid sid/x/z/lon/lat/roadName/captureDate/headingDeg"
        else:
            parts = []
            if invalid:
                parts.append(f"{len(invalid)} station(s) with invalid fields ({', '.join(f'{k}={v}' for k, v in sorted(issue_hist.items()))})")
            if duplicate_sids:
                parts.append(f"{len(duplicate_sids)} duplicate sid(s)")
            if not station_records:
                parts.append("no station records found")
            fields_message = "; ".join(parts)
        add_gate(
            gates,
            "stations.fields",
            "Every station has valid sid, x, z, lon, lat, roadName, captureDate, headingDeg",
            passed=fields_ok,
            message=fields_message,
            details={
                "station_count": count,
                "invalid_station_count": len(invalid),
                "issue_histogram": dict(sorted(issue_hist.items())),
                "invalid_samples": [
                    {"index": r["index"], "sid": r.get("sid"), "issues": r.get("issues")}
                    for r in invalid[:15]
                ],
                "duplicate_sid_count": len(duplicate_sids),
                "duplicate_sids_sample": duplicate_sids[:10],
            },
        )

        station_coord_report, _ = audit_coordinates(
            station_records,
            label="station",
            id_field="sid",
            proj=proj,
            urban_bounds=ctx["horizon_bounds"],
            core_bounds=ctx["core_bounds"],
        )
        station_coord_ok = coordinate_gate_pass(station_coord_report)
        if station_coord_ok:
            station_coord_message = (
                f"{station_coord_report['total']:,} stations finite & in bounds; max residual "
                f"{station_coord_report['residual_max_m']} m"
            )
        else:
            reasons = []
            if station_coord_report["nan_inf_count"]:
                reasons.append(f"{station_coord_report['nan_inf_count']} NaN/Inf station(s)")
            if station_coord_report["out_of_urban_bounds_count"]:
                reasons.append(f"{station_coord_report['out_of_urban_bounds_count']} outside Yutai urban bounds")
            if station_coord_report["projection_mismatch_count"]:
                reasons.append(
                    f"{station_coord_report['projection_mismatch_count']} WGS-84->local residual > "
                    f"{PROJECTION_TOLERANCE_M:.1f} m"
                )
            missing = station_coord_report["total"] - station_coord_report["projection_checked_count"]
            if missing:
                reasons.append(f"{missing} station(s) missing finite x/z/lon/lat")
            station_coord_message = "; ".join(reasons) or "station coordinate audit failed"
        add_gate(
            gates,
            "coords.station_projection_bounds",
            "Station coordinates finite, in bounds, and WGS-84->local within 2.0 m",
            passed=station_coord_ok,
            message=station_coord_message,
            details=station_coord_report,
        )

        distribution = audit_station_distribution(
            station_records,
            core_bounds=ctx["core_bounds"],
            urban_bounds=ctx["horizon_bounds"],
        )
        add_gate(
            gates,
            "stations.spatial_distribution",
            "Stations are reasonably spread across Yutai",
            passed=distribution["distribution_ok"],
            message=(
                f"{distribution['occupied_cells']}/{distribution['total_cells']} core grid cells occupied, "
                f"entropy {distribution['grid']['normalized_entropy']}, bbox spans "
                f"{distribution['bbox_local']['span_x_core_ratio']}x/{distribution['bbox_local']['span_z_core_ratio']} of core"
                if distribution["distribution_ok"]
                else "; ".join(distribution["reasons"])
            ),
            details=distribution,
        )

        freshness, _violations = audit_freshness(
            station_records,
            index=index,
            road_freshness=road_freshness,
        )
        if not index.get("known_2021_count") and not index.get("total_records"):
            warnings.append(
                "no local street-view station index was found (latest_yutai_stations.json / sdata cache / tools/streetview-pipeline JSON); freshness cross-check limited to raw sdata Timeline files"
            )
        add_gate(
            gates,
            "freshness.no_stale_pre_2021",
            "Freshness: zero pre-2021-07 captures where newer capture is known",
            passed=freshness["gate_pass"],
            message=(
                f"0 freshness violations; captureDate histogram {freshness['capture_date_histogram']}"
                if freshness["gate_pass"]
                else f"{freshness['violation_count']} stale station capture(s): "
                + ", ".join(
                    f"{v.get('sid')}@{v.get('captureDate')}[{'+'.join(v.get('reasons', []))}]"
                    for v in freshness["violations"][:8]
                )
            ),
            details={
                "capture_date_histogram": freshness["capture_date_histogram"],
                "capture_date_ym_histogram": freshness["capture_date_ym_histogram"],
                "epoch_counts": freshness["epoch_counts"],
                "newest_capture_date": freshness["newest_capture_date"],
                "oldest_capture_date": freshness["oldest_capture_date"],
                "count_202107_plus": freshness["count_202107_plus"],
                "count_2016": freshness["count_2016"],
                "count_pre_202107": freshness["count_pre_202107"],
                "violation_count": freshness["violation_count"],
                "violations_sample": freshness["violations"],
                "local_index_summary": {
                    "sources": freshness["local_index"]["sources"],
                    "unique_sids": freshness["local_index"]["unique_sids"],
                    "known_2021_count": freshness["local_index"]["known_2021_count"],
                    "pipeline_json_scanned": freshness["local_index"]["pipeline_json_scanned"],
                },
            },
        )
        # Index coordinate residual (advisory, not a hard gate).
        index_coord_residuals: list[float] = []
        for rec in station_records:
            known = index["by_sid"].get(rec.get("sid"))
            if not known:
                continue
            if not (
                rec.get("x") is not None
                and rec.get("z") is not None
                and math.isfinite(float(rec["x"]))
                and math.isfinite(float(rec["z"]))
            ):
                continue
            if known.get("x") is None or known.get("z") is None:
                continue
            # Raw historical sdata entries may live at a different sid/date;
            # only compare local coordinates when the index record is the same
            # latest capture or the same sid with a coordinate pair.
            index_coord_residuals.append(
                math.hypot(float(rec["x"]) - float(known["x"]), float(rec["z"]) - float(known["z"]))
            )
        station_coord_report["index_coordinate_residual"] = {
            "compared_count": len(index_coord_residuals),
            "max_m": round(max(index_coord_residuals), 3) if index_coord_residuals else None,
            "median_m": round(percentile(index_coord_residuals, 0.5), 3) if index_coord_residuals else None,
            "over_5m_count": sum(1 for d in index_coord_residuals if d > 5.0),
            "note": "advisory cross-check against local latest-per-spot street-view index",
        }
        if station_coord_report["index_coordinate_residual"]["over_5m_count"]:
            warnings.append(
                f"{station_coord_report['index_coordinate_residual']['over_5m_count']} output station(s) "
                "differ from local index coordinates by >5 m (advisory; WGS-84->local gate above is authoritative)"
            )

        report["streetview_stations"] = {
            "path": str(stations_path),
            "exists": stations_exists,
            "bytes": stations_size,
            "size_limit_bytes": STATION_MAX_BYTES,
            "station_count": count,
            "list_path": station_path_label,
            "fields": {
                "invalid_station_count": len(invalid),
                "issue_histogram": dict(sorted(issue_hist.items())),
                "invalid_samples": sample_list(
                    [
                        {"index": r["index"], "sid": r.get("sid"), "issues": r.get("issues")}
                        for r in invalid
                    ],
                    15,
                ),
                "duplicate_sid_count": len(duplicate_sids),
            },
            "coordinates": station_coord_report,
            "distribution": distribution,
        }
        report["freshness"] = freshness
    else:
        # Missing/unreadable station artifact: emit skipped dependent gates so
        # gate IDs remain stable across dry-runs and full runs.
        skipped_status = bool(args.allow_missing) and not stations_exists
        if not stations_exists:
            skip_message = (
                "skipped: streetview-stations.json missing (--allow-missing)"
                if skipped_status
                else f"skipped: streetview-stations.json missing ({stations_path})"
            )
        else:
            skip_message = (
                "skipped: streetview-stations.json unreadable/corrupt "
                f"({stations_error or 'parse error'})"
            )
        for gate_id, title in (
            ("stations.file_size", f"streetview-stations.json <= {STATION_MAX_BYTES:,} bytes (350 KiB)"),
            ("stations.count", f"Station count in [{STATION_MIN_COUNT:,}, {STATION_MAX_COUNT:,}]"),
            ("stations.fields", "Every station has valid sid, x, z, lon, lat, roadName, captureDate, headingDeg"),
            ("coords.station_projection_bounds", "Station coordinates finite, in bounds, and WGS-84->local within 2.0 m"),
            ("stations.spatial_distribution", "Stations are reasonably spread across Yutai"),
            ("freshness.no_stale_pre_2021", "Freshness: zero pre-2021-07 captures where newer capture is known"),
        ):
            add_gate(
                gates,
                gate_id,
                title,
                passed=False,
                message=skip_message,
                skipped=True,
            )
        report["streetview_stations"] = {
            "path": str(stations_path),
            "exists": stations_exists,
            "bytes": stations_size,
            "parse_error": stations_error,
        }

    # ---------------- Finalize ----------------
    failures = [g for g in gates if g["status"] == "fail"]
    passed_gates = [g for g in gates if g["status"] == "pass"]
    skipped_gates = [g for g in gates if g["status"] == "skipped"]
    report["ok"] = len(failures) == 0
    report["failures"] = [
        {"id": g["id"], "message": g["message"]} for g in failures
    ]
    report["gate_summary"] = {
        "total": len(gates),
        "passed": len(passed_gates),
        "failed": len(failures),
        "skipped": len(skipped_gates),
    }
    return report, 0 if report["ok"] else 1


# --------------------------------------------------------------------------- #
# Output formatting
# --------------------------------------------------------------------------- #


def _fmt_gate_line(gate: dict[str, Any]) -> str:
    marker = {"pass": "PASS", "fail": "FAIL", "skipped": "SKIP"}.get(gate["status"], "????")
    return f"[{marker}] {gate['id']}: {gate['message']}"


def format_human(report: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append("Yutai Wave 12 Campaign A — Real Streetscape Verification")
    lines.append(f"ok={report['ok']}  gates={report.get('gate_summary')}")
    paths = report.get("paths", {})
    if paths:
        lines.append("")
        lines.append("Inputs:")
        for key in ("region_toml", "ir", "summary_json", "ts", "streetview_stations"):
            lines.append(f"  {key}: {paths.get(key)}")

    proj = report.get("projection") or {}
    if proj:
        lines.append("")
        lines.append("Projection:")
        lines.append(
            f"  origin={proj.get('config_origin_wgs84')}  method={proj.get('method')}  "
            f"proj4={proj.get('proj4')}"
        )
        lines.append(
            f"  urban_bounds_local={proj.get('urban_bounds_local')}"
        )
        scan = proj.get("pipeline_scan") or {}
        lines.append(
            f"  tools/osm-pipeline files={len(scan.get('files_scanned', []))} "
            f"origin_decls={len(scan.get('origin_declarations', []))} "
            f"proj_strings={len(scan.get('proj_strings', []))}"
        )

    poi_audit = (report.get("streetscape") or {}).get("coordinates") or {}
    if poi_audit:
        lines.append("")
        lines.append("POI coordinate audit:")
        lines.append(
            f"  total={poi_audit.get('total')} finite={poi_audit.get('finite_xz_count')} "
            f"nan_inf={poi_audit.get('nan_inf_count')} out_of_bounds={poi_audit.get('out_of_urban_bounds_count')} "
            f"proj_mismatch={poi_audit.get('projection_mismatch_count')} "
            f"max_residual={poi_audit.get('residual_max_m')}m"
        )
        hyp = poi_audit.get("datum_hypothesis_counts_on_failures") or {}
        if any(hyp.values()):
            lines.append(f"  datum error hypotheses on failures: {hyp}")

    stations = report.get("streetview_stations") or {}
    if stations.get("station_count") is not None:
        lines.append("")
        lines.append("Streetview stations:")
        lines.append(
            f"  count={stations.get('station_count')} bytes={stations.get('bytes')} "
            f"({(stations.get('bytes') or 0)/1024:.1f} KiB)"
        )
        dist = stations.get("distribution") or {}
        lines.append(
            f"  grid={dist.get('occupied_cells')}/{dist.get('total_cells')} cells "
            f"entropy={(dist.get('grid') or {}).get('normalized_entropy')} "
            f"bbox={dist.get('bbox_local')}"
        )
        coord = stations.get("coordinates") or {}
        if coord:
            lines.append(
                f"  coords: nan_inf={coord.get('nan_inf_count')} "
                f"out_of_bounds={coord.get('out_of_urban_bounds_count')} "
                f"proj_mismatch={coord.get('projection_mismatch_count')} "
                f"max_residual={coord.get('residual_max_m')}m"
            )
    freshness = report.get("freshness") or {}
    if freshness:
        lines.append("")
        lines.append("Freshness:")
        lines.append(f"  captureDate histogram: {freshness.get('capture_date_histogram')}")
        lines.append(
            f"  202107+={freshness.get('count_202107_plus')} 2016={freshness.get('count_2016')} "
            f"pre_202107={freshness.get('count_pre_202107')} violations={freshness.get('violation_count')}"
        )
        local = freshness.get("local_index") or {}
        lines.append(
            f"  local index records={local.get('total_records')} unique_sids={local.get('unique_sids')} "
            f"known_2021={local.get('known_2021_count')} "
            f"sdata_checked={freshness.get('sdata_checked_count')}"
        )

    lines.append("")
    lines.append("Gates:")
    for gate in report.get("gates", []):
        lines.append("  " + _fmt_gate_line(gate))

    if report.get("warnings"):
        lines.append("")
        lines.append("Warnings:")
        for warning in report["warnings"]:
            lines.append(f"  - {warning}")
    if report.get("failures"):
        lines.append("")
        lines.append("FAILURES:")
        for failure in report["failures"]:
            lines.append(f"  - {failure['id']}: {failure['message']}")
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Verify Wave 12 Campaign A Yutai real-streetscape deliverables "
            "(POIs, corridor profiles, street-view stations, projection and freshness)."
        )
    )
    parser.add_argument("--json", action="store_true", help="emit machine-readable JSON to stdout")
    parser.add_argument(
        "--allow-missing",
        action="store_true",
        help="dry-run mode: missing summary/TS/stations artifacts are skipped instead of failed",
    )
    parser.add_argument("--summary", default=str(DEFAULT_SUMMARY_PATH), help="path to /tmp/yutai-real-streetscape-summary.json")
    parser.add_argument("--ts", default=str(DEFAULT_TS_PATH), help="path to src/data/yutaiRealStreetscape.ts")
    parser.add_argument("--stations", default=str(DEFAULT_STATIONS_PATH), help="path to public/assets/streetview-stations.json")
    parser.add_argument("--ir", default=None, help="explicit City IR path (.json or .json.gz)")
    parser.add_argument("--region", default=str(DEFAULT_REGION_PATH), help="path to config/region.toml")
    parser.add_argument(
        "--station-index",
        action="append",
        default=[],
        help="additional local street-view station index JSON (repeatable)",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        report, exit_code = build_report(args)
    except Exception as exc:
        if args.json:
            error_report = {
                "schema": SCHEMA,
                "ok": False,
                "fatal_error": str(exc),
                "gates": [],
                "failures": [{"id": "fatal", "message": str(exc)}],
            }
            print(json.dumps(error_report, ensure_ascii=False, indent=2, allow_nan=False))
        else:
            print(f"FATAL: {exc}", file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))
    else:
        print(format_human(report))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
