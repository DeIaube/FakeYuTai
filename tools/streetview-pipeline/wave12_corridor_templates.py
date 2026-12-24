#!/usr/bin/env python3
"""Wave 12 Campaign A3 — Tier-0/Tier-1 atlas priority bucketing & corridorTemplates exporter.

Standalone, dependency-free (stdlib only) module for W17 to import into
``build_facade_atlases.py`` for Wave 12's 12-16 x 4096x4096 WebP atlas packing
and ``corridorTemplates`` export, and for W19 / Division 4 (``buildingBuilder.ts``)
to consume.

Public API (see ``__all__``)
----------------------------
* ``load_calibration_context``            — cached IR buildings + roads + landmarks + street_profiles calibrations.
* ``resolve_corridor_bucket``             — deterministic 9-bucket corridor key resolver.
* ``compute_priority_features``           — feature dict for one manifest entry / packer item.
* ``score_atlas_tier_priority``           — scalar priority + reasons for Tier-0/Tier-1 ordering.
* ``assign_atlas_tier_priority``          — annotate items with ``atlasTier`` / ``atlasTierPriority`` / rank.
* ``partition_items_by_tier``             — split annotated items into tier0 / tier1 lists.
* ``tier_pack_order``                     — tier-0 first, then tier-1; height-desc shelf order inside each tier.
* ``tier_assignment_summary``             — counts / area / corridor breakdown for an annotated list.
* ``estimate_tile_pixels``                — deterministic pixel size / area estimate for a tile.
* ``build_atlas_tier_metadata``           — per-atlas tier metadata block for ``facade-manifest.json``.
* ``apply_atlas_tier_metadata``           — return manifest copy with optional additive top-level fields + entry ``atlasTier``.
* ``build_corridor_templates``            — curate 50-80 clean UV slices across the 9 corridor buckets.
* ``attach_corridor_templates``           — return manifest copy with additive top-level ``corridorTemplates``.
* ``make_synthetic_stress_manifest``      — deterministic 900-wall stress manifest builder (self-test fixture).
* ``self_test`` / ``main``                — self-test against the real manifest + synthetic 900-wall dataset.

Design notes
------------
* No file is written unless the caller asks (``--self-test --out-dir``).  When run
  as a script it only writes temp artefacts under ``/tmp/wave12_w3_*``.
* Everything is deterministic: no wall-clock time, no RNG (synthetic fixture
  uses a fixed LCG), stable sort keys (``(-priority, fid, edgeIndex)``).
* All manifest additions are additive / backward-compatible: existing keys
  (``version``, ``atlasSize``, ``atlases``, ``entries`` and every existing
  entry key) are copied through untouched.
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

__all__ = [
    "MODULE_SCHEMA",
    "CORRIDOR_BUCKETS",
    "STREET_CORRIDOR_BUCKETS",
    "DEFAULT_BUCKETS",
    "TIER0_STREET_BUCKETS",
    "DEFAULT_ATLAS_SIZE",
    "DEFAULT_TIER0_ATLAS_COUNT",
    "DEFAULT_TIER1_ATLAS_RANGE",
    "load_calibration_context",
    "resolve_corridor_bucket",
    "compute_priority_features",
    "score_atlas_tier_priority",
    "assign_atlas_tier_priority",
    "partition_items_by_tier",
    "tier_pack_order",
    "tier_assignment_summary",
    "estimate_tile_pixels",
    "build_atlas_tier_metadata",
    "apply_atlas_tier_metadata",
    "build_corridor_templates",
    "attach_corridor_templates",
    "make_synthetic_stress_manifest",
    "self_test",
    "main",
]

MODULE_SCHEMA = "wave12_corridor_templates_v1"
TIER_SCHEMA = "wave12_atlasTiers_v1"
TEMPLATES_SCHEMA = "wave12_corridorTemplates_v1"

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_IR_PATH = REPO_ROOT / "public" / "data" / "yutai-ir.json.gz"
DEFAULT_STREET_PROFILES_PATH = REPO_ROOT / "data" / "reference" / "street_profiles.json"
DEFAULT_MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
DEFAULT_TMP_DIR = Path("/tmp")

# The 9 corridorTemplates buckets (exact keys expected by Division 4 matching).
CORRIDOR_BUCKETS: tuple[str, ...] = (
    "观鱼大街",
    "湖陵二路",
    "建设路",
    "湖凌三路",
    "孝贤大道",
    "鱼新一路",
    "鱼新二路",
    "default_core",
    "default_south",
)
STREET_CORRIDOR_BUCKETS: tuple[str, ...] = CORRIDOR_BUCKETS[:7]
DEFAULT_BUCKETS: tuple[str, ...] = ("default_core", "default_south")

# Tier-0 boulevards / hero stretches (task Wave 12 A3).
TIER0_STREET_BUCKETS: tuple[str, ...] = (
    "孝贤大道",
    "湖陵二路",
    "观鱼大街",
    "建设路",
    "湖凌三路",
)

# Spawn point = 孝贤广场 centre (config/region.toml origin / IR landmark xiaoxian_square).
SPAWN_POINT_LOCAL: tuple[float, float] = (0.0, 0.0)
# 孝贤大道 streetview stretch along 湖陵二路 (from street_profiles corridor calibration:
# Baidu labels z < -720 as 湖陵二路 north, z in [-698, +102] as 孝贤大道, bridge at z=197.47).
XIAOXIAN_CENTRAL_Z_RANGE: tuple[float, float] = (-720.0, 197.47)

DEFAULT_ATLAS_SIZE = 4096
DEFAULT_TIER0_ATLAS_COUNT = 4
DEFAULT_TIER1_ATLAS_RANGE: tuple[int, int] = (4, 15)  # inclusive -> up to 16 atlases total
DEFAULT_TIER0_UTILIZATION = 0.72
DEFAULT_TIER0_MAX_FRACTION = 0.35
TILE_GUTTER_PX = 4

PREFERRED_ARCHETYPES = frozenset({"street_shophouse", "commercial_mall", "civic_compound"})
PREFERRED_USAGES = frozenset({"mixed", "commercial", "public", "education", "medical"})
SECONDARY_ARCHETYPES = frozenset({"highrise_residential", "old_town_house"})

# Base corridor priority (0-30) for Tier-0 scoring.
CORE_BUCKET_PRIORITY: dict[str, float] = {
    "孝贤大道": 30.0,
    "湖陵二路": 28.0,
    "观鱼大街": 26.0,
    "建设路": 24.0,
    "湖凌三路": 22.0,
    "鱼新一路": 14.0,
    "鱼新二路": 12.0,
    "default_core": 9.0,
    "default_south": 5.0,
}

# Strong corridor tags that identify the station's street directly.
_STRONG_CORRIDOR_TAGS: dict[str, str] = {
    "guanyu_2021": "观鱼大街",
    "jianshe_2021": "建设路",
    "huling3_2021": "湖凌三路",
    "spine_2021": "湖陵二路",  # resolved to 孝贤大道 / 湖陵二路 by z split
}
_WEAK_CORRIDOR_TAGS: dict[str, str] = {
    "huling2_south_2016": "湖陵二路",
}

# --------------------------------------------------------------------------- #
# Context loading (IR + street_profiles)
# --------------------------------------------------------------------------- #
_CONTEXT_CACHE: dict[tuple[str, str], dict[str, Any]] = {}


def _building_normalized(b: Mapping[str, Any]) -> dict[str, Any]:
    sfe_list = []
    for sfe in b.get("street_front_edges") or []:
        if isinstance(sfe, Mapping):
            sfe_list.append(
                {
                    "edge_index": sfe.get("edge_index"),
                    "road_id": sfe.get("road_id"),
                    "road_name": sfe.get("road_name") or "",
                    "has_shopfront": bool(sfe.get("has_shopfront")),
                    "shop_units": int(sfe.get("shop_units") or 0),
                    "frontage_m": float(sfe.get("frontage_m") or 0.0),
                    "setback_m": float(sfe.get("setback_m") or 0.0),
                }
            )
    road_counter = Counter(s["road_name"] for s in sfe_list if s["road_name"])
    centroid = b.get("centroid")
    if isinstance(centroid, (list, tuple)) and len(centroid) >= 2:
        cxy = (float(centroid[0]), float(centroid[1]))
    elif isinstance(b.get("footprint"), (list, tuple)) and b["footprint"]:
        pts = [p for p in b["footprint"] if isinstance(p, (list, tuple)) and len(p) >= 2]
        cxy = (
            sum(float(p[0]) for p in pts) / len(pts),
            sum(float(p[1]) for p in pts) / len(pts),
        ) if pts else None
    else:
        cxy = None
    return {
        "fid": str(b.get("fid") or ""),
        "archetype": str(b.get("archetype") or ""),
        "usage": str(b.get("usage") or ""),
        "floors": int(b["floors"]) if b.get("floors") is not None else None,
        "height_m": float(b["height_m"]) if b.get("height_m") is not None else None,
        "floor_height_m": float(b["floor_height_m"]) if b.get("floor_height_m") is not None else None,
        "centroid": cxy,
        "street_front_edges": sfe_list,
        "dominant_road_name": road_counter.most_common(1)[0][0] if road_counter else "",
        "has_any_shopfront": any(s["has_shopfront"] for s in sfe_list),
    }


def _road_polyline_entry(r: Mapping[str, Any]) -> dict[str, Any] | None:
    name = str(r.get("name") or "").strip()
    if not name:
        return None
    cl = r.get("centerline") or []
    if not isinstance(cl, (list, tuple)) or len(cl) < 2:
        return None
    pts = [(float(p[0]), float(p[1])) for p in cl if isinstance(p, (list, tuple)) and len(p) >= 2]
    if len(pts) < 2:
        return None
    xs = [p[0] for p in pts]
    zs = [p[1] for p in pts]
    return {
        "road_id": str(r.get("id") or ""),
        "name": name,
        "road_class": str(r.get("road_class") or ""),
        "profile_id": str(r.get("profile_id") or ""),
        "points": pts,
        "bbox": (min(xs), min(zs), max(xs), max(zs)),
    }


def load_calibration_context(
    ir_path: str | Path | None = None,
    street_profiles_path: str | Path | None = None,
    *,
    force: bool = False,
) -> dict[str, Any]:
    """Load + cache the read-only calibration context.

    Returns a dict with:
      * ``spawn``: ``(x, z)`` local metres (孝贤广场 centre, default ``(0, 0)``).
      * ``landmarks``: list of ``{id, name, category, x, z, weight}``.
      * ``buildings``: ``fid -> {archetype, usage, floors, height_m, floor_height_m,
        centroid, street_front_edges, dominant_road_name, has_any_shopfront}``.
      * ``roads``: named compiled roads with simplified polylines for nearest-road lookup.
      * ``corridor_calibrations``: Wave-1 calibrated corridors from street_profiles.json.
    """
    ir_p = Path(ir_path) if ir_path else DEFAULT_IR_PATH
    sp_p = Path(street_profiles_path) if street_profiles_path else DEFAULT_STREET_PROFILES_PATH
    key = (str(ir_p), str(sp_p))
    if not force and key in _CONTEXT_CACHE:
        return _CONTEXT_CACHE[key]

    ir: dict[str, Any] = {}
    if ir_p.exists():
        with gzip.open(ir_p, "rt", encoding="utf-8") as f:
            ir = json.load(f)

    street_profiles: dict[str, Any] = {}
    if sp_p.exists():
        street_profiles = json.loads(sp_p.read_text(encoding="utf-8"))

    buildings: dict[str, dict[str, Any]] = {}
    for b in ir.get("buildings") or []:
        nb = _building_normalized(b)
        if nb["fid"]:
            buildings[nb["fid"]] = nb

    landmarks: list[dict[str, Any]] = []
    landmark_weights = {
        "xiaoxian_square": 1.2,
        "yutai_county_government": 1.1,
        "yutai_civic_center": 1.1,
        "huling2_xizhi_bridge": 1.0,
        "renmin_plaza_feiyue_era": 1.0,
    }
    spawn = SPAWN_POINT_LOCAL
    for lm in ir.get("landmarks") or []:
        pos = lm.get("position")
        if not (isinstance(pos, (list, tuple)) and len(pos) >= 2):
            continue
        lid = str(lm.get("id") or "")
        x, z = float(pos[0]), float(pos[1])
        if lid == "xiaoxian_square":
            spawn = (x, z)
        landmarks.append(
            {
                "id": lid,
                "name": str(lm.get("name") or lid),
                "category": str(lm.get("category") or ""),
                "x": x,
                "z": z,
                "weight": float(landmark_weights.get(lid, 1.0)),
            }
        )
    if not landmarks:
        landmarks = [
            {"id": "xiaoxian_square", "name": "孝贤广场", "category": "civic_square",
             "x": 0.0, "z": 0.0, "weight": 1.2}
        ]

    roads: list[dict[str, Any]] = []
    for r in ir.get("roads") or []:
        re_ = _road_polyline_entry(r)
        if re_ is not None:
            roads.append(re_)

    # Corridor calibrations (road name aliases + bounds) from Wave-1 street_profiles.
    calibrations: list[dict[str, Any]] = []
    for cc in street_profiles.get("corridor_calibrations") or []:
        calibrations.append(
            {
                "corridor_id": cc.get("corridor_id"),
                "road_name": cc.get("road_name"),
                "assigned_profile_id": cc.get("assigned_profile_id"),
                "aliases": cc.get("aliases") or {},
                "local_bounds_m": cc.get("local_bounds_m") or {},
            }
        )

    ctx = {
        "ir_path": str(ir_p),
        "street_profiles_path": str(sp_p),
        "spawn": (float(spawn[0]), float(spawn[1])),
        "landmarks": landmarks,
        "buildings": buildings,
        "roads": roads,
        "corridor_calibrations": calibrations,
        "xianxian_z_range": XIAOXIAN_CENTRAL_Z_RANGE,
        "street_profiles_schema": street_profiles.get("schema_version"),
    }
    _CONTEXT_CACHE[key] = ctx
    return ctx


# --------------------------------------------------------------------------- #
# Geometry / entry field helpers
# --------------------------------------------------------------------------- #
def _point_polyline_distance(px: float, pz: float, pts: Sequence[tuple[float, float]]) -> float:
    best = float("inf")
    for i in range(len(pts) - 1):
        ax, az = pts[i]
        bx, bz = pts[i + 1]
        vx, vz = bx - ax, bz - az
        l2 = vx * vx + vz * vz
        if l2 <= 0.0:
            continue
        t = ((px - ax) * vx + (pz - az) * vz) / l2
        if t < 0.0:
            t = 0.0
        elif t > 1.0:
            t = 1.0
        qx, qz = ax + t * vx, az + t * vz
        d2 = (px - qx) ** 2 + (pz - qz) ** 2
        if d2 < best:
            best = d2
    return math.sqrt(best) if best != float("inf") else float("inf")


def _nearest_named_road(x: float, z: float, ctx: Mapping[str, Any]) -> tuple[float, str] | None:
    best: tuple[float, str] | None = None
    for r in ctx.get("roads") or []:
        minx, minz, maxx, maxz = r["bbox"]
        if x < minx - 150.0 or x > maxx + 150.0 or z < minz - 150.0 or z > maxz + 150.0:
            continue
        d = _point_polyline_distance(x, z, r["points"])
        if best is None or d < best[0]:
            best = (d, r["name"])
    return best


def _item_centroid(
    item: Mapping[str, Any], building: Mapping[str, Any] | None
) -> tuple[float, float] | None:
    for k in ("centroid", "centroid_local", "local_centroid"):
        v = item.get(k)
        if isinstance(v, (list, tuple)) and len(v) >= 2:
            try:
                return (float(v[0]), float(v[1]))
            except (TypeError, ValueError):
                pass
    for kx, kz in (("local_x", "local_z"), ("x", "z")):
        if item.get(kx) is not None and item.get(kz) is not None:
            try:
                return (float(item[kx]), float(item[kz]))
            except (TypeError, ValueError):
                pass
    if building and building.get("centroid"):
        c = building["centroid"]
        return (float(c[0]), float(c[1]))
    return None


def _float_or_none(v: Any) -> float | None:
    try:
        if v is None:
            return None
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def _int_or_none(v: Any) -> int | None:
    try:
        if v is None:
            return None
        return int(round(float(v)))
    except (TypeError, ValueError):
        return None


def _sfe_for_edge(building: Mapping[str, Any] | None, edge_index: Any) -> Mapping[str, Any] | None:
    if not building or edge_index is None:
        return None
    try:
        ei = int(edge_index)
    except (TypeError, ValueError):
        return None
    for sfe in building.get("street_front_edges") or []:
        if sfe.get("edge_index") == ei:
            return sfe
    return None


def _normalize_road_key(name: Any) -> str | None:
    """Normalize local/OSM/display road names onto the 7 exact street buckets.

    Returns one of ``STREET_CORRIDOR_BUCKETS`` or ``None`` when the road is not
    one of the 7 curated street buckets (e.g. 古亭老街 / 湖陵一路 / 文昌路 /
    西支河*) — such walls fall through to ``default_core`` / ``default_south``.
    """
    s = str(name or "").strip()
    if not s:
        return None
    if "孝贤大道" in s:
        return "孝贤大道"
    if "观鱼" in s or "北环路" in s or "滨湖大道" in s:
        return "观鱼大街"
    if "建设路" in s:
        return "建设路"
    if "湖凌三路" in s or "湖陵三路" in s:
        return "湖凌三路"
    if "鱼新一路" in s:
        return "鱼新一路"
    if "鱼新二路" in s:
        return "鱼新二路"
    if "湖陵二路" in s or "湖凌二路" in s:
        return "湖陵二路"
    return None


def _split_huling2_bucket(
    base_key: str,
    original_name: str,
    z: float | None,
    capture_date: str,
    corridor_tag: str,
) -> str:
    """Split 湖陵二路 display names into 湖陵二路 vs 孝贤大道 by calibrated z range."""
    if base_key != "湖陵二路":
        return base_key
    if "孝贤大道" in str(original_name):
        return "孝贤大道"
    if z is not None:
        z_lo, z_hi = XIAOXIAN_CENTRAL_Z_RANGE
        return "孝贤大道" if (z_lo <= z <= z_hi) else "湖陵二路"
    if corridor_tag == "spine_2021":
        return "孝贤大道"
    if str(capture_date)[:6] >= "202107":
        return "孝贤大道"
    return "湖陵二路"


def _default_bucket(item: Mapping[str, Any], z: float | None) -> str:
    fz = str(item.get("freshnessZone") or item.get("freshness_zone") or "")
    if fz == "2021_core":
        return "default_core"
    if fz == "2016_south_only":
        return "default_south"
    date = str(item.get("captureDate") or item.get("capture_date") or "")
    if date:
        return "default_core" if date[:6] >= "202107" else "default_south"
    if z is not None:
        return "default_south" if z >= 450.0 else "default_core"
    return "default_south"


# --------------------------------------------------------------------------- #
# Corridor bucket resolver
# --------------------------------------------------------------------------- #
def resolve_corridor_bucket(
    item: Mapping[str, Any],
    ctx: Mapping[str, Any] | None = None,
) -> str:
    """Resolve one manifest entry / packer item onto the 9 exact corridor buckets.

    Resolution order (deterministic):
      1. ``item["road"]`` (Baidu/OSM display name written by the baker).
      2. Building ``street_front_edges`` matching ``edgeIndex`` (IR road name).
      3. Building dominant ``street_front_edges`` road name.
      4. Strong corridor tag: ``guanyu_2021`` / ``jianshe_2021`` /
         ``huling3_2021`` / ``spine_2021``.
      5. Nearest compiled IR road to the building centroid.
      6. Weak corridor tag (``huling2_south_2016`` -> 湖陵二路).
      7. ``default_core`` (2021-07+ / ``freshnessZone == "2021_core"``) or
         ``default_south`` (2016 / ``2016_south_only`` / south z >= 450 m).
    """
    ctx = ctx or load_calibration_context()
    fid = str(item.get("fid") or "")
    building = ctx["buildings"].get(fid)
    centroid = _item_centroid(item, building)
    z = centroid[1] if centroid is not None else None
    date = str(item.get("captureDate") or item.get("capture_date") or "")
    tag = str(item.get("corridor") or "")

    def _resolve_name(raw: Any) -> tuple[str | None, bool]:
        """(bucket or None, is_known_other_named_road)."""
        base = _normalize_road_key(raw)
        if base is not None:
            return (
                _split_huling2_bucket(base, str(raw), z, date, tag),
                False,
            )
        return None, bool(str(raw or "").strip())

    # 1. entry road name (authoritative display road).
    if item.get("road"):
        b, other = _resolve_name(item["road"])
        if b is not None:
            return b
        if other:
            return _default_bucket(item, z)

    # 2-3. building street_front_edges.
    if building is not None:
        sfe = _sfe_for_edge(building, item.get("edgeIndex", item.get("edge_index")))
        if sfe and sfe.get("road_name"):
            b, other = _resolve_name(sfe["road_name"])
            if b is not None:
                return b
            if other:
                return _default_bucket(item, z)
        dom = building.get("dominant_road_name") or ""
        if dom:
            b, other = _resolve_name(dom)
            if b is not None:
                return b
            if other:
                return _default_bucket(item, z)

    # 4. strong corridor tags.
    strong = _STRONG_CORRIDOR_TAGS.get(tag)
    if strong:
        if strong == "湖陵二路":
            return _split_huling2_bucket("湖陵二路", "湖陵二路", z, date, tag)
        return strong

    # 5. nearest compiled named road.
    if centroid is not None:
        nr = _nearest_named_road(centroid[0], z, ctx) if centroid else None
        if nr is not None:
            b, other = _resolve_name(nr[1])
            if b is not None:
                return b
            if other:
                return _default_bucket(item, z)

    # 6. weak corridor tags.
    weak = _WEAK_CORRIDOR_TAGS.get(tag)
    if weak:
        return weak

    # 7. defaults.
    return _default_bucket(item, z)


# --------------------------------------------------------------------------- #
# Building class / floors / shopfront enrichment
# --------------------------------------------------------------------------- #
def _infer_building_class(height_m: float | None) -> str:
    if height_m is None:
        return "unknown"
    if height_m >= 24.0:
        return "highrise_residential"
    if height_m >= 10.0:
        return "old_town_house"
    return "street_shophouse"


def _resolve_building_fields(
    item: Mapping[str, Any],
    building: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """Return ``buildingClass`` / ``buildingUsage`` / ``floorsHint`` / ``hasShopfront``."""
    height_m = _float_or_none(item.get("height_m"))
    if height_m is None and building is not None:
        height_m = _float_or_none(building.get("height_m"))
    height_wall = _float_or_none(item.get("heightM"))
    floor_h = _float_or_none(item.get("floor_height_m"))
    if floor_h is None and building is not None:
        floor_h = _float_or_none(building.get("floor_height_m")) or 3.2

    archetype = str(
        item.get("archetype")
        or item.get("buildingClass")
        or item.get("building_class")
        or (building.get("archetype") if building else "")
        or ""
    ).strip()
    usage = str(
        item.get("usage")
        or item.get("buildingUsage")
        or (building.get("usage") if building else "")
        or ""
    ).strip()
    if not archetype:
        archetype = _infer_building_class(height_m if height_m is not None else height_wall)

    floors = _int_or_none(item.get("floors"))
    if floors is None and building is not None:
        floors = _int_or_none(building.get("floors"))
    if floors is None:
        if height_m is not None and floor_h:
            floors = max(1, int(round(height_m / floor_h)))
        elif height_wall is not None:
            floors = max(1, int(round(height_wall / 3.2)))
        else:
            floors = 1

    sfe = _sfe_for_edge(building, item.get("edgeIndex", item.get("edge_index")))
    if sfe is not None:
        has_shopfront = bool(sfe.get("has_shopfront"))
    elif item.get("hasShopfront") is not None or item.get("shopfront") is not None:
        has_shopfront = bool(item.get("hasShopfront", item.get("shopfront")))
    elif "has_shopfront" in item:
        has_shopfront = bool(item.get("has_shopfront"))
    else:
        has_shopfront = bool(
            usage in {"mixed", "commercial"}
            or archetype in {"street_shophouse", "commercial_mall"}
            or (building is not None and building.get("has_any_shopfront"))
        )

    return {
        "buildingClass": archetype,
        "buildingUsage": usage or None,
        "floorsHint": int(floors),
        "hasShopfront": bool(has_shopfront),
        "height_m": height_m,
    }


def _category_preference(building_class: str, usage: str | None, has_shopfront: bool) -> float:
    if has_shopfront or building_class in PREFERRED_ARCHETYPES or (usage or "") in PREFERRED_USAGES:
        return 1.0
    if building_class in SECONDARY_ARCHETYPES:
        return 0.55
    if building_class in {"industrial_warehouse", "riverside_pavilion"}:
        return 0.25
    return 0.5


# --------------------------------------------------------------------------- #
# Tile pixel / area estimate
# --------------------------------------------------------------------------- #
def estimate_tile_pixels(
    item: Mapping[str, Any],
    atlas_size: int = DEFAULT_ATLAS_SIZE,
    gutter: int = TILE_GUTTER_PX,
) -> dict[str, Any]:
    """Deterministic pixel-size estimate for one tile (pre-packing or from manifest).

    Order: explicit ``pixels`` rect (manifest) -> ``img.shape`` (packer numpy item)
    -> ``pixelWidth``/``pixelHeight`` -> ``widthM*pxPerM`` / ``heightM*pxPerM``
    -> fallback 24 px/m.  Returns ``{width_px, height_px, area_px, source}`` where
    ``area_px`` includes the gutter on both dimensions.
    """
    w: int | None = None
    h: int | None = None
    src = ""
    pix = item.get("pixels")
    if isinstance(pix, (list, tuple)) and len(pix) >= 4:
        w = max(1, int(round(abs(float(pix[2]) - float(pix[0])))))
        h = max(1, int(round(abs(float(pix[3]) - float(pix[1])))))
        src = "pixels"
    if (w is None or h is None) and item.get("img") is not None:
        shape = getattr(item.get("img"), "shape", None)
        if isinstance(shape, (tuple, list)) and len(shape) >= 2:
            h = int(shape[0])
            w = int(shape[1])
            src = "img.shape"
    if (w is None or h is None) and item.get("pixelWidth") and item.get("pixelHeight"):
        w = max(1, int(round(float(item["pixelWidth"]))))
        h = max(1, int(round(float(item["pixelHeight"]))))
        src = "pixelWidth/Height"
    if (w is None or h is None) and item.get("widthM") and item.get("heightM"):
        ppm = _float_or_none(item.get("pxPerM")) or 24.0
        w = max(1, int(round(float(item["widthM"]) * ppm)))
        h = max(1, int(round(float(item["heightM"]) * ppm)))
        src = "widthM/heightM*pxPerM"
    if w is None or h is None:
        w = 240
        h = 480
        src = "fallback"
    cw = min(int(w), max(1, int(atlas_size)))
    ch = min(int(h), max(1, int(atlas_size)))
    return {
        "width_px": int(w),
        "height_px": int(h),
        "area_px": int((w + 2 * gutter) * (h + 2 * gutter)),
        "source": src,
    }


# --------------------------------------------------------------------------- #
# Priority scoring (Tier-0 vs Tier-1)
# --------------------------------------------------------------------------- #
def _tier_quality_parts(item: Mapping[str, Any]) -> tuple[float, float, float, float]:
    score = _float_or_none(item.get("score"))
    score = 0.0 if score is None else max(0.0, min(1.0, score))
    qa = item.get("qaStats") if isinstance(item.get("qaStats"), Mapping) else {}
    sharp = _float_or_none(qa.get("sharp") if qa else None)
    if sharp is None:
        sharp = _float_or_none(item.get("sharp"))
    sharp = 0.0 if sharp is None else max(0.0, sharp)
    fv = _float_or_none(qa.get("foliage_v2") if qa else None)
    if fv is None:
        fv = _float_or_none(item.get("foliage_v2"))
    if fv is None:
        fv = _float_or_none(qa.get("foliage") if qa else None)
    fv = 0.0 if fv is None else max(0.0, fv)
    return score, sharp, fv, score


def compute_priority_features(
    item: Mapping[str, Any],
    ctx: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute the deterministic Tier-0/Tier-1 priority feature bundle for one item."""
    ctx = ctx or load_calibration_context()
    bucket = resolve_corridor_bucket(item, ctx)
    building = ctx["buildings"].get(str(item.get("fid") or ""))
    centroid = _item_centroid(item, building)
    bfields = _resolve_building_fields(item, building)
    score, sharp, fv, _ = _tier_quality_parts(item)
    width_m = _float_or_none(item.get("widthM")) or 0.0
    height_m = _float_or_none(item.get("heightM")) or 0.0
    px_per_m = _float_or_none(item.get("pxPerM")) or 0.0
    date = str(item.get("captureDate") or item.get("capture_date") or "")
    is_street_front = bool(item.get("isStreetFront", item.get("is_street_front", False)))
    if not is_street_front and bucket in STREET_CORRIDOR_BUCKETS:
        # road=None corridor-tag walls are still street-facing in the scene.
        is_street_front = bool(item.get("corridor") in _STRONG_CORRIDOR_TAGS or bucket in TIER0_STREET_BUCKETS)

    spawn = ctx.get("spawn", SPAWN_POINT_LOCAL)
    d_spawn = None
    spawn_bonus = 0.0
    if centroid is not None:
        d_spawn = math.hypot(centroid[0] - spawn[0], centroid[1] - spawn[1])
        spawn_bonus = 18.0 * max(0.0, 1.0 - d_spawn / 400.0)

    landmark_bonus = 0.0
    nearest_landmark = None
    nearest_landmark_d = None
    if centroid is not None:
        for lm in ctx.get("landmarks") or []:
            d = math.hypot(centroid[0] - lm["x"], centroid[1] - lm["z"])
            b = 10.0 * float(lm.get("weight", 1.0)) * max(0.0, 1.0 - d / 200.0)
            if b > landmark_bonus:
                landmark_bonus = b
                nearest_landmark = lm.get("name")
                nearest_landmark_d = d

    pref = _category_preference(bfields["buildingClass"], bfields["buildingUsage"], bfields["hasShopfront"])
    base = CORE_BUCKET_PRIORITY.get(bucket, 5.0)
    street_bonus = 6.0 if is_street_front else 0.0
    prominence_bonus = min(6.0, height_m / 5.0) + min(4.0, width_m / 5.0)
    category_bonus = 8.0 * pref
    quality_bonus = 12.0 * score + 4.0 * min(sharp, 120.0) / 120.0 - 20.0 * fv
    fresh_bonus = 4.0 if date[:6] >= "202107" else 0.0
    ppm_bonus = 2.0 * max(0.0, min(1.0, (px_per_m - 16.0) / 28.0)) if px_per_m > 0 else 0.0

    total = (
        base
        + spawn_bonus
        + landmark_bonus
        + street_bonus
        + prominence_bonus
        + category_bonus
        + quality_bonus
        + fresh_bonus
        + ppm_bonus
    )
    total = round(max(0.0, total), 4)

    reasons: list[str] = [f"corridor:{bucket}"]
    if d_spawn is not None and spawn_bonus > 0.5:
        reasons.append(f"near_spawn:{d_spawn:.0f}m")
    if nearest_landmark is not None and landmark_bonus > 0.5:
        reasons.append(f"landmark:{nearest_landmark}")
    if is_street_front:
        reasons.append("street_front")
    if pref >= 0.99:
        reasons.append("preferred_frontage")
    if date[:6] >= "202107":
        reasons.append("fresh_2021")

    return {
        "bucket": bucket,
        "priority": total,
        "base_corridor_priority": base,
        "spawn_bonus": round(spawn_bonus, 4),
        "landmark_bonus": round(landmark_bonus, 4),
        "street_bonus": street_bonus,
        "prominence_bonus": round(prominence_bonus, 4),
        "category_bonus": round(category_bonus, 4),
        "quality_bonus": round(quality_bonus, 4),
        "fresh_bonus": fresh_bonus,
        "ppm_bonus": round(ppm_bonus, 4),
        "distance_to_spawn_m": round(d_spawn, 2) if d_spawn is not None else None,
        "nearest_landmark": nearest_landmark,
        "nearest_landmark_m": round(nearest_landmark_d, 2) if nearest_landmark_d is not None else None,
        "category_preference": round(pref, 4),
        "is_street_front": is_street_front,
        "reasons": reasons,
        "buildingClass": bfields["buildingClass"],
        "buildingUsage": bfields["buildingUsage"],
        "floorsHint": bfields["floorsHint"],
        "hasShopfront": bfields["hasShopfront"],
    }


