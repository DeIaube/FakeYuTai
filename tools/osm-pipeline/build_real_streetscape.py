#!/usr/bin/env python3
"""Merge the harvested Yutai streetscape zones into the runtime data module.

Inputs
------
* ``config/region.toml`` -- canonical WGS-84 origin and urban bounds.
* ``/tmp/yutai-real-harvest-zone-*.json`` -- the 7 real harvest zones.

Outputs
-------
* ``src/data/yutaiRealStreetscape.ts`` -- static POI + corridor profile data and
  lookup helpers.
* ``/tmp/yutai-real-streetscape-summary.json`` -- complete verification summary.

The projection origin, bounds and project arguments are always read from the
region config at runtime.  Nothing in this file hardcodes an origin or a
concrete projection string.
"""

from __future__ import annotations

import argparse
import collections
import datetime as dt
import glob
import json
import math
import re
import sys
import tomllib
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_REGION_PATH = REPO_ROOT / "config" / "region.toml"
DEFAULT_ZONE_GLOB = "/tmp/yutai-real-harvest-zone-*.json"
DEFAULT_TS_PATH = REPO_ROOT / "src" / "data" / "yutaiRealStreetscape.ts"
DEFAULT_SUMMARY_PATH = Path("/tmp/yutai-real-streetscape-summary.json")

POI_MIN_COUNT = 1000
NEAR_DUPLICATE_RADIUS_M = 20.0
PROJECTION_GATE_TOLERANCE_M = 2.0
PROJECTION_TARGET_TOLERANCE_M = 0.5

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

# 孝贤大道 (the northern spine / 湖陵二路北段) must be checked before the
# generic 湖陵二路 aliases, matching the verifier's matching order.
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