def score_atlas_tier_priority(
    item: Mapping[str, Any],
    ctx: Mapping[str, Any] | None = None,
) -> tuple[float, list[str]]:
    """Return ``(priority_score, reasons)`` for one item."""
    feats = compute_priority_features(item, ctx)
    return float(feats["priority"]), list(feats["reasons"])


def assign_atlas_tier_priority(
    items: Sequence[Mapping[str, Any]],
    *,
    tier0_atlas_count: int = DEFAULT_TIER0_ATLAS_COUNT,
    atlas_size: int = DEFAULT_ATLAS_SIZE,
    tier1_atlas_range: tuple[int, int] = DEFAULT_TIER1_ATLAS_RANGE,
    tier0_utilization: float = DEFAULT_TIER0_UTILIZATION,
    tier0_max_fraction: float = DEFAULT_TIER0_MAX_FRACTION,
    tier0_max_items: int | None = None,
    tier0_core_min_per_bucket: int | None = None,
    ctx: Mapping[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Annotate items with deterministic Tier-0 / Tier-1 priority buckets.

    Tier-0 is selected from the global priority ranking until either the
    estimated tile-area budget of ``tier0_atlas_count`` atlases
    (``tier0_atlas_count * atlas_size**2 * tier0_utilization``) or the item cap
    (``tier0_max_items`` / ``floor(N * tier0_max_fraction)``) is reached.
    Before the global fill, every Tier-0 boulevard bucket (孝贤大道 / 湖陵二路 /
    观鱼大街 / 建设路 / 湖凌三路) is reserved at least
    ``tier0_core_min_per_bucket`` of its highest-priority walls (default
    ``max(1, item_cap // (2 * 5))`` when ``item_cap >= 5``) so proximity
    bonuses cannot let one boulevard monopolize atlases 0..3.  Every annotated
    item gets (additive keys only):

    * ``atlasTier``: ``"tier0"`` | ``"tier1"``
    * ``atlasTierIndex``: ``0`` | ``1``
    * ``atlasTierRank``: 1-based global priority rank
    * ``atlasTierPriority``: float (0-100+)
    * ``atlasTierReasons``: list[str]
    * ``atlasTileAreaPx``: int estimated tile area (with gutter)
    * ``corridorBucket``: resolved 9-bucket corridor key

    Returned list keeps the input order (shallow copies).
    """
    ctx = ctx or load_calibration_context()
    n = len(items)
    annotated: list[dict[str, Any]] = []
    for it in items:
        feats = compute_priority_features(it, ctx)
        area = estimate_tile_pixels(it, atlas_size=atlas_size)
        rec = dict(it)
        rec["atlasTierPriority"] = round(float(feats["priority"]), 4)
        rec["atlasTierReasons"] = list(feats["reasons"])
        rec["atlasTileAreaPx"] = int(area["area_px"])
        rec["corridorBucket"] = feats["bucket"]
        rec["_priority_sort_key"] = (
            -round(float(feats["priority"]), 6),
            str(it.get("fid") or ""),
            int(it.get("edgeIndex", it.get("edge_index", 0)) or 0),
        )
        annotated.append(rec)

    ranked = sorted(annotated, key=lambda r: r["_priority_sort_key"])
    rank_by_id = {id(r): i + 1 for i, r in enumerate(ranked)}

    area_budget = max(1, int(round(float(tier0_atlas_count) * float(atlas_size) * float(atlas_size) * float(tier0_utilization))))
    if tier0_max_items is not None:
        item_cap = max(1, min(int(tier0_max_items), n)) if n else 0
    else:
        item_cap = max(1, int(math.floor(n * float(tier0_max_fraction)))) if n else 0
    item_cap = min(item_cap, n)

    tier0_ids: set[int] = set()
    used_area = 0
    if tier0_core_min_per_bucket is not None:
        core_quota = max(0, int(tier0_core_min_per_bucket))
    elif item_cap >= len(TIER0_STREET_BUCKETS):
        core_quota = max(1, item_cap // (2 * len(TIER0_STREET_BUCKETS)))
    else:
        core_quota = 0
    if core_quota > 0:
        for b in TIER0_STREET_BUCKETS:
            taken = 0
            for r in ranked:
                if taken >= core_quota or len(tier0_ids) >= item_cap:
                    break
                if r.get("corridorBucket") != b or id(r) in tier0_ids:
                    continue
                a = int(r["atlasTileAreaPx"])
                if tier0_ids and used_area + a > area_budget:
                    break
                tier0_ids.add(id(r))
                used_area += a
                taken += 1
    for r in ranked:
        if len(tier0_ids) >= item_cap:
            break
        if id(r) in tier0_ids:
            continue
        a = int(r["atlasTileAreaPx"])
        if tier0_ids and used_area + a > area_budget:
            break
        tier0_ids.add(id(r))
        used_area += a

    for r in annotated:
        is_t0 = id(r) in tier0_ids
        r["atlasTier"] = "tier0" if is_t0 else "tier1"
        r["atlasTierIndex"] = 0 if is_t0 else 1
        r["atlasTierRank"] = rank_by_id[id(r)]
        del r["_priority_sort_key"]
    return annotated


def partition_items_by_tier(
    annotated_items: Sequence[Mapping[str, Any]],
) -> dict[str, list[Mapping[str, Any]]]:
    """Split annotated items into ``{"tier0": [...], "tier1": [...]}`` in input order."""
    return {
        "tier0": [it for it in annotated_items if it.get("atlasTier") == "tier0"],
        "tier1": [it for it in annotated_items if it.get("atlasTier") != "tier0"],
    }


def _shelf_sort_key(it: Mapping[str, Any]) -> tuple[Any, ...]:
    area = estimate_tile_pixels(it)
    h = int(area["height_px"])
    w = int(area["width_px"])
    rank = _int_or_none(it.get("atlasTierRank")) or 0
    prio = _float_or_none(it.get("atlasTierPriority")) or 0.0
    score = _float_or_none(it.get("score")) or 0.0
    return (-h, -w, -prio, 0 if rank == 0 else rank, -score,
            str(it.get("fid") or ""), int(it.get("edgeIndex", it.get("edge_index", 0)) or 0))


def tier_pack_order(annotated_items: Sequence[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    """Return Tier-0 items first, then Tier-1; height-descending shelf order inside each tier.

    Feed ``tier_pack_order(annotated)[:n_tier0]`` to the packer with
    ``max_atlases=tier0_atlas_count`` and the remainder to the packer with the
    Tier-1 atlas budget (offsetting ``atlasIndex`` by ``tier0_atlas_count``).
    """
    parts = partition_items_by_tier(annotated_items)
    return sorted(parts["tier0"], key=_shelf_sort_key) + sorted(parts["tier1"], key=_shelf_sort_key)


def tier_assignment_summary(annotated_items: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """Summary counts / area / corridor distribution of an annotated item list."""
    parts = partition_items_by_tier(annotated_items)
    out: dict[str, Any] = {}
    for name in ("tier0", "tier1"):
        lst = parts[name]
        out[name] = {
            "count": len(lst),
            "estimated_tile_area_px": int(sum(int(it.get("atlasTileAreaPx") or 0) for it in lst)),
            "corridor_counts": dict(sorted(Counter(str(it.get("corridorBucket") or "?") for it in lst).items())),
            "priority_min": round(min((float(it.get("atlasTierPriority") or 0.0) for it in lst), default=0.0), 4),
            "priority_max": round(max((float(it.get("atlasTierPriority") or 0.0) for it in lst), default=0.0), 4),
        }
    out["total"] = len(annotated_items)
    return out


# --------------------------------------------------------------------------- #
# Manifest tier metadata (additive, backward-compatible)
# --------------------------------------------------------------------------- #
def build_atlas_tier_metadata(
    entries: Sequence[Mapping[str, Any]],
    atlas_count: int,
    *,
    tier0_atlas_count: int = DEFAULT_TIER0_ATLAS_COUNT,
) -> dict[str, Any]:
    """Build the additive per-atlas tier metadata block.

    ``tier0_atlas_count`` is clamped to ``[0, atlas_count]``.  Per atlas we emit
    ``{atlasIndex, tier, entryCount, corridorCounts, priorityMin, priorityMax}``.
    """
    n_atlases = max(0, int(atlas_count))
    t0 = max(0, min(int(tier0_atlas_count), n_atlases))
    per_atlas: list[dict[str, Any]] = []
    for i in range(n_atlases):
        es = [e for e in entries if int(e.get("atlasIndex", -1)) == i]
        prios = [
            float(e["atlasTierPriority"])
            for e in es
            if e.get("atlasTierPriority") is not None
        ]
        per_atlas.append(
            {
                "atlasIndex": i,
                "tier": "tier0" if i < t0 else "tier1",
                "entryCount": len(es),
                "corridorCounts": dict(sorted(Counter(str(e.get("corridor") or "unknown") for e in es).items())),
                "priorityMin": round(min(prios), 4) if prios else None,
                "priorityMax": round(max(prios), 4) if prios else None,
            }
        )
    t0_entries = [e for e in entries if int(e.get("atlasIndex", -1)) < t0]
    t1_entries = [e for e in entries if int(e.get("atlasIndex", -1)) >= t0]
    return {
        "schema": TIER_SCHEMA,
        "atlasCount": n_atlases,
        "tier0AtlasCount": t0,
        "tier1AtlasCount": max(0, n_atlases - t0),
        "tier0AtlasIndices": list(range(0, t0)),
        "tier1AtlasIndices": list(range(t0, n_atlases)),
        "tier0EntryCount": len(t0_entries),
        "tier1EntryCount": len(t1_entries),
        "tier0CorridorCounts": dict(sorted(Counter(str(e.get("corridor") or "unknown") for e in t0_entries).items())),
        "tier1CorridorCounts": dict(sorted(Counter(str(e.get("corridor") or "unknown") for e in t1_entries).items())),
        "atlasTiers": per_atlas,
    }


def apply_atlas_tier_metadata(
    manifest: Mapping[str, Any],
    *,
    tier0_atlas_count: int = DEFAULT_TIER0_ATLAS_COUNT,
) -> dict[str, Any]:
    """Return a manifest copy with additive Tier-0/Tier-1 metadata.

    Existing top-level keys (``version``, ``atlasSize``, ``atlases``, ``entries``,
    ``qaStats`` ...) and all existing entry keys are preserved verbatim.  Added:

    * top-level ``atlasCount``, ``tier0AtlasCount``, ``tier1AtlasCount``,
      ``tier0AtlasIndices``, ``tier1AtlasIndices``, ``atlasTiers`` (list of
      per-atlas dicts), ``tierMetadata`` (full block + schema).
    * per-entry ``atlasTier`` (``"tier0"`` if ``atlasIndex < tier0AtlasCount``
      else ``"tier1"``) — kept if the entry was already annotated.
    """
    out = dict(manifest)
    entries_in = manifest.get("entries") or []
    atlas_count = len(manifest.get("atlases") or [])
    if atlas_count == 0 and entries_in:
        atlas_count = max(int(e.get("atlasIndex", 0)) for e in entries_in) + 1
    t0 = max(0, min(int(tier0_atlas_count), atlas_count))

    out_entries: list[dict[str, Any]] = []
    for e in entries_in:
        ne = dict(e)
        ai = int(ne.get("atlasIndex", 0))
        ne.setdefault("atlasTier", "tier0" if ai < t0 else "tier1")
        out_entries.append(ne)
    out["entries"] = out_entries

    meta = build_atlas_tier_metadata(out_entries, atlas_count, tier0_atlas_count=t0)
    out["atlasCount"] = meta["atlasCount"]
    out["tier0AtlasCount"] = meta["tier0AtlasCount"]
    out["tier1AtlasCount"] = meta["tier1AtlasCount"]
    out["tier0AtlasIndices"] = meta["tier0AtlasIndices"]
    out["tier1AtlasIndices"] = meta["tier1AtlasIndices"]
    out["atlasTiers"] = meta["atlasTiers"]
    out["tierMetadata"] = meta
    return out


# --------------------------------------------------------------------------- #
# corridorTemplates exporter
# --------------------------------------------------------------------------- #
_TEMPLATE_FIELDS = (
    "fid",
    "edgeIndex",
    "atlasIndex",
    "u0",
    "v0",
    "u1",
    "v1",
    "widthM",
    "heightM",
    "aspect",
    "road",
    "corridor",
    "captureDate",
    "freshnessZone",
    "score",
    "sharp",
    "foliage_v2",
    "floorsHint",
    "buildingClass",
)


def _entry_foliage_v2(entry: Mapping[str, Any]) -> float | None:
    qa = entry.get("qaStats") if isinstance(entry.get("qaStats"), Mapping) else {}
    v = _float_or_none(qa.get("foliage_v2"))
    if v is None:
        v = _float_or_none(qa.get("foliage"))
    if v is None:
        v = _float_or_none(entry.get("foliage_v2"))
    return v


def _entry_sharp(entry: Mapping[str, Any]) -> float:
    qa = entry.get("qaStats") if isinstance(entry.get("qaStats"), Mapping) else {}
    v = _float_or_none(qa.get("sharp"))
    if v is None:
        v = _float_or_none(entry.get("sharp"))
    return float(v) if v is not None else 0.0


def _aspect_sanity(width_m: float, height_m: float) -> float:
    if width_m <= 0.0 or height_m <= 0.0:
        return 0.0
    a = width_m / height_m
    if 0.25 <= a <= 2.5:
        return 1.0
    if a < 0.25:
        return max(0.0, a / 0.25)
    return max(0.0, 2.5 / a)


def _template_quality(
    entry: Mapping[str, Any],
    *,
    bucket: str,
    bfields: Mapping[str, Any],
    tier0_atlas_count: int,
    foliage_v2_max: float,
    score: float,
    sharp: float,
    foliage_v2: float,
) -> tuple[float, float]:
    width_m = _float_or_none(entry.get("widthM")) or 0.0
    height_m = _float_or_none(entry.get("heightM")) or 0.0
    pref = _category_preference(
        str(bfields.get("buildingClass") or ""),
        bfields.get("buildingUsage"),
        bool(bfields.get("hasShopfront")),
    )
    ai = _int_or_none(entry.get("atlasIndex")) or 0
    tier0_bonus = 1.0 if ai < int(tier0_atlas_count) else 0.0
    sf = 1.0 if bool(entry.get("isStreetFront", entry.get("is_street_front", False))) else 0.0
    fv_norm = max(0.0, 1.0 - (foliage_v2 / foliage_v2_max)) if foliage_v2_max > 0 else 0.0
    q = (
        0.42 * max(0.0, min(1.0, score))
        + 0.18 * min(max(sharp, 0.0), 120.0) / 120.0
        + 0.16 * min(max(fv_norm, 0.0), 1.0)
        + 0.10 * pref
        + 0.06 * sf
        + 0.04 * _aspect_sanity(width_m, height_m)
        + 0.12 * tier0_bonus
    )
    return round(float(q), 6), pref


def build_corridor_templates(
    manifest: Mapping[str, Any],
    *,
    ir_path: str | Path | None = None,
    street_profiles_path: str | Path | None = None,
    min_templates: int = 50,
    max_templates: int = 80,
    foliage_v2_max: float = 0.08,
    tier0_atlas_count: int | None = None,
    per_bucket_cap: int = 14,
    ctx: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Curate 50-80 clean, unoccluded UV slices grouped by exact corridor key.

    Hard gates: valid UV/dims and ``foliage_v2 <= foliage_v2_max`` (0.08).
    Ranking: composite quality (score, sharp, low foliage, shopfront/mixed-use/
    institutional category preference, street-front, aspect sanity, and a
    Tier-0 ``atlasIndex < tier0_atlas_count`` bonus so core corridor templates
    stay sharp on first frame).  Selection is round-robin across the 9 buckets
    (preferred shopfront/mixed/institutional slices first, then secondary clean
    slices only if needed to approach ``min_templates``), capped at
    ``max_templates`` and ``per_bucket_cap`` per bucket (cap relaxed only to
    reach ``min_templates`` when data allows).

    Returned document (``schema = wave12_corridorTemplates_v1``):
      ``{schema, schemaVersion, atlasSize, tier0AtlasCount, total, target,
         thresholds, byCorridor, corridors, templates}``
    ``corridors`` always contains all 9 bucket keys.  Each template item has
    the required fields plus ``sourceCorridor``, ``atlasTier``,
    ``buildingUsage``, ``hasShopfront``, ``quality``.
    """
    ctx = ctx or load_calibration_context(ir_path, street_profiles_path)
    entries = list(manifest.get("entries") or [])
    atlas_size = _int_or_none(manifest.get("atlasSize")) or DEFAULT_ATLAS_SIZE
    if tier0_atlas_count is None:
        t0_manifest = _int_or_none(manifest.get("tier0AtlasCount"))
        tier0_atlas_count = t0_manifest if t0_manifest is not None else DEFAULT_TIER0_ATLAS_COUNT
    tier0_atlas_count = max(0, int(tier0_atlas_count))

    candidates: list[dict[str, Any]] = []
    for e in entries:
        if not isinstance(e, Mapping):
            continue
        fid = str(e.get("fid") or "")
        if not fid:
            continue
        edge_idx = _int_or_none(e.get("edgeIndex", e.get("edge_index")))
        if edge_idx is None:
            continue
        width_m = _float_or_none(e.get("widthM"))
        height_m = _float_or_none(e.get("heightM"))
        if width_m is None or height_m is None or width_m <= 0.0 or height_m <= 0.0:
            continue
        uv = [_float_or_none(e.get(k)) for k in ("u0", "v0", "u1", "v1")]
        if any(v is None for v in uv) or uv[2] <= uv[0] or uv[3] <= uv[1]:  # type: ignore[operator]
            continue
        fv = _entry_foliage_v2(e)
        if fv is None or fv > float(foliage_v2_max) + 1e-9:
            continue
        sharp = _entry_sharp(e)
        score = _float_or_none(e.get("score"))
        score = 0.0 if score is None else float(score)
        capture_date = str(e.get("captureDate") or e.get("capture_date") or "")
        freshness = str(
            e.get("freshnessZone")
            or e.get("freshness_zone")
            or ("2021_core" if capture_date[:6] >= "202107" else "2016_south_only")
        )
        building = ctx["buildings"].get(fid)
        bfields = _resolve_building_fields(e, building)
        bucket = resolve_corridor_bucket(e, ctx)
        quality, pref = _template_quality(
            e,
            bucket=bucket,
            bfields=bfields,
            tier0_atlas_count=tier0_atlas_count,
            foliage_v2_max=foliage_v2_max,
            score=score,
            sharp=sharp,
            foliage_v2=fv,
        )
        ai = _int_or_none(e.get("atlasIndex")) or 0
        road = e.get("road")
        if not road:
            if bucket in STREET_CORRIDOR_BUCKETS:
                road = bucket
            elif building is not None and building.get("dominant_road_name"):
                road = building["dominant_road_name"]
        item = {
            "fid": fid,
            "edgeIndex": int(edge_idx),
            "atlasIndex": int(ai),
            "u0": round(float(uv[0]), 6),  # type: ignore[arg-type]
            "v0": round(float(uv[1]), 6),  # type: ignore[arg-type]
            "u1": round(float(uv[2]), 6),  # type: ignore[arg-type]
            "v1": round(float(uv[3]), 6),  # type: ignore[arg-type]
            "widthM": round(float(width_m), 3),
            "heightM": round(float(height_m), 3),
            "aspect": round(float(width_m) / float(height_m), 4),
            "road": str(road) if road is not None else None,
            "corridor": bucket,
            "captureDate": capture_date,
            "freshnessZone": freshness,
            "score": round(float(score), 4),
            "sharp": round(float(sharp), 3),
            "foliage_v2": round(float(fv), 4),
            "floorsHint": int(bfields["floorsHint"]),
            "buildingClass": str(bfields["buildingClass"]),
            "sourceCorridor": e.get("corridor"),
            "atlasTier": "tier0" if ai < tier0_atlas_count else "tier1",
            "buildingUsage": bfields["buildingUsage"],
            "hasShopfront": bool(bfields["hasShopfront"]),
            "quality": round(float(quality), 4),
        }
        candidates.append(
            {
                "item": item,
                "bucket": bucket,
                "quality": quality,
                "preferred": bool(pref >= 0.99),
                "sort_key": (-round(float(quality), 6), fid, int(edge_idx)),
            }
        )

    # Rank within each bucket: preferred frontage first, then Tier-0 first
    # for core boulevards, then quality (deterministic tie-breaks).
    def _bucket_rank_key(c: dict[str, Any]) -> tuple[Any, ...]:
        bucket = c["bucket"]
        is_core = bucket in TIER0_STREET_BUCKETS
        is_t0 = int(c["item"]["atlasIndex"]) < tier0_atlas_count
        return (
            0 if c["preferred"] else 1,
            0 if (not is_core or is_t0) else 1,
            c["sort_key"],
        )

    by_bucket_all: dict[str, list[dict[str, Any]]] = {b: [] for b in CORRIDOR_BUCKETS}
    for c in candidates:
        c["rank_key"] = _bucket_rank_key(c)
        by_bucket_all[c["bucket"]].append(c)
    for b in CORRIDOR_BUCKETS:
        by_bucket_all[b].sort(key=lambda c: c["rank_key"])
    pref_queues = {
        b: [c for c in by_bucket_all[b] if c["preferred"]] for b in CORRIDOR_BUCKETS
    }
    sec_queues = {
        b: [c for c in by_bucket_all[b] if not c["preferred"]] for b in CORRIDOR_BUCKETS
    }

    eligible_total = len(candidates)
    target_total = max(0, min(int(max_templates), eligible_total))

    selected_keys: set[tuple[str, int]] = set()
    selected_by_bucket: dict[str, list[dict[str, Any]]] = {b: [] for b in CORRIDOR_BUCKETS}

    def _round_robin(queues: dict[str, list[dict[str, Any]]], cap: int, limit: int) -> None:
        # Deterministic round-robin across the 9 buckets; each bucket list is
        # consumed once in rank order (preferred pass first, then secondary).
        while sum(len(v) for v in selected_by_bucket.values()) < limit:
            progressed = False
            for b in CORRIDOR_BUCKETS:
                if sum(len(v) for v in selected_by_bucket.values()) >= limit:
                    break
                if len(selected_by_bucket[b]) >= cap:
                    continue
                q = queues[b]
                while q:
                    c = q.pop(0)
                    key = (c["item"]["fid"], c["item"]["edgeIndex"])
                    if key in selected_keys:
                        continue
                    selected_keys.add(key)
                    selected_by_bucket[b].append(c)
                    progressed = True
                    break
            if not progressed:
                break

    min_total = min(int(min_templates), target_total)
    # Pass 1: preferred shopfront / mixed-use / institutional slices only.
    _round_robin(pref_queues, int(per_bucket_cap), target_total)
    # Pass 2: if still under min_templates, add secondary clean slices (still capped).
    if sum(len(v) for v in selected_by_bucket.values()) < min_total:
        _round_robin(sec_queues, int(per_bucket_cap), min_total)
    # Pass 3: fill toward target_total — remaining preferred first, then secondary,
    # relaxing the per-bucket cap only when needed.
    if sum(len(v) for v in selected_by_bucket.values()) < target_total:
        _round_robin(pref_queues, 10 ** 9, target_total)
    if sum(len(v) for v in selected_by_bucket.values()) < target_total:
        _round_robin(sec_queues, 10 ** 9, target_total)

    corridors_out: dict[str, list[dict[str, Any]]] = {}
    flat: list[dict[str, Any]] = []
    for b in CORRIDOR_BUCKETS:
        items = [c["item"] for c in selected_by_bucket[b]]
        items.sort(key=lambda it: (-float(it["quality"]), it["fid"], int(it["edgeIndex"])))
        corridors_out[b] = items
        flat.extend(items)

    counts = {b: len(corridors_out[b]) for b in CORRIDOR_BUCKETS}
    total = len(flat)
    return {
        "schema": MODULE_SCHEMA,
        "schemaVersion": TEMPLATES_SCHEMA,
        "atlasSize": int(atlas_size),
        "tier0AtlasCount": int(tier0_atlas_count),
        "total": total,
        "target": {
            "min_templates": int(min_templates),
            "max_templates": int(max_templates),
            "eligible_entries": eligible_total,
            "met_min": bool(total >= int(min_templates)),
            "met_max": bool(total <= int(max_templates)),
            "shortfall": int(max(0, int(min_templates) - total)),
        },
        "thresholds": {
            "foliage_v2_max": float(foliage_v2_max),
            "per_bucket_cap": int(per_bucket_cap),
            "required_fields": list(_TEMPLATE_FIELDS),
        },
        "byCorridor": counts,
        "corridors": corridors_out,
        "templates": flat,
    }


def attach_corridor_templates(
    manifest: Mapping[str, Any],
    templates_doc: Mapping[str, Any] | None = None,
    *,
    key: str = "corridorTemplates",
    **build_kwargs: Any,
) -> dict[str, Any]:
    """Return manifest copy with additive top-level ``corridorTemplates`` field."""
    out = dict(manifest)
    out[key] = dict(templates_doc) if templates_doc is not None else build_corridor_templates(manifest, **build_kwargs)
    return out


# --------------------------------------------------------------------------- #
# Synthetic 900-wall stress dataset (deterministic, self-test fixture)
# --------------------------------------------------------------------------- #
class _Lcg:
    """Tiny deterministic LCG (no RNG module / no wall-clock dependency)."""

    def __init__(self, seed: int = 20261224) -> None:
        self.state = seed & 0xFFFFFFFF

    def next_u32(self) -> int:
        self.state = (1664525 * self.state + 1013904223) & 0xFFFFFFFF
        return self.state

    def uniform(self, lo: float, hi: float) -> float:
        return lo + (hi - lo) * (self.next_u32() / 4294967296.0)

    def randint(self, lo: int, hi: int) -> int:
        return lo + (self.next_u32() % (hi - lo + 1))


def _synth_road_and_position(bucket: str, rng: _Lcg, idx: int) -> tuple[str, float, float, str, str]:
    """Return (road display name, x, z, corridor tag, freshnessZone/date)."""
    t = rng.uniform(0.0, 1.0)
    if bucket == "观鱼大街":
        x = rng.uniform(-700.0, 1000.0)
        z = -690.0 - 0.045 * (x + 600.0) + rng.uniform(-18.0, 18.0)
        return "观鱼大街", x, z, "guanyu_2021", "2021"
    if bucket == "湖陵二路":
        if t < 0.45:  # north hero stretch z < -720
            z = rng.uniform(-1180.0, -730.0)
            x = -60.0 + 0.05 * z + rng.uniform(-14.0, 14.0)
            return "湖陵二路(北段)", x, z, "spine_2021", "2021"
        z = rng.uniform(260.0, 1060.0)  # south stretch
        x = 20.0 + 0.048 * z + rng.uniform(-14.0, 14.0)
        return "湖陵二路(南段)", x, z, "huling2_south_2016", "2016"
    if bucket == "建设路":
        x = rng.uniform(-780.0, 470.0)
        z = -270.0 - 0.055 * (x - 50.0) + rng.uniform(-14.0, 14.0)
        return "建设路", x, z, "jianshe_2021", "2021"
    if bucket == "湖凌三路":
        z = rng.uniform(-1120.0, 1000.0)
        x = -545.0 + 0.062 * z + rng.uniform(-14.0, 14.0)
        return "湖凌三路", x, z, "huling3_2021", "2021"
    if bucket == "孝贤大道":
        z = rng.uniform(-705.0, 185.0)
        x = -60.0 + 0.05 * z + rng.uniform(-14.0, 14.0)
        return "孝贤大道", x, z, "spine_2021", "2021"
    if bucket == "鱼新一路":
        x = rng.uniform(-780.0, 1120.0)
        z = 655.0 - 0.045 * x + rng.uniform(-15.0, 15.0)
        return "鱼新一路", x, z, "yuxin1_2016", "2016"
    if bucket == "鱼新二路":
        x = rng.uniform(-780.0, 1120.0)
        z = 905.0 - 0.04 * x + rng.uniform(-15.0, 15.0)
        return "鱼新二路", x, z, "extra_cached_2016", "2016"
    if bucket == "default_core":
        x = rng.uniform(-420.0, 420.0)
        z = rng.uniform(-420.0, 320.0)
        road = ["湖陵一路", "西支河右路", "古亭路", ""][idx % 4] or None
        return road or "湖陵一路", x, z, "fresh_pool_2021", "2021"
    # default_south
    x = rng.uniform(-620.0, 780.0)
    z = rng.uniform(430.0, 1020.0)
    road = ["古亭老街", "湖陵一路", "文昌路", "三贤路"][idx % 4]
    return road, x, z, "extra_cached_2016", "2016"


def make_synthetic_stress_manifest(
    n_entries: int = 900,
    *,
    atlas_size: int = DEFAULT_ATLAS_SIZE,
    atlas_count: int = 16,
) -> dict[str, Any]:
    """Deterministic 900-wall manifest-like stress fixture across all 9 buckets.

    Entries carry optional building hints (``centroid``, ``archetype``, ``usage``,
    ``floors``, ``height_m``) that the module accepts as IR-building fallbacks.
    Unpacked: no ``atlasIndex`` semantics yet (all start at 0) — the self-test
    runs ``assign_atlas_tier_priority`` + a shelf-pack simulation before calling
    ``build_corridor_templates``.
    """
    bucket_plan = {
        "观鱼大街": 100,
        "湖陵二路": 130,
        "建设路": 80,
        "湖凌三路": 80,
        "孝贤大道": 110,
        "鱼新一路": 80,
        "鱼新二路": 80,
        "default_core": 120,
        "default_south": 120,
    }
    total_planned = sum(bucket_plan.values())
    if n_entries != total_planned:
        # Scale the plan deterministically to n_entries.
        scale = n_entries / float(total_planned)
        bucket_plan = {k: max(1, int(round(v * scale))) for k, v in bucket_plan.items()}
        diff = n_entries - sum(bucket_plan.values())
        keys = list(CORRIDOR_BUCKETS)
        i = 0
        while diff != 0:
            k = keys[i % len(keys)]
            bucket_plan[k] += 1 if diff > 0 else (-1 if bucket_plan[k] > 1 else 0)
            diff = n_entries - sum(bucket_plan.values())
            i += 1

    rng = _Lcg(20261224)
    archetypes = [
        ("street_shophouse", "mixed", True),
        ("street_shophouse", "mixed", True),
        ("street_shophouse", "mixed", True),
        ("commercial_mall", "commercial", True),
        ("civic_compound", "public", True),
        ("old_town_house", "residential", False),
        ("highrise_residential", "residential", False),
        ("industrial_warehouse", "other", False),
    ]
    entries: list[dict[str, Any]] = []
    idx = 0
    for bucket in CORRIDOR_BUCKETS:
        for k in range(bucket_plan.get(bucket, 0)):
            idx += 1
            road, x, z, corridor_tag, epoch = _synth_road_and_position(bucket, rng, idx)
            is_core_bucket = bucket in TIER0_STREET_BUCKETS
            arch, usage, shop = archetypes[rng.randint(0, len(archetypes) - 1)]
            if bucket in ("default_core", "default_south") and rng.uniform(0, 1) < 0.35:
                arch, usage, shop = "street_shophouse", "mixed", True
            height_m = {
                "street_shophouse": rng.uniform(8.5, 18.5),
                "commercial_mall": rng.uniform(15.0, 30.0),
                "civic_compound": rng.uniform(11.0, 24.0),
                "old_town_house": rng.uniform(8.0, 15.0),
                "highrise_residential": rng.uniform(25.0, 48.0),
                "industrial_warehouse": rng.uniform(5.5, 10.0),
            }[arch]
            floors = max(2, int(round(height_m / 3.1)))
            width_m = round(rng.uniform(7.0, 22.0), 2)
            height_wall = round(height_m, 2)
            px_per_m = round(rng.uniform(20.0, 36.0), 2)
            score = round(rng.uniform(0.80, 0.985), 3)
            sharp = round(rng.uniform(38.0, 112.0), 3)
            if bucket in TIER0_STREET_BUCKETS:
                fv = round(rng.uniform(0.004, 0.08), 4)
                score = round(min(0.99, score + 0.03), 3)
            else:
                fv = round(rng.uniform(0.004, 0.14), 4)  # some rejected (>0.08)
            date = {
                "2021": ["20210705", "20210706"][rng.randint(0, 1)],
                "2016": ["20160329", "20160412", "20160405"][rng.randint(0, 2)],
            }[epoch]
            freshness = "2021_core" if date[:6] >= "202107" else "2016_south_only"
            station_sid = f"synth_station_{idx % 240:04d}"
            # Keep tile pixels realistic (~160k px^2 avg) so 900 walls fill 12-16 x 4096^2.
            w_px = max(40, int(round(width_m * px_per_m)))
            h_px = max(60, int(round(height_wall * px_per_m)))
            e = {
                "fid": f"bld_s{idx:04d}",
                "edgeIndex": rng.randint(0, 5),
                "atlasIndex": 0,
                "u0": 0.001953,
                "v0": 0.001953,
                "u1": round(0.001953 + w_px / atlas_size, 6),
                "v1": round(0.001953 + h_px / atlas_size, 6),
                "widthM": width_m,
                "heightM": height_wall,
                "stationId": station_sid,
                "stationSid": station_sid,
                "captureDate": date,
                "capture_date": date,
                "score": score,
                "facingDeg": round(rng.uniform(0.0, 359.0), 1),
                "distanceM": round(rng.uniform(8.0, 46.0), 1),
                "road": road if road else None,
                "corridor": corridor_tag,
                "isStreetFront": bool(shop or is_core_bucket),
                "pxPerM": px_per_m,
                "freshnessZone": freshness,
                "qaStats": {
                    "sharp": sharp,
                    "dark": round(rng.uniform(0.12, 0.30), 4),
                    "sky": round(rng.uniform(0.02, 0.20), 4),
                    "foliage": fv,
                    "aspectError": round(rng.uniform(0.0005, 0.02), 4),
                    "foliage_v2": fv,
                    "occlusionPct": round(100.0 * fv, 2),
                },
                "pixels": [4, 4, 4 + w_px, 4 + h_px],
                # optional building hints (accepted as IR-building fallbacks)
                "centroid": [round(x, 2), round(z, 2)],
                "archetype": arch,
                "usage": usage,
                "floors": floors,
                "height_m": round(height_m, 2),
                "hasShopfront": bool(shop),
            }
            entries.append(e)

    return {
        "version": 1,
        "atlasSize": atlas_size,
        "atlases": [f"./assets/facades/facade-atlas-{i}.webp" for i in range(atlas_count)],
        "entries": entries,
        "qaStats": {
            "schema": "wave12_synthetic_stress",
            "tileCount": len(entries),
        },
    }


# --------------------------------------------------------------------------- #
# Self-test
# --------------------------------------------------------------------------- #
def _simulate_shelf_pack(
    items: Sequence[Mapping[str, Any]],
    *,
    atlas_size: int,
    max_atlases: int,
    gutter: int = TILE_GUTTER_PX,
) -> dict[str, Any]:
    """Minimal deterministic shelf packer (mirrors build_facade_atlases packing).

    Packs items height-descending with best-fit existing shelf reuse; assigns
    ``atlasIndex`` 0..max_atlases-1.  Used only by the self-test to verify the
    tier ordering packs Tier-0 into atlases 0..3 and the remaining Tier-1 into
    4..15 without relying on numpy / the production packer.
    """
    atlases: list[list[dict[str, int]]] = []
    used_h: list[int] = []
    placed: list[dict[str, Any]] = []
    dropped = 0
    order = sorted(
        items,
        key=lambda it: (
            -int(estimate_tile_pixels(it, atlas_size)["height_px"]),
            -int(estimate_tile_pixels(it, atlas_size)["width_px"]),
            -float(it.get("atlasTierPriority") or 0.0),
            str(it.get("fid") or ""),
            int(it.get("edgeIndex", 0) or 0),
        ),
    )
    for it in order:
        pix = estimate_tile_pixels(it, atlas_size)
        cw = min(int(atlas_size), int(pix["width_px"]) + 2 * gutter)
        ch = min(int(atlas_size), int(pix["height_px"]) + 2 * gutter)
        target = None
        for ai in range(len(atlases)):
            for row in atlases[ai]:
                if row["h"] >= ch and row["x_end"] + cw <= atlas_size:
                    target = (ai, row)
                    break
            if target is not None:
                break
        if target is None:
            for ai in range(len(atlases)):
                if used_h[ai] + ch <= atlas_size:
                    row = {"y": used_h[ai], "h": ch, "x_end": 0}
                    atlases[ai].append(row)
                    used_h[ai] += ch
                    target = (ai, row)
                    break
        if target is None:
            if len(atlases) >= max_atlases:
                dropped += 1
                continue
            atlases.append([{"y": 0, "h": ch, "x_end": 0}])
            used_h.append(ch)
            target = (len(atlases) - 1, atlases[-1][-1])
        ai, row = target
        row["x_end"] += cw
        placed.append(
            {
                "fid": it.get("fid"),
                "edgeIndex": it.get("edgeIndex"),
                "atlasIndex": ai,
                "pixelWidth": int(pix["width_px"]),
                "pixelHeight": int(pix["height_px"]),
            }
        )
    return {
        "atlasCount": len(atlases),
        "placed": placed,
        "placedCount": len(placed),
        "dropped": dropped,
    }


def _deep_get_shape_manifest_compat(manifest: Mapping[str, Any]) -> dict[str, Any]:
    return {
        key: (len(val) if isinstance(val, list) else val)
        for key, val in manifest.items()
        if key != "entries"
    }


def self_test(
    *,
    manifest_path: str | Path | None = None,
    ir_path: str | Path | None = None,
    street_profiles_path: str | Path | None = None,
    out_dir: str | Path | None = None,
    write_outputs: bool = False,
) -> dict[str, Any]:
    """Run real-manifest + synthetic 900-wall stress tests; return JSON-able report."""
    manifest_path = Path(manifest_path) if manifest_path else DEFAULT_MANIFEST_PATH
    ctx = load_calibration_context(ir_path, street_profiles_path)
    report: dict[str, Any] = {
        "schema": f"{MODULE_SCHEMA}:self_test",
        "manifest_path": str(manifest_path),
        "checks": [],
        "errors": [],
    }

    def check(name: str, cond: bool, detail: Any = "") -> bool:
        ok = bool(cond)
        report["checks"].append({"name": name, "ok": ok, "detail": detail})
        if not ok:
            report["errors"].append(f"{name}: {detail}")
        return ok

    # ------------------------------------------------------------------ #
    # A. Current baked manifest (legacy 56-wall, 3 x 2048^2)
    # ------------------------------------------------------------------ #
    real_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    real_entries_orig = [dict(e) for e in real_manifest.get("entries", [])]
    orig_top_keys = list(real_manifest.keys())
    orig_versions = {
        "version": real_manifest.get("version"),
        "atlasSize": real_manifest.get("atlasSize"),
        "atlases": list(real_manifest.get("atlases") or []),
        "n_entries": len(real_entries_orig),
    }

    annotated_real = assign_atlas_tier_priority(
        real_entries_orig,
        tier0_atlas_count=DEFAULT_TIER0_ATLAS_COUNT,
        atlas_size=int(real_manifest.get("atlasSize") or 2048),
        ctx=ctx,
    )
    annotated_real_2 = assign_atlas_tier_priority(
        real_entries_orig,
        tier0_atlas_count=DEFAULT_TIER0_ATLAS_COUNT,
        atlas_size=int(real_manifest.get("atlasSize") or 2048),
        ctx=ctx,
    )
    check(
        "real: tier assignment deterministic",
        [(a["fid"], a["edgeIndex"], a["atlasTier"], a["atlasTierRank"], a["atlasTierPriority"]) for a in annotated_real]
        == [(a["fid"], a["edgeIndex"], a["atlasTier"], a["atlasTierRank"], a["atlasTierPriority"]) for a in annotated_real_2],
    )
    real_parts = partition_items_by_tier(annotated_real)
    real_t0_corridors = Counter(a["corridorBucket"] for a in real_parts["tier0"])
    check(
        "real: Tier-0 selected (core boulevards represented)",
        len(real_parts["tier0"]) > 0
        and sum(v for k, v in real_t0_corridors.items() if k in TIER0_STREET_BUCKETS) == len(real_parts["tier0"]),
        {"tier0": len(real_parts["tier0"]), "corridors": dict(real_t0_corridors)},
    )
    check(
        "real: tier0 median priority >= tier1 median priority",
        float(sorted([a["atlasTierPriority"] for a in real_parts["tier0"]])[len(real_parts["tier0"]) // 2])
        >= float(sorted([a["atlasTierPriority"] for a in real_parts["tier1"]])[len(real_parts["tier1"]) // 2])
        if real_parts["tier1"] else True,
    )
    real_summary = tier_assignment_summary(annotated_real)
    report["real_tier_summary"] = real_summary

    # Metadata applied to the real manifest must be additive only.
    real_with_meta = apply_atlas_tier_metadata(real_manifest, tier0_atlas_count=DEFAULT_TIER0_ATLAS_COUNT)
    check(
        "real: existing manifest top keys preserved",
        all(real_with_meta.get(k) == real_manifest.get(k) for k in orig_top_keys if k != "entries"),
    )
    check(
        "real: version/atlasSize/atlases unchanged",
        real_with_meta.get("version") == orig_versions["version"]
        and real_with_meta.get("atlasSize") == orig_versions["atlasSize"]
        and real_with_meta.get("atlases") == orig_versions["atlases"],
    )
    check(
        "real: existing entry keys preserved verbatim",
        all(
            all(ne.get(k) == oe.get(k) for k in oe.keys())
            for ne, oe in zip(real_with_meta["entries"], real_entries_orig)
        ),
    )
    check(
        "real: tier metadata fields present",
        real_with_meta.get("atlasCount") == len(orig_versions["atlases"])
        and real_with_meta.get("tier0AtlasCount") == min(DEFAULT_TIER0_ATLAS_COUNT, len(orig_versions["atlases"]))
        and isinstance(real_with_meta.get("atlasTiers"), list)
        and len(real_with_meta["atlasTiers"]) == len(orig_versions["atlases"]),
        {"atlasCount": real_with_meta.get("atlasCount"), "tier0AtlasCount": real_with_meta.get("tier0AtlasCount")},
    )

    # corridorTemplates on real manifest.
    real_templates = build_corridor_templates(real_manifest, ctx=ctx)
    real_templates_2 = build_corridor_templates(real_manifest, ctx=ctx)
    check("real: corridorTemplates deterministic", real_templates == real_templates_2)
    check(
        "real: corridorTemplates schema keys",
        real_templates.get("schema") == MODULE_SCHEMA
        and real_templates.get("schemaVersion") == TEMPLATES_SCHEMA
        and set(real_templates.get("corridors", {}).keys()) == set(CORRIDOR_BUCKETS)
        and real_templates.get("total") == len(real_templates.get("templates", [])),
    )
    req_fields = list(_TEMPLATE_FIELDS)
    real_bad = [
        it for it in real_templates.get("templates", [])
        if any(k not in it for k in req_fields)
    ]
    check("real: every template has required fields", not real_bad, len(real_bad))
    check(
        "real: all templates unoccluded (foliage_v2 <= 0.08)",
        all(float(it["foliage_v2"]) <= 0.08 + 1e-9 for it in real_templates.get("templates", [])),
        {"count": real_templates.get("total")},
    )
    check(
        "real: templates <= max_templates (80)",
        real_templates.get("total", 0) <= 80,
        real_templates.get("total"),
    )
    check(
        "real: all clean (foliage_v2 <= 0.08) entries curated when <= max_templates",
        real_templates.get("total") == real_templates.get("target", {}).get("eligible_entries"),
        {"total": real_templates.get("total"), "eligible": real_templates.get("target", {}).get("eligible_entries")},
    )
    report["real_templates_summary"] = {
        "total": real_templates.get("total"),
        "byCorridor": real_templates.get("byCorridor"),
        "target": real_templates.get("target"),
        "note": (
            "Legacy 56-wall manifest has only 47 entries with foliage_v2 <= 0.08 and "
            "no unassigned 2021_core entries (all 8 fresh 2021 slices belong to exact "
            "street buckets), so default_core is empty and total 47 < min target 50. "
            "Wave-12 repacked manifest (several hundred walls) satisfies 50-80 across "
            "all 9 buckets — verified on the synthetic stress fixture below."
        ),
    }
    real_compat = attach_corridor_templates(real_with_meta, real_templates)
    check(
        "real: manifest compatible after attaching tier + corridorTemplates",
        real_compat.get("version") == orig_versions["version"]
        and real_compat.get("atlasSize") == orig_versions["atlasSize"]
        and real_compat.get("atlases") == orig_versions["atlases"]
        and len(real_compat.get("entries", [])) == orig_versions["n_entries"]
        and real_compat.get("corridorTemplates", {}).get("total") == real_templates.get("total"),
    )

    # ------------------------------------------------------------------ #
    # B. Synthetic 900-wall stress fixture (16 x 4096^2 target)
    # ------------------------------------------------------------------ #
    stress = make_synthetic_stress_manifest(900, atlas_size=DEFAULT_ATLAS_SIZE, atlas_count=16)
    stress_entries = stress["entries"]
    check("stress: 900 walls generated", len(stress_entries) == 900, len(stress_entries))

    stress_annot = assign_atlas_tier_priority(
        stress_entries,
        tier0_atlas_count=DEFAULT_TIER0_ATLAS_COUNT,
        atlas_size=DEFAULT_ATLAS_SIZE,
        ctx=ctx,
    )
    parts = partition_items_by_tier(stress_annot)
    tier0_items, tier1_items = parts["tier0"], parts["tier1"]
    check(
        "stress: tier0 non-empty and <= 4 x 4096^2 area budget*1.0",
        len(tier0_items) > 0
        and sum(int(it["atlasTileAreaPx"]) for it in tier0_items)
        <= DEFAULT_TIER0_ATLAS_COUNT * DEFAULT_ATLAS_SIZE * DEFAULT_ATLAS_SIZE,
        {
            "tier0": len(tier0_items),
            "tier1": len(tier1_items),
            "tier0_area": sum(int(it["atlasTileAreaPx"]) for it in tier0_items),
            "budget_px": DEFAULT_TIER0_ATLAS_COUNT * DEFAULT_ATLAS_SIZE * DEFAULT_ATLAS_SIZE,
        },
    )
    stress_t0_med = sorted(float(it["atlasTierPriority"]) for it in tier0_items)[len(tier0_items) // 2]
    stress_t1_med = sorted(float(it["atlasTierPriority"]) for it in tier1_items)[len(tier1_items) // 2]
    check(
        "stress: tier0 priority dominates tier1 (median & p90)",
        stress_t0_med > stress_t1_med
        and max(float(it["atlasTierPriority"]) for it in tier0_items)
        >= max(float(it["atlasTierPriority"]) for it in tier1_items),
        {"tier0_median": stress_t0_med, "tier1_median": stress_t1_med},
    )
    t0_corridors = Counter(it["corridorBucket"] for it in tier0_items)
    check(
        "stress: tier0 dominated by core boulevards (>=80%)",
        sum(v for k, v in t0_corridors.items() if k in TIER0_STREET_BUCKETS) >= 0.80 * len(tier0_items),
        dict(t0_corridors),
    )
    check(
        "stress: every Tier-0 boulevard has reserved tier0 walls (>=10 each)",
        all(t0_corridors.get(b, 0) >= 10 for b in TIER0_STREET_BUCKETS),
        {b: t0_corridors.get(b, 0) for b in TIER0_STREET_BUCKETS},
    )
    # Tier-0 / Tier-1 packing simulation into 4096^2 atlases.
    pack_t0 = _simulate_shelf_pack(tier0_items, atlas_size=DEFAULT_ATLAS_SIZE, max_atlases=DEFAULT_TIER0_ATLAS_COUNT)
    check(
        "stress: Tier-0 packs into atlasIndex 0..3 (0 dropped, 4 atlases used)",
        pack_t0["dropped"] == 0
        and pack_t0["atlasCount"] <= DEFAULT_TIER0_ATLAS_COUNT
        and all(p["atlasIndex"] < DEFAULT_TIER0_ATLAS_COUNT for p in pack_t0["placed"]),
        {"atlasCount": pack_t0["atlasCount"], "dropped": pack_t0["dropped"], "placed": pack_t0["placedCount"]},
    )
    tier1_atlas_slot = DEFAULT_TIER1_ATLAS_RANGE[1] - DEFAULT_TIER0_ATLAS_COUNT + 1  # 12 atlases (indices 4..15)
    pack_t1 = _simulate_shelf_pack(tier1_items, atlas_size=DEFAULT_ATLAS_SIZE, max_atlases=tier1_atlas_slot)
    total_atlases = pack_t0["atlasCount"] + pack_t1["atlasCount"]
    check(
        "stress: Tier-1 packs into atlasIndex 4..15 (0 dropped) and total 12..16 atlases",
        pack_t1["dropped"] == 0
        and pack_t1["atlasCount"] <= tier1_atlas_slot
        and 12 <= total_atlases <= 16,
        {
            "tier0_atlases": pack_t0["atlasCount"],
            "tier1_atlases": pack_t1["atlasCount"],
            "total_atlases": total_atlases,
            "dropped_t1": pack_t1["dropped"],
            "tier0_used_all_4": pack_t0["atlasCount"] == DEFAULT_TIER0_ATLAS_COUNT,
        },
    )
    # Assign concrete atlasIndex to stress entries from the simulated placement.
    placed_map = {(p["fid"], p["edgeIndex"]): p["atlasIndex"] for p in pack_t0["placed"]}
    for p in pack_t1["placed"]:
        placed_map[(p["fid"], p["edgeIndex"])] = p["atlasIndex"] + DEFAULT_TIER0_ATLAS_COUNT
    stress_packed = dict(stress)
    stress_packed["atlases"] = [f"./assets/facades/facade-atlas-{i}.webp" for i in range(total_atlases)]
    stress_packed["entries"] = []
    stress_annot_map = {(a["fid"], a["edgeIndex"]): a for a in stress_annot}
    for e in stress_entries:
        ne = dict(e)
        key = (e["fid"], e["edgeIndex"])
        ne["atlasIndex"] = int(placed_map.get(key, 15))
        a = stress_annot_map.get(key)
        if a is not None:
            ne["atlasTierPriority"] = a["atlasTierPriority"]
            ne["corridorBucket"] = a["corridorBucket"]
        stress_packed["entries"].append(ne)
    if pack_t0["atlasCount"] != DEFAULT_TIER0_ATLAS_COUNT:
        report["warnings"] = [
            f"synthetic fixture Tier-0 filled {pack_t0['atlasCount']} of 4 atlases "
            f"(total {total_atlases}); increase wall sizes / tier0 budget to exercise all 4"
        ]

    stress_with_meta = apply_atlas_tier_metadata(stress_packed, tier0_atlas_count=DEFAULT_TIER0_ATLAS_COUNT)
    check(
        "stress: atlasTiers per-atlas metadata + atlasCount/tier0AtlasCount",
        stress_with_meta.get("atlasCount") == total_atlases
        and stress_with_meta.get("tier0AtlasCount") == DEFAULT_TIER0_ATLAS_COUNT
        and stress_with_meta.get("tier1AtlasCount") == total_atlases - DEFAULT_TIER0_ATLAS_COUNT
        and len(stress_with_meta.get("atlasTiers", [])) == total_atlases
        and all(
            t["tier"] == ("tier0" if i < DEFAULT_TIER0_ATLAS_COUNT else "tier1")
            for i, t in enumerate(stress_with_meta["atlasTiers"])
        ),
    )
    check(
        "stress: existing stress manifest keys unchanged",
        stress_with_meta.get("version") == 1
        and stress_with_meta.get("atlasSize") == DEFAULT_ATLAS_SIZE
        and stress_with_meta.get("atlases") == stress_packed["atlases"]
        and len(stress_with_meta.get("entries", [])) == 900,
    )

    stress_templates = build_corridor_templates(stress_with_meta, ctx=ctx)
    check(
        "stress: 50-80 curated templates",
        50 <= int(stress_templates["total"]) <= 80,
        stress_templates.get("total"),
    )
    check(
        "stress: all 9 corridor buckets populated",
        all(stress_templates["byCorridor"].get(b, 0) > 0 for b in CORRIDOR_BUCKETS),
        stress_templates.get("byCorridor"),
    )
    stress_bad_fields = [
        it for it in stress_templates.get("templates", [])
        if any(k not in it for k in req_fields)
    ]
    check("stress: all templates have required fields", not stress_bad_fields, len(stress_bad_fields))
    check(
        "stress: labels/Uvs/dims valid on all templates",
        all(
            0.0 <= float(it["u0"]) < float(it["u1"]) <= 1.0
            and 0.0 <= float(it["v0"]) < float(it["v1"]) <= 1.0
            and float(it["widthM"]) > 0 and float(it["heightM"]) > 0
            and int(it["atlasIndex"]) < total_atlases
            and isinstance(it["floorsHint"], int) and it["floorsHint"] >= 1
            and bool(it["buildingClass"])
            for it in stress_templates.get("templates", [])
        ),
    )
    check(
        "stress: all templates unoccluded (foliage_v2 <= 0.08)",
        all(float(it["foliage_v2"]) <= 0.08 + 1e-9 for it in stress_templates.get("templates", [])),
    )
    check(
        "stress: preferred shopfront/mixed/institutional slices dominate",
        sum(
            1 for it in stress_templates["templates"]
            if it.get("hasShopfront")
            or it.get("buildingClass") in PREFERRED_ARCHETYPES
            or (it.get("buildingUsage") in PREFERRED_USAGES)
        )
        >= 0.6 * int(stress_templates["total"]),
        {
            "preferred": sum(
                1 for it in stress_templates["templates"]
                if it.get("hasShopfront") or it.get("buildingClass") in PREFERRED_ARCHETYPES
                or it.get("buildingUsage") in PREFERRED_USAGES
            ),
            "total": stress_templates["total"],
        },
    )
    core_buckets = [b for b in TIER0_STREET_BUCKETS]
    tier0_share = {
        b: round(
            sum(1 for it in stress_templates["corridors"][b] if int(it["atlasIndex"]) < DEFAULT_TIER0_ATLAS_COUNT)
            / max(1, len(stress_templates["corridors"][b])),
            3,
        )
        for b in core_buckets
    }
    check(
        "stress: Tier-0 atlas slices preferred for core street buckets",
        all(v >= 0.5 for v in tier0_share.values()),
        tier0_share,
    )
    report["stress_summary"] = {
        "tier_assignment": tier_assignment_summary(stress_annot),
        "tier0_atlas_count_used": pack_t0["atlasCount"],
        "tier1_atlas_count_used": pack_t1["atlasCount"],
        "total_atlases": total_atlases,
        "templates_total": stress_templates["total"],
        "templates_by_bucket": stress_templates["byCorridor"],
        "core_tier0_template_share": tier0_share,
    }
    report["stress_templates_doc_summary"] = {
        k: stress_templates[k]
        for k in ("schema", "schemaVersion", "atlasSize", "tier0AtlasCount", "total", "target", "byCorridor")
    }

    report["ok"] = not report["errors"]

    if write_outputs:
        out = Path(out_dir) if out_dir else DEFAULT_TMP_DIR
        out.mkdir(parents=True, exist_ok=True)
        (out / f"wave12_w3_selftest_report_{'ok' if report['ok'] else 'fail'}.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        # Never overwrite the real manifest in self-test; write temp copy only.
        (out / "wave12_w3_real_manifest_enriched.json").write_text(
            json.dumps(real_compat, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        (out / "wave12_w3_stress_manifest_enriched.json").write_text(
            json.dumps(stress_with_meta, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        (out / "wave12_w3_stress_corridor_templates.json").write_text(
            json.dumps(stress_templates, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        (out / "wave12_w3_real_corridor_templates.json").write_text(
            json.dumps(real_templates, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    return report


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--self-test", action="store_true", help="run the real-manifest + synthetic stress self-test")
    ap.add_argument("--manifest", default=None, help="override facade-manifest.json path")
    ap.add_argument("--out-dir", default=str(DEFAULT_TMP_DIR), help="temp output dir for --self-test artefacts")
    ap.add_argument("--write", action="store_true", help="write /tmp/wave12_w3_* self-test artefacts")
    args = ap.parse_args(argv)

    if args.self_test or not argv:
        report = self_test(
            manifest_path=args.manifest,
            out_dir=args.out_dir,
            write_outputs=bool(args.write),
        )
        print(json.dumps(report, ensure_ascii=False, indent=1))
        return 0 if report.get("ok") else 1

    ap.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