REQUIRED_CATEGORIES: tuple[str, ...] = (
    "shops",
    "banks",
    "hospitals_pharmacies",
    "schools",
    "hotels",
    "supermarkets",
    "restaurants",
    "hardware_building_materials",
    "residential_compound_gates",
    "government_public_institutions",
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

RAW_CATEGORY_MAP: dict[str, str] = {
    "shop": "shops",
    "store": "shops",
    "retail": "shops",
    "auto": "shops",
    "telecom": "shops",
    "gas_station": "shops",
    "other": "shops",
    "mall": "shops",
    "bank": "banks",
    "atm": "banks",
    "hospital": "hospitals_pharmacies",
    "pharmacy": "hospitals_pharmacies",
    "clinic": "hospitals_pharmacies",
    "school": "schools",
    "kindergarten": "schools",
    "hotel": "hotels",
    "supermarket": "supermarkets",
    "restaurant": "restaurants",
    "food": "restaurants",
    "hardware": "hardware_building_materials",
    "building_materials": "hardware_building_materials",
    "residential_gate": "residential_compound_gates",
    "residential": "residential_compound_gates",
    "government": "government_public_institutions",
    "civic": "government_public_institutions",
    "public_institution": "government_public_institutions",
}

# The primary/profile anchor section for each required major corridor.
# (zone_id, road-name substring; exact matches win over substring matches)
PRIMARY_PROFILE_SOURCE: dict[str, tuple[int, str]] = {
    "观鱼大街": (1, "观鱼大街"),
    "湖陵二路": (2, "南段"),
    "建设路": (3, "建设路"),
    "湖凌三路": (4, "北段"),
    "孝贤大道": (5, "孝贤大道"),
    "湖陵一路": (6, "湖陵一路"),
    "湖陵四路": (6, "湖陵四路"),
    "北环路": (6, "北环路"),
    "鱼新一路": (7, "鱼新一路"),
    "鱼新二路": (7, "鱼新二路"),
}


# --------------------------------------------------------------------------- #
# Projection (origin/proj input parsed from config/region.toml)
# --------------------------------------------------------------------------- #


class RegionProjection:
    """WGS-84 lon/lat <-> local metres (x east, z south), AEQD from region config."""

    def __init__(self, lon0: float, lat0: float) -> None:
        self.lon0 = float(lon0)
        self.lat0 = float(lat0)
        self.proj4 = (
            f"+proj=aeqd +lat_0={self.lat0} +lon_0={self.lon0} "
            "+datum=WGS84 +units=m +no_defs"
        )
        self.method = "ellipsoidal-local-fallback"
        self._fwd = None
        self._inv = None
        try:
            from pyproj import Transformer  # type: ignore

            self._fwd = Transformer.from_crs("EPSG:4326", self.proj4, always_xy=True)
            self._inv = Transformer.from_crs(self.proj4, "EPSG:4326", always_xy=True)
            self.method = "pyproj-aeqd"
        except Exception:
            lat_rad = math.radians(self.lat0)
            self._m_per_rad_lat = (
                6367449.1458
                - 16038.5087 * math.cos(2 * lat_rad)
                + 16.8326 * math.cos(4 * lat_rad)
            )
            self._m_per_rad_lon = (
                6378137.0 / math.sqrt(1 - 0.00669437999014 * math.sin(lat_rad) ** 2)
            ) * math.cos(lat_rad)

    def to_local(self, lon: float, lat: float) -> tuple[float, float]:
        if self._fwd is not None:
            x_east, y_north = self._fwd.transform(float(lon), float(lat))
            return float(x_east), float(-y_north)
        dx = math.radians(float(lon) - self.lon0) * self._m_per_rad_lon
        dy = math.radians(float(lat) - self.lat0) * self._m_per_rad_lat
        return dx, -dy


def _finite(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def load_region_config(path: Path) -> tuple[dict[str, Any], RegionProjection, dict[str, float], dict[str, float]]:
    with path.open("rb") as fh:
        region = tomllib.load(fh)
    origin = region.get("origin_wgs84") or {}
    if not _finite(origin.get("lon")) or not _finite(origin.get("lat")):
        raise RuntimeError(f"origin_wgs84 lon/lat missing or invalid in {path}")
    proj = RegionProjection(float(origin["lon"]), float(origin["lat"]))

    def local_bbox(section: dict[str, Any]) -> dict[str, float]:
        if not all(_finite(section.get(k)) for k in ("min_lon", "min_lat", "max_lon", "max_lat")):
            raise RuntimeError(f"incomplete bounds section in {path}")
        xs: list[float] = []
        zs: list[float] = []
        for lon in (float(section["min_lon"]), float(section["max_lon"])):
            for lat in (float(section["min_lat"]), float(section["max_lat"])):
                x, z = proj.to_local(lon, lat)
                xs.append(x)
                zs.append(z)
        return {
            "min_x": min(xs),
            "max_x": max(xs),
            "min_z": min(zs),
            "max_z": max(zs),
        }

    horizon = local_bbox(region.get("horizon") or {})
    core = local_bbox(region.get("core") or {})
    return region, proj, horizon, core


# --------------------------------------------------------------------------- #
# Normalization helpers
# --------------------------------------------------------------------------- #


def norm_corridor_text(value: Any) -> str:
    return re.sub(r"[\s_\-–—()（）\[\]【】]+", "", str(value or "").lower())


def canonical_corridor(value: Any) -> str | None:
    text = norm_corridor_text(value)
    if not text:
        return None
    for canonical in CORRIDOR_MATCH_ORDER:
        for alias in CORRIDOR_ALIASES[canonical]:
            if norm_corridor_text(alias) in text:
                return canonical
    return None


def canonical_category(raw_category: Any) -> str:
    raw = str(raw_category or "").strip().lower()
    if raw in CATEGORY_LABELS:
        return raw
    if raw in RAW_CATEGORY_MAP:
        return RAW_CATEGORY_MAP[raw]
    for key, mapped in RAW_CATEGORY_MAP.items():
        if key and key in raw:
            return mapped
    return "shops"


def capture_date_int(value: Any) -> int:
    digits = re.sub(r"\D", "", str(value or ""))
    if len(digits) >= 8:
        return int(digits[:8])
    if len(digits) >= 6:
        return int(digits[:6] + "00")
    return 0


def capture_date_str(value: Any) -> str:
    digits = re.sub(r"\D", "", str(value or ""))
    return digits[:8] if len(digits) >= 8 else digits


def round_coord(value: float) -> float:
    return float(round(float(value), 3))


def safe_mean(values: list[float]) -> float | None:
    return (sum(values) / len(values)) if values else None


def percentile(values: list[float], fraction: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    pos = (len(ordered) - 1) * fraction
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return ordered[lo]
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo)


def round_or_none(value: float | None, digits: int = 6) -> float | None:
    return round(value, digits) if value is not None else None


# --------------------------------------------------------------------------- #
# Loading / merging
# --------------------------------------------------------------------------- #


def zone_sort_key(path: Path) -> tuple[int, str]:
    match = re.search(r"zone-(\d+)", path.name)
    return (int(match.group(1)) if match else 9999, path.name)


def load_zones(pattern: str) -> list[dict[str, Any]]:
    paths: list[Path] = []
    if any(ch in pattern for ch in "*?["):
        paths = sorted((Path(p) for p in glob.glob(pattern)), key=zone_sort_key)
    else:
        paths = [Path(pattern)]
    zones: list[dict[str, Any]] = []
    for path in paths:
        with path.open("r", encoding="utf-8") as fh:
            doc = json.load(fh)
        if not isinstance(doc, dict):
            raise RuntimeError(f"zone file is not a JSON object: {path}")
        doc["_path"] = str(path)
        zones.append(doc)
    if not zones:
        raise RuntimeError(f"no harvest zone files matched: {pattern}")
    return zones


def poi_selection_key(poi: dict[str, Any]) -> tuple[Any, ...]:
    road_name = str(poi.get("roadName") or "")
    return (
        -capture_date_int(poi.get("captureDate")),
        0 if canonical_corridor(road_name) is not None else 1,
        int(poi.get("_zoneId") or 0),
        str(poi.get("id") or ""),
    )


def optional_signage_fields(records: list[dict[str, Any]]) -> dict[str, Any]:
    """Preserve any harvested signage metadata fields when present."""
    out: dict[str, Any] = {}
    aliases = {
        "signageColor": ("signageColor", "signage_color", "signColor", "sign_color"),
        "signageSubtitle": ("signageSubtitle", "signage_subtitle", "signSubtitle", "sign_subtitle", "subtitle"),
        "signageText": ("signageText", "signage_text", "signText", "sign_text"),
    }
    for out_key, keys in aliases.items():
        for rec in records:
            found = False
            for key in keys:
                val = rec.get(key)
                if isinstance(val, str) and val.strip():
                    out[out_key] = val
                    found = True
                    break
            if found:
                break
    for rec in records:
        if isinstance(rec.get("signage"), dict) and rec["signage"]:
            out["signage"] = rec["signage"]
            break
    return out


def merge_poi_cluster(
    cluster: list[dict[str, Any]],
    proj: RegionProjection,
) -> tuple[dict[str, Any], float]:
    ordered = sorted(cluster, key=poi_selection_key)
    base = ordered[0]
    name = str(base.get("name") or "").strip()
    raw_category = str(base.get("category") or "").strip()
    category = canonical_category(raw_category)
    lon = float(base["lon"])
    lat = float(base["lat"])
    x_exact, z_exact = proj.to_local(lon, lat)
    x = round_coord(x_exact)
    z = round_coord(z_exact)
    residual = math.hypot(x - x_exact, z - z_exact)

    road_name = str(base.get("roadName") or "").strip()
    address = str(base.get("address") or "").strip()
    if not address:
        for rec in ordered[1:]:
            addr = str(rec.get("address") or "").strip()
            if addr:
                address = addr
                break

    record: dict[str, Any] = {
        "id": str(base.get("id") or f"poi-{len(ordered)}"),
        "name": name,
        "category": category,
        "categoryLabel": CATEGORY_LABELS[category],
        "sourceCategory": raw_category,
        "roadName": road_name,
        "corridor": canonical_corridor(road_name),
        "address": address,
        "source": str(base.get("source") or ""),
        "lon": lon,
        "lat": lat,
        "x": x,
        "z": z,
        "captureDate": capture_date_str(base.get("captureDate")),
        "sid": str(base.get("sid") or ""),
    }

    if len(ordered) > 1:
        record["mergedCount"] = len(ordered)
        sids: list[str] = []
        sources: list[str] = []
        alternate_roads: list[str] = []
        alternate_categories: list[str] = []
        for rec in ordered:
            sid = str(rec.get("sid") or "")
            if sid and sid not in sids:
                sids.append(sid)
            src = str(rec.get("source") or "")
            if src and src not in sources:
                sources.append(src)
            rn = str(rec.get("roadName") or "").strip()
            if rn and rn != road_name and rn not in alternate_roads:
                alternate_roads.append(rn)
            cat = str(rec.get("category") or "").strip()
            if cat and cat != raw_category and cat not in alternate_categories:
                alternate_categories.append(cat)
        if len(sids) > 1:
            record["mergedSids"] = sids
        if len(sources) > 1:
            record["mergedSources"] = sources
        if alternate_roads:
            record["alternateRoadNames"] = sorted(alternate_roads)
        if alternate_categories:
            record["alternateCategories"] = sorted(alternate_categories)

    record.update(optional_signage_fields(ordered))
    return record, residual


def dedupe_pois(
    raw_pois: list[dict[str, Any]],
    proj: RegionProjection,
) -> tuple[list[dict[str, Any]], dict[str, Any], float]:
    exact_groups = collections.Counter(
        (str(p.get("name") or "").strip(), round(float(p["x"])), round(float(p["z"])))
        for p in raw_pois
    )
    exact_duplicate_records = sum(v - 1 for v in exact_groups.values() if v > 1)

    by_name: dict[str, list[dict[str, Any]]] = collections.defaultdict(list)
    for poi in raw_pois:
        by_name[str(poi.get("name") or "").strip()].append(poi)

    merged_records: list[dict[str, Any]] = []
    near_duplicate_records = 0
    near_duplicate_groups = 0
    max_final_residual = 0.0
    for name in sorted(by_name.keys()):
        ordered = sorted(by_name[name], key=poi_selection_key)
        clusters: list[list[dict[str, Any]]] = []
        for poi in ordered:
            placed = False
            for cluster in clusters:
                anchor = sorted(cluster, key=poi_selection_key)[0]
                if math.hypot(float(poi["x"]) - float(anchor["x"]), float(poi["z"]) - float(anchor["z"])) <= NEAR_DUPLICATE_RADIUS_M:
                    cluster.append(poi)
                    placed = True
                    break
            if not placed:
                clusters.append([poi])
        for cluster in clusters:
            if len(cluster) > 1:
                near_duplicate_groups += 1
                # Exact duplicates inside this same-name cluster are counted separately.
                exact_keys = {
                    (str(p.get("name") or "").strip(), round(float(p["x"])), round(float(p["z"])))
                    for p in cluster
                }
                if len(exact_keys) < len(cluster):
                    near_duplicate_records += len(cluster) - len(exact_keys)
            rec, residual = merge_poi_cluster(cluster, proj)
            max_final_residual = max(max_final_residual, residual)
            merged_records.append(rec)

    total_removed = len(raw_pois) - len(merged_records)
    near_removed = max(0, total_removed - exact_duplicate_records)
    stats = {
        "rawPoiCount": len(raw_pois),
        "exactDuplicateRecordsRemoved": exact_duplicate_records,
        "nearDuplicateRecordsRemoved": near_removed,
        "sameNameClusterGroups": near_duplicate_groups,
        "nearDuplicateRadiusM": NEAR_DUPLICATE_RADIUS_M,
        "mergedPoiCount": len(merged_records),
    }
    return merged_records, stats, max_final_residual


# --------------------------------------------------------------------------- #
# Corridor profiles
# --------------------------------------------------------------------------- #


def build_profiles(
    zones: list[dict[str, Any]],
    poi_counts_by_corridor: dict[str, int],
) -> list[dict[str, Any]]:
    sections_by_corridor: dict[str, list[dict[str, Any]]] = {
        corridor: [] for corridor in REQUIRED_CORRIDORS
    }
    for zone in zones:
        zone_id = int(zone.get("zoneId") or 0)
        zone_name = str(zone.get("zoneName") or "")
        for raw_corridor in zone.get("corridors") or []:
            if not isinstance(raw_corridor, dict):
                continue
            road_name = str(raw_corridor.get("roadName") or "")
            canonical = canonical_corridor(road_name)
            if canonical is None:
                continue
            capture_date = capture_date_str(raw_corridor.get("captureDate"))
            section: dict[str, Any] = {
                "zoneId": zone_id,
                "zoneName": zone_name,
                "roadName": road_name,
                "captureDate": capture_date,
                "motorLanesPerSide": int(raw_corridor.get("motorLanesPerSide") or 0),
                "totalMotorLanes": int(raw_corridor.get("totalMotorLanes") or 0),
                "centerDivider": str(raw_corridor.get("centerDivider") or ""),
                "bikeLaneWidthM": float(raw_corridor.get("bikeLaneWidthM") or 0.0),
                "bikeSeparation": str(raw_corridor.get("bikeSeparation") or ""),
                "sidewalkColor": str(raw_corridor.get("sidewalkColor") or ""),
                "sidewalkWidthM": float(raw_corridor.get("sidewalkWidthM") or 0.0),
                "hasBikeGroundIcon": bool(raw_corridor.get("hasBikeGroundIcon", False)),
                "sampleSids": [str(s) for s in (raw_corridor.get("sampleSids") or [])],
                "notes": str(raw_corridor.get("notes") or ""),
                "fresh2021": capture_date.startswith("202107"),
            }
            sections_by_corridor[canonical].append(section)

    profiles: list[dict[str, Any]] = []
    for corridor in REQUIRED_CORRIDORS:
        sections = sections_by_corridor.get(corridor) or []
        if not sections:
            raise RuntimeError(f"no harvested corridor profile for required corridor {corridor}")
        priority_zone_id, road_token = PRIMARY_PROFILE_SOURCE[corridor]
        zone_candidates = [s for s in sections if int(s["zoneId"]) == priority_zone_id]
        exact = [s for s in zone_candidates if s["roadName"] == road_token]
        substr = [s for s in zone_candidates if road_token in s["roadName"]]
        primary = (exact or substr or zone_candidates or sorted(sections, key=lambda s: (-capture_date_int(s["captureDate"]), -len(s["sampleSids"]))))[0]
        latest_capture_date = max((s["captureDate"] for s in sections), key=capture_date_int)
        has_legacy = any(s["captureDate"].startswith("2016") for s in sections)
        profile: dict[str, Any] = {
            "corridor": corridor,
            "roadName": corridor,
            "captureDate": primary["captureDate"],
            "latestCaptureDate": latest_capture_date,
            "fresh2021": primary["captureDate"].startswith("202107"),
            "hasLegacy2016Sections": has_legacy,
            "motorLanesPerSide": primary["motorLanesPerSide"],
            "totalMotorLanes": primary["totalMotorLanes"],
            "centerDivider": primary["centerDivider"],
            "bikeLaneWidthM": primary["bikeLaneWidthM"],
            "bikeSeparation": primary["bikeSeparation"],
            "sidewalkColor": primary["sidewalkColor"],
            "sidewalkWidthM": primary["sidewalkWidthM"],
            "hasBikeGroundIcon": primary["hasBikeGroundIcon"],
            "sampleSids": primary["sampleSids"],
            "notes": primary["notes"],
            "poiCount": int(poi_counts_by_corridor.get(corridor, 0)),
            "sourceZoneIds": sorted({int(s["zoneId"]) for s in sections}),
            "sourceRoadNames": sorted({str(s["roadName"]) for s in sections}),
            "sections": sections,
        }
        profiles.append(profile)
    return profiles


# --------------------------------------------------------------------------- #
# Summary / TS output
# --------------------------------------------------------------------------- #


def canonicalize_pois_order(records: list[dict[str, Any]]) -> int:
    corridor_rank = {c: i for i, c in enumerate(REQUIRED_CORRIDORS)}
    records.sort(
        key=lambda r: (
            corridor_rank.get(r.get("corridor") or "", len(corridor_rank)),
            str(r.get("name") or ""),
            str(r.get("id") or ""),
        )
    )
    used_ids: set[str] = set()
    renamed = 0
    for record in records:
        original = str(record.get("id") or "")
        candidate = original
        suffix = 2
        while candidate in used_ids:
            candidate = f"{original}-{suffix}"
            suffix += 1
        if candidate != original:
            record["sourceId"] = original
            record["id"] = candidate
            renamed += 1
        used_ids.add(candidate)
    return renamed


def build_freshness(
    pois: list[dict[str, Any]],
    profiles: list[dict[str, Any]],
) -> dict[str, Any]:
    capture_hist: collections.Counter[str] = collections.Counter()
    ym_hist: collections.Counter[str] = collections.Counter()
    by_corridor: dict[str, list[dict[str, Any]]] = {c: [] for c in REQUIRED_CORRIDORS}
    missing = 0
    for poi in pois:
        cap = str(poi.get("captureDate") or "")
        if len(cap) != 8 or not cap.isdigit():
            missing += 1
        else:
            capture_hist[cap] += 1
            ym_hist[cap[:6]] += 1
        corridor = poi.get("corridor")
        if corridor in by_corridor:
            by_corridor[corridor].append(poi)
    valid_dates = sorted(capture_hist.keys())
    corridor_freshness: dict[str, Any] = {}
    for corridor in REQUIRED_CORRIDORS:
        items = by_corridor[corridor]
        caps = [str(p.get("captureDate") or "") for p in items if str(p.get("captureDate") or "")]
        hist = collections.Counter(caps)
        corridor_freshness[corridor] = {
            "poiCount": len(items),
            "histogram": dict(sorted(hist.items(), reverse=True)),
            "newestCaptureDate": max(caps) if caps else None,
            "oldestCaptureDate": min(caps) if caps else None,
            "count202107Plus": sum(1 for c in caps if c[:6] >= "202107"),
            "count2016": sum(1 for c in caps if c.startswith("2016")),
            "countPre202107": sum(1 for c in caps if c[:6] < "202107"),
        }
    profile_freshness = {
        p["corridor"]: {
            "captureDate": p["captureDate"],
            "latestCaptureDate": p["latestCaptureDate"],
            "fresh2021": p["fresh2021"],
            "hasLegacy2016Sections": p["hasLegacy2016Sections"],
            "sectionCount": len(p["sections"]),
            "sectionCaptureDates": [s["captureDate"] for s in p["sections"]],
        }
        for p in profiles
    }
    return {
        "policy": "max(sdata.TimeLine): 2021-07-05/06 on core corridors; 2016-03/04 retained only south of 西支河 / 鱼新一路 where no newer capture exists",
        "histogram": dict(sorted(capture_hist.items(), reverse=True)),
        "yearMonthHistogram": dict(sorted(ym_hist.items(), reverse=True)),
        "newestCaptureDate": valid_dates[-1] if valid_dates else None,
        "oldestCaptureDate": valid_dates[0] if valid_dates else None,
        "count202107Plus": sum(1 for c in capture_hist.elements() if c[:6] >= "202107"),
        "count2016": sum(1 for c in capture_hist.elements() if c.startswith("2016")),
        "countPre202107": sum(1 for c in capture_hist.elements() if c[:6] < "202107"),
        "missingCaptureDateCount": missing,
        "corridorFreshness": corridor_freshness,
        "profileFreshness": profile_freshness,
    }


def build_summary(
    region: dict[str, Any],
    region_path: Path,
    proj: RegionProjection,
    zones: list[dict[str, Any]],
    raw_pois: list[dict[str, Any]],
    pois: list[dict[str, Any]],
    dedupe_stats: dict[str, Any],
    raw_residuals: list[float],
    final_residual_max: float,
    final_residual_mean: float | None,
    horizon_bounds: dict[str, float],
    core_bounds: dict[str, float],
    profiles: list[dict[str, Any]],
    freshness: dict[str, Any],
    renamed_id_count: int,
) -> dict[str, Any]:
    category_counts = collections.Counter(p["category"] for p in pois)
    source_category_counts = collections.Counter(p["sourceCategory"] for p in pois)
    corridor_counts = collections.Counter(p["corridor"] for p in pois if p["corridor"])
    ordered_category_counts = {key: int(category_counts.get(key, 0)) for key in REQUIRED_CATEGORIES}
    ordered_corridor_counts = {key: int(corridor_counts.get(key, 0)) for key in REQUIRED_CORRIDORS}
    origin = region.get("origin_wgs84") or {}
    return {
        "schema": "yutai-real-streetscape-summary-v1",
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "generator": "tools/osm-pipeline/build_real_streetscape.py",
        "regionConfigPath": str(region_path),
        "originWgs84": {
            "lon": float(origin["lon"]),
            "lat": float(origin["lat"]),
            "alt": float(origin.get("alt", 0.0)),
            "name": origin.get("name"),
        },
        "projection": {
            "method": proj.method,
            "proj4": proj.proj4,
            "origin": {"lon": float(origin["lon"]), "lat": float(origin["lat"])},
            "axes": {"x": "east", "z": "south", "y": "up"},
        },
        "sourceZones": [
            {
                "zoneId": z.get("zoneId"),
                "zoneName": z.get("zoneName"),
                "file": z.get("_path"),
                "rawPoiCount": len(z.get("pois") or []),
                "rawStationCount": len(z.get("stations") or []),
                "rawCorridorCount": len(z.get("corridors") or []),
                "originRef": z.get("originRef"),
            }
            for z in zones
        ],
        "merge": {
            **dedupe_stats,
            "duplicateIdRecordsRenamed": renamed_id_count,
            "sourceCategoryCounts": dict(sorted(source_category_counts.items())),
        },
        "totalRawPois": len(raw_pois),
        "totalDeduped": len(pois),
        "totalDedupedPois": len(pois),
        "pois": pois,
        "categoryCounts": ordered_category_counts,
        "categoryLabels": CATEGORY_LABELS,
        "corridorCounts": ordered_corridor_counts,
        "corridorProfiles": profiles,
        "freshness": freshness,
        "coordinates": {
            "harvestedProjectionResidualMaxM": round(max(raw_residuals), 6) if raw_residuals else None,
            "harvestedProjectionResidualMeanM": round_or_none(safe_mean(raw_residuals), 6),
            "harvestedProjectionResidualP95M": round_or_none(percentile(raw_residuals, 0.95), 6),
            "finalProjectionResidualMaxM": round(final_residual_max, 6),
            "finalProjectionResidualMeanM": round_or_none(final_residual_mean, 6),
            "toleranceM": PROJECTION_TARGET_TOLERANCE_M,
            "gateToleranceM": PROJECTION_GATE_TOLERANCE_M,
            "urbanBoundsLocal": horizon_bounds,
            "coreBoundsLocal": core_bounds,
            "axis": "x=east, z=south, origin from config/region.toml",
        },
    }


TS_TYPES = """export type YutaiPoiCategory =
  | 'shops'
  | 'banks'
  | 'hospitals_pharmacies'
  | 'schools'
  | 'hotels'
  | 'supermarkets'
  | 'restaurants'
  | 'hardware_building_materials'
  | 'residential_compound_gates'
  | 'government_public_institutions';

export type YutaiCorridorName =
  | '观鱼大街'
  | '湖陵二路'
  | '建设路'
  | '湖凌三路'
  | '孝贤大道'
  | '湖陵一路'
  | '湖陵四路'
  | '北环路'
  | '鱼新一路'
  | '鱼新二路';

export const YUTAI_REQUIRED_CATEGORIES: readonly YutaiPoiCategory[] = [
  'shops',
  'banks',
  'hospitals_pharmacies',
  'schools',
  'hotels',
  'supermarkets',
  'restaurants',
  'hardware_building_materials',
  'residential_compound_gates',
  'government_public_institutions',
];

export const YUTAI_REQUIRED_CORRIDORS: readonly YutaiCorridorName[] = [
  '观鱼大街',
  '湖陵二路',
  '建设路',
  '湖凌三路',
  '孝贤大道',
  '湖陵一路',
  '湖陵四路',
  '北环路',
  '鱼新一路',
  '鱼新二路',
];

export interface YutaiRealPoi {
  /** Stable unique identifier derived from the harvested zone POI record. */
  id: string;
  name: string;
  /** Canonical required category bucket. */
  category: YutaiPoiCategory;
  categoryLabel: string;
  /** Original harvested category (preserved verbatim). */
  sourceCategory: string;
  /** Real harvested street/road name (preserved verbatim). */
  roadName: string;
  /** Canonical major corridor assignment, or null for side streets. */
  corridor: YutaiCorridorName | null;
  address: string;
  source: string;
  lon: number;
  lat: number;
  /** AEQD local metres: +X east, +Z south, projected from lon/lat. */
  x: number;
  z: number;
  /** Latest real streetview capture date (YYYYMMDD). */
  captureDate: string;
  sid: string;
  mergedCount?: number;
  mergedSids?: string[];
  mergedSources?: string[];
  alternateRoadNames?: string[];
  alternateCategories?: string[];
  signageColor?: string;
  signageSubtitle?: string;
  signageText?: string;
  signage?: Record<string, unknown>;
}

export interface YutaiCorridorSection {
  zoneId: number;
  zoneName: string;
  roadName: string;
  captureDate: string;
  motorLanesPerSide: number;
  totalMotorLanes: number;
  centerDivider: string;
  bikeLaneWidthM: number;
  bikeSeparation: string;
  sidewalkColor: string;
  sidewalkWidthM: number;
  hasBikeGroundIcon: boolean;
  sampleSids: string[];
  notes: string;
  fresh2021: boolean;
}

export interface YutaiCorridorProfile {
  corridor: YutaiCorridorName;
  roadName: string;
  captureDate: string;
  latestCaptureDate: string;
  fresh2021: boolean;
  hasLegacy2016Sections: boolean;
  motorLanesPerSide: number;
  totalMotorLanes: number;
  centerDivider: string;
  bikeLaneWidthM: number;
  bikeSeparation: string;
  sidewalkColor: string;
  sidewalkWidthM: number;
  hasBikeGroundIcon: boolean;
  sampleSids: string[];
  notes: string;
  poiCount: number;
  sourceZoneIds: number[];
  sourceRoadNames: string[];
  sections: YutaiCorridorSection[];
}

export interface YutaiNearbyPoiOptions {
  /** Maximum number of POIs returned (default 50). */
  limit?: number;
  /** Optional corridor name or alias filter. */
  corridor?: string;
  /** Optional category filter. */
  category?: YutaiPoiCategory | string;
}
"""

TS_HELPERS = """
const CORRIDOR_ALIAS_GROUPS: ReadonlyArray<readonly [YutaiCorridorName, readonly string[]]> = [
  ['孝贤大道', ['孝贤大道', '湖陵二路北段', '湖陵二路（北段）', '湖陵二路(北段)', 'huling2_north', 'xiaoxian', 'spine']],
  ['观鱼大街', ['观鱼大街', '观鱼大道', 'guanyu']],
  ['湖陵二路', ['湖陵二路', '湖凌二路', 'huling2']],
  ['建设路', ['建设路', 'jianshe']],
  ['湖凌三路', ['湖凌三路', '湖陵三路', 'huling3']],
  ['湖陵一路', ['湖陵一路', '湖凌一路', 'huling1']],
  ['湖陵四路', ['湖陵四路', '湖凌四路', 'huling4']],
  ['北环路', ['北环路', '滨湖大道', 'beihuan']],
  ['鱼新一路', ['鱼新一路', 'yuxin1']],
  ['鱼新二路', ['鱼新二路', 'yuxin2']],
];

function normalizeCorridorText(value: string): string {
  return value.toLowerCase().replace(/[\\s_\\-–—()（）\\[\\]【】]+/g, '');
}

/** Resolve a required corridor name from a canonical name, road name or alias. */
export function resolveYutaiCorridor(value: string): YutaiCorridorName | null {
  const normalized = normalizeCorridorText(value);
  if (!normalized) return null;
  for (const corridor of YUTAI_REQUIRED_CORRIDORS) {
    if (normalizeCorridorText(corridor) === normalized) return corridor;
  }
  for (const [corridor, aliases] of CORRIDOR_ALIAS_GROUPS) {
    for (const alias of aliases) {
      if (normalized.includes(normalizeCorridorText(alias))) return corridor;
    }
  }
  return null;
}

const REAL_POIS_BY_CORRIDOR = new Map<YutaiCorridorName, YutaiRealPoi[]>();
for (const poi of YUTAI_REAL_POIS) {
  const corridor = poi.corridor;
  if (corridor === null) continue;
  const bucket = REAL_POIS_BY_CORRIDOR.get(corridor);
  if (bucket) bucket.push(poi);
  else REAL_POIS_BY_CORRIDOR.set(corridor, [poi]);
}

const CORRIDOR_PROFILE_BY_CORRIDOR = new Map<YutaiCorridorName, YutaiCorridorProfile>();
for (const profile of YUTAI_CORRIDOR_PROFILES) {
  CORRIDOR_PROFILE_BY_CORRIDOR.set(profile.corridor, profile);
}

/** Fast lookup of real POIs assigned to a required major corridor (accepts aliases). */
export function getRealPoisByCorridor(corridor: string): YutaiRealPoi[] {
  const resolved = resolveYutaiCorridor(corridor);
  if (resolved === null) return [];
  return REAL_POIS_BY_CORRIDOR.get(resolved) ?? [];
}

/** Fast lookup of a required major corridor's verified cross-section profile. */
export function getCorridorProfile(corridor: string): YutaiCorridorProfile | undefined {
  const resolved = resolveYutaiCorridor(corridor);
  if (resolved === null) return undefined;
  return CORRIDOR_PROFILE_BY_CORRIDOR.get(resolved);
}

/** Find real POIs within `radiusM` local metres of `(x, z)`, nearest first. */
export function findNearbyRealPois(
  x: number,
  z: number,
  radiusM = 50,
  options: YutaiNearbyPoiOptions = {},
): YutaiRealPoi[] {
  if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(radiusM) || radiusM < 0) return [];
  const radiusSquared = radiusM * radiusM;
  const corridorFilter = options.corridor ? resolveYutaiCorridor(options.corridor) : null;
  if (options.corridor && corridorFilter === null) return [];
  const categoryFilter: string | null = options.category ?? null;
  const rawLimit = options.limit ?? 50;
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 50;
  const matches: Array<{ poi: YutaiRealPoi; distanceSquared: number }> = [];
  for (const poi of YUTAI_REAL_POIS) {
    if (corridorFilter !== null && poi.corridor !== corridorFilter) continue;
    if (categoryFilter !== null && poi.category !== categoryFilter) continue;
    const dx = poi.x - x;
    const dz = poi.z - z;
    const distanceSquared = dx * dx + dz * dz;
    if (distanceSquared > radiusSquared) continue;
    matches.push({ poi, distanceSquared });
  }
  matches.sort((a, b) => a.distanceSquared - b.distanceSquared);
  return matches.slice(0, limit).map((entry) => entry.poi);
}

export const YUTAI_REAL_POI_COUNT = YUTAI_REAL_POIS.length;
export const YUTAI_CORRIDOR_PROFILE_COUNT = YUTAI_CORRIDOR_PROFILES.length;
"""


def write_ts_module(
    path: Path,
    pois: list[dict[str, Any]],
    profiles: list[dict[str, Any]],
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    lines: list[str] = []
    lines.append("// AUTO-GENERATED by tools/osm-pipeline/build_real_streetscape.py")
    lines.append("// Real harvested Yutai streetscape POIs and corridor profiles (no placeholders).")
    lines.append(
        f"// Deduplicated real POIs: {len(pois)}; verified corridor profiles: {len(profiles)}."
    )
    lines.append("// Projection origin/bounds are sourced dynamically from config/region.toml.")
    lines.append("// Signage colors/subtitles, categories, roadName and captureDate are preserved from harvest.")
    lines.append("")
    lines.append(TS_TYPES)
    lines.append("")
    lines.append(
        f"// @ts-ignore -- generated {len(pois)}-entry static data literal exceeds TypeScript's "
        "object-literal union size limit; payload validated by tools/osm-pipeline verifier."
    )
    lines.append(
        "export const YUTAI_REAL_POIS: YutaiRealPoi[] = "
        + json.dumps(pois, ensure_ascii=False, indent=2)
        + ";"
    )
    lines.append("")
    lines.append("export const YUTAI_CORRIDOR_PROFILES: YutaiCorridorProfile[] = ")
    lines.append(json.dumps(profiles, ensure_ascii=False, indent=2))
    lines.append(";")
    lines.append("")
    lines.append(TS_HELPERS)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def run(
    region_path: Path,
    zone_pattern: str,
    ts_path: Path,
    summary_path: Path,
) -> dict[str, Any]:
    region, proj, horizon_bounds, core_bounds = load_region_config(region_path)
    zones = load_zones(zone_pattern)

    raw_pois: list[dict[str, Any]] = []
    for zone in zones:
        zone_id = int(zone.get("zoneId") or 0)
        zone_name = str(zone.get("zoneName") or "")
        for idx, raw in enumerate(zone.get("pois") or []):
            if not isinstance(raw, dict):
                continue
            name = str(raw.get("name") or "").strip()
            lon = raw.get("lon")
            lat = raw.get("lat")
            x = raw.get("x")
            z = raw.get("z")
            if not name or not (_finite(lon) and _finite(lat) and _finite(x) and _finite(z)):
                continue
            record = dict(raw)
            record["_zoneId"] = zone_id
            record["_zoneName"] = zone_name
            record["_zonePoiIndex"] = idx
            raw_pois.append(record)

    if len(raw_pois) < POI_MIN_COUNT:
        raise RuntimeError(f"only {len(raw_pois)} raw real POIs found; need >= {POI_MIN_COUNT}")

    raw_residuals: list[float] = []
    for poi in raw_pois:
        x_exact, z_exact = proj.to_local(float(poi["lon"]), float(poi["lat"]))
        raw_residuals.append(math.hypot(float(poi["x"]) - x_exact, float(poi["z"]) - z_exact))

    pois, dedupe_stats, _ = dedupe_pois(raw_pois, proj)
    if len(pois) < POI_MIN_COUNT:
        raise RuntimeError(f"only {len(pois)} deduplicated POIs; need >= {POI_MIN_COUNT}")

    renamed_id_count = canonicalize_pois_order(pois)

    # Final coordinate audit on the emitted x/z values.
    final_residuals: list[float] = []
    out_of_bounds: list[str] = []
    missing_coords = 0
    for poi in pois:
        if not (_finite(poi.get("lon")) and _finite(poi.get("lat")) and _finite(poi.get("x")) and _finite(poi.get("z"))):
            missing_coords += 1
            continue
        x_exact, z_exact = proj.to_local(float(poi["lon"]), float(poi["lat"]))
        final_residuals.append(math.hypot(float(poi["x"]) - x_exact, float(poi["z"]) - z_exact))
        if not (
            horizon_bounds["min_x"] <= float(poi["x"]) <= horizon_bounds["max_x"]
            and horizon_bounds["min_z"] <= float(poi["z"]) <= horizon_bounds["max_z"]
        ):
            out_of_bounds.append(str(poi.get("name")))
    final_residual_max = max(final_residuals) if final_residuals else 0.0
    if missing_coords or out_of_bounds or final_residual_max > PROJECTION_TARGET_TOLERANCE_M:
        raise RuntimeError(
            f"coordinate audit failed: missing={missing_coords}, outOfBounds={len(out_of_bounds)}, "
            f"maxResidual={final_residual_max:.6f} m"
        )

    corridor_counts = collections.Counter(p["corridor"] for p in pois if p["corridor"])
    missing_corridors = [c for c in REQUIRED_CORRIDORS if corridor_counts.get(c, 0) <= 0]
    if missing_corridors:
        raise RuntimeError("missing POI assignments for corridors: " + ", ".join(missing_corridors))
    category_counts = collections.Counter(p["category"] for p in pois)
    missing_categories = [c for c in REQUIRED_CATEGORIES if category_counts.get(c, 0) <= 0]
    if missing_categories:
        raise RuntimeError("missing required categories: " + ", ".join(missing_categories))

    poi_counts_by_corridor = {c: int(corridor_counts.get(c, 0)) for c in REQUIRED_CORRIDORS}
    profiles = build_profiles(zones, poi_counts_by_corridor)
    freshness = build_freshness(pois, profiles)

    summary = build_summary(
        region=region,
        region_path=region_path,
        proj=proj,
        zones=zones,
        raw_pois=raw_pois,
        pois=pois,
        dedupe_stats=dedupe_stats,
        raw_residuals=raw_residuals,
        final_residual_max=final_residual_max,
        final_residual_mean=safe_mean(final_residuals),
        horizon_bounds=horizon_bounds,
        core_bounds=core_bounds,
        profiles=profiles,
        freshness=freshness,
        renamed_id_count=renamed_id_count,
    )

    write_ts_module(ts_path, pois, profiles)
    summary_path.parent.mkdir(parents=True, exist_ok=True)
    summary_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return summary


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--region", default=str(DEFAULT_REGION_PATH))
    parser.add_argument("--zones", default=DEFAULT_ZONE_GLOB)
    parser.add_argument("--ts", default=str(DEFAULT_TS_PATH))
    parser.add_argument("--summary", default=str(DEFAULT_SUMMARY_PATH))
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    summary = run(
        region_path=Path(args.region).expanduser(),
        zone_pattern=args.zones,
        ts_path=Path(args.ts).expanduser(),
        summary_path=Path(args.summary).expanduser(),
    )
    print(
        json.dumps(
            {
                "totalDeduped": summary["totalDeduped"],
                "categoryCounts": summary["categoryCounts"],
                "corridorCounts": summary["corridorCounts"],
                "corridorProfiles": len(summary["corridorProfiles"]),
                "freshness": {
                    "newestCaptureDate": summary["freshness"]["newestCaptureDate"],
                    "oldestCaptureDate": summary["freshness"]["oldestCaptureDate"],
                    "count202107Plus": summary["freshness"]["count202107Plus"],
                    "count2016": summary["freshness"]["count2016"],
                    "countPre202107": summary["freshness"]["countPre202107"],
                },
                "coordinates": summary["coordinates"],
                "merge": summary["merge"],
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
