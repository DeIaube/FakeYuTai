"""Idempotent manual patch layer (``data/patches/overrides.geojson``)."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from shapely.geometry import LineString, Point, Polygon

from .common import (
    clean_polygon,
    inverse_many,
    iter_polygons,
    project_coords,
    ring_ccw,
    ring_cw,
)
from .loader import PATCH_DIR
from .schema import (
    BlockRecord,
    BuildingRecord,
    IntersectionRecord,
    LandmarkRecord,
    PropBatchSOA,
    RoadRecord,
    WaterRecord,
    WaterSurface,
    Wgs84Point,
)

OP_PRIORITY = {
    "carve_zone": 0,
    "delete": 1,
    "replace_geom": 2,
    "patch_attr": 3,
    "add": 4,
}

TARGET_LISTS = {
    "road": "roads",
    "intersection": "intersections",
    "water": "water",
    "block": "blocks",
    "building": "buildings",
    "landmark": "landmarks",
    "prop_batch": "prop_batches",
}


@dataclass
class IRCollections:
    roads: list[RoadRecord]
    intersections: list[IntersectionRecord]
    water: list[WaterRecord]
    blocks: list[BlockRecord]
    buildings: list[BuildingRecord]
    landmarks: list[LandmarkRecord]
    prop_batches: list[PropBatchSOA]
    applied: list[dict[str, Any]] = field(default_factory=list)


def _geom_to_local(geom: dict[str, Any] | None) -> Any:
    if not geom:
        return None
    t = geom.get("type")
    coords = geom.get("coordinates")
    if t == "Point":
        return project_coords([coords])[0]
    if t == "LineString":
        return LineString(project_coords(coords))
    if t == "MultiLineString":
        lines = [LineString(project_coords(c)) for c in coords or []]
        from shapely.ops import linemerge, unary_union

        if not lines:
            return None
        return linemerge(unary_union(lines))
    if t == "Polygon":
        ring = project_coords(coords[0])
        poly = Polygon(ring)
        if not poly.is_valid:
            poly = poly.buffer(0)
        polys = iter_polygons(poly)
        if not polys:
            return None
        hole_rings = [project_coords(h) for h in coords[1:]] if len(coords) > 1 else []
        if hole_rings:
            try:
                poly = Polygon(polys[0].exterior.coords, hole_rings)
                if not poly.is_valid:
                    poly = poly.buffer(0)
            except Exception:
                poly = polys[0]
        return poly
    if t == "MultiPolygon":
        polys = []
        for pc in coords or []:
            ring = project_coords(pc[0])
            p = clean_polygon(Polygon(ring))
            if p is not None:
                polys.append(p)
        if not polys:
            return None
        from shapely.ops import unary_union

        return unary_union(polys)
    return None


def _list_for(collections: IRCollections, target_type: str) -> list[Any] | None:
    attr = TARGET_LISTS.get(target_type)
    if not attr:
        return None
    return getattr(collections, attr)


def _apply_patch_attr(collections: IRCollections, props: dict[str, Any]) -> bool:
    target_type = props.get("target_type")
    target_id = props.get("target_id") or props.get("id")
    attrs = props.get("attrs") or {}
    lst = _list_for(collections, str(target_type))
    if lst is None or not isinstance(attrs, dict):
        return False
    for i, item in enumerate(lst):
        if getattr(item, "id", None) == target_id or getattr(item, "fid", None) == target_id:
            try:
                lst[i] = item.model_copy(update=attrs)
            except Exception:
                return False
            return True
    return False


def _apply_delete(collections: IRCollections, props: dict[str, Any]) -> bool:
    target_type = props.get("target_type")
    target_id = props.get("target_id") or props.get("target_id")
    lst = _list_for(collections, str(target_type))
    if lst is None:
        return False
    for i, item in enumerate(lst):
        if getattr(item, "id", None) == target_id or getattr(item, "fid", None) == target_id:
            lst.pop(i)
            return True
    return False


def _apply_replace_geom(collections: IRCollections, props: dict[str, Any], geom: dict[str, Any] | None) -> bool:
    target_type = str(props.get("target_type"))
    target_id = props.get("target_id")
    attrs = props.get("attrs") or {}
    lst = _list_for(collections, target_type)
    if lst is None:
        return False
    g = _geom_to_local(geom)
    if g is None:
        return False
    for i, item in enumerate(lst):
        iid = getattr(item, "id", None) or getattr(item, "fid", None)
        if iid != target_id:
            continue
        update: dict[str, Any] = {}
        if target_type == "building" and isinstance(g, Polygon):
            poly = clean_polygon(g)
            if poly is None:
                return False
            ring = ring_ccw(list(poly.exterior.coords)[:-1])
            update = {
                "footprint": ring,
                "holes": [ring_cw(list(h.coords)[:-1]) for h in poly.interiors],
                "centroid": (poly.centroid.x, poly.centroid.y),
                "area_m2": float(poly.area),
            }
        elif target_type == "water":
            if isinstance(g, Polygon):
                update = {
                    "surface": WaterSurface.POLYGON,
                    "polygon": ring_ccw(list(g.exterior.coords)[:-1]),
                    "holes": [ring_cw(list(h.coords)[:-1]) for h in g.interiors],
                    "centerline": None,
                }
            elif isinstance(g, LineString):
                update = {
                    "surface": WaterSurface.LINE,
                    "centerline": [(float(c[0]), float(c[1])) for c in g.coords],
                    "polygon": None,
                }
        elif target_type == "block" and isinstance(g, Polygon):
            poly = clean_polygon(g)
            if poly is None:
                return False
            update = {
                "polygon": ring_ccw(list(poly.exterior.coords)[:-1]),
                "holes": [ring_cw(list(h.coords)[:-1]) for h in poly.interiors],
                "area_m2": float(poly.area),
            }
        elif target_type == "road" and isinstance(g, LineString):
            coords = [(float(c[0]), float(c[1])) for c in g.coords]
            update = {
                "centerline": coords,
                "length_m": float(g.length),
                "centerline_y": [0.0] * len(coords),
            }
        elif target_type == "intersection" and isinstance(g, Point):
            update = {"position": (float(g.x), float(g.y)), "wgs84": Wgs84Point(*_inv(g.x, g.y))}
        elif target_type == "landmark":
            if isinstance(g, Point):
                update = {"position": (float(g.x), float(g.y)), "wgs84": Wgs84Point(*_inv(g.x, g.y))}
            elif isinstance(g, Polygon):
                update = {"footprint": ring_ccw(list(g.exterior.coords)[:-1])}
        if isinstance(attrs, dict):
            update.update(attrs)
        try:
            lst[i] = item.model_copy(update=update)
        except Exception:
            return False
        return True
    return False


def _inv(x: float, z: float) -> tuple[float, float]:
    lon, lat = inverse_many([(x, z)])[0]
    return (lon, lat)


def _apply_carve_zone(collections: IRCollections, props: dict[str, Any], geom: dict[str, Any] | None) -> int:
    target_type = str(props.get("target_type") or "building")
    zone = _geom_to_local(geom)
    if zone is None:
        return 0
    if isinstance(zone, LineString):
        zone = zone.buffer(1.0)
    if not isinstance(zone, Polygon):
        polys = iter_polygons(zone)
        if not polys:
            return 0
        zone = max(polys, key=lambda p: p.area)
    lst = _list_for(collections, target_type)
    if lst is None:
        return 0
    removed = 0
    kept: list[Any] = []
    for item in lst:
        pt = None
        geom_obj = None
        if hasattr(item, "centroid"):
            pt = Point(item.centroid[0], item.centroid[1])
        if hasattr(item, "footprint"):
            geom_obj = Polygon(item.footprint)
        elif hasattr(item, "polygon") and item.polygon:
            geom_obj = Polygon(item.polygon)
        elif hasattr(item, "position"):
            pt = Point(item.position[0], item.position[1])
        inside = False
        if pt is not None and zone.contains(pt):
            inside = True
        if geom_obj is not None:
            try:
                inter = geom_obj.intersection(zone).area
                if inter > 0.25 * max(geom_obj.area, 1e-6):
                    inside = True
            except Exception:
                pass
        if inside:
            removed += 1
        else:
            kept.append(item)
    setattr(collections, TARGET_LISTS[target_type], kept)
    return removed


def _apply_add(collections: IRCollections, props: dict[str, Any], geom: dict[str, Any] | None) -> bool:
    target_type = str(props.get("target_type") or "")
    feature = props.get("feature") or {}
    lst = _list_for(collections, target_type)
    if lst is None or not isinstance(feature, dict):
        return False
    g = _geom_to_local(geom)
    data = dict(feature)
    if target_type == "landmark":
        if "geometry_module" not in data:
            data["geometry_module"] = f"landmark.{data.get('id', 'custom')}"
        if "spec_ref" not in data:
            data["spec_ref"] = "overrides"
        if "height_m" not in data:
            data["height_m"] = 10.0
        if "owner_cell_id" not in data:
            data["owner_cell_id"] = ""
        if isinstance(g, Point):
            data["position"] = [float(g.x), float(g.y)]
            data["wgs84"] = dict(zip(("lon", "lat"), _inv(g.x, g.y)))
        elif isinstance(g, Polygon):
            data["footprint"] = ring_ccw(list(g.exterior.coords)[:-1])
            cp = g.centroid
            data["position"] = [float(cp.x), float(cp.y)]
            data["wgs84"] = dict(zip(("lon", "lat"), _inv(cp.x, cp.y)))
        if "position" not in data or "wgs84" not in data:
            return False
        try:
            rec = LandmarkRecord.model_validate(data)
        except Exception:
            return False
        lst[:] = [x for x in lst if x.id != rec.id]
        lst.append(rec)
        return True

    if target_type == "building":
        if "fid" not in data:
            data["fid"] = f"bld_ovr_{data.get('id', len(lst))}"
        if "owner_cell_id" not in data:
            data["owner_cell_id"] = ""
        if isinstance(g, Polygon):
            poly = clean_polygon(g)
            if poly is None:
                return False
            data["footprint"] = ring_ccw(list(poly.exterior.coords)[:-1])
            data["centroid"] = [float(poly.centroid.x), float(poly.centroid.y)]
            data["area_m2"] = float(poly.area)
        if "footprint" not in data or "centroid" not in data or "area_m2" not in data:
            return False
        defaults = {
            "seed_u32": 0,
            "height_m": 9.0,
            "floors": 3,
            "floor_height_m": 3.0,
            "owner_cell_id": "",
        }
        for k, v in defaults.items():
            data.setdefault(k, v)
        try:
            rec = BuildingRecord.model_validate(data)
        except Exception:
            return False
        lst[:] = [x for x in lst if x.fid != rec.fid]
        lst.append(rec)
        return True

    if target_type == "road":
        if "owner_cell_id" not in data:
            data["owner_cell_id"] = ""
        if isinstance(g, LineString):
            data["centerline"] = [[round(float(c[0]), 2), round(float(c[1]), 2)] for c in g.coords]
            data["length_m"] = float(g.length)
        for k, v in {"road_class": "other", "profile_id": "secondary_branch", "width_m": 6.0}.items():
            data.setdefault(k, v)
        try:
            rec = RoadRecord.model_validate(data)
        except Exception:
            return False
        lst[:] = [x for x in lst if x.id != rec.id]
        lst.append(rec)
        return True

    if target_type == "water":
        if "owner_cell_id" not in data:
            data["owner_cell_id"] = ""
        if isinstance(g, Polygon):
            data["surface"] = "polygon"
            data["polygon"] = ring_ccw(list(g.exterior.coords)[:-1])
        elif isinstance(g, LineString):
            data["surface"] = "line"
            data["centerline"] = [[float(c[0]), float(c[1])] for c in g.coords]
        data.setdefault("surface", "polygon")
        try:
            rec = WaterRecord.model_validate(data)
        except Exception:
            return False
        lst[:] = [x for x in lst if x.id != rec.id]
        lst.append(rec)
        return True

    if target_type == "block":
        if "owner_cell_id" not in data:
            data["owner_cell_id"] = ""
        if isinstance(g, Polygon):
            data["polygon"] = ring_ccw(list(g.exterior.coords)[:-1])
            data["area_m2"] = float(g.area)
        try:
            rec = BlockRecord.model_validate(data)
        except Exception:
            return False
        lst[:] = [x for x in lst if x.id != rec.id]
        lst.append(rec)
        return True

    if target_type == "intersection":
        if "owner_cell_id" not in data:
            data["owner_cell_id"] = ""
        if isinstance(g, Point):
            data["position"] = [float(g.x), float(g.y)]
            data["wgs84"] = dict(zip(("lon", "lat"), _inv(g.x, g.y)))
        try:
            rec = IntersectionRecord.model_validate(data)
        except Exception:
            return False
        lst[:] = [x for x in lst if x.id != rec.id]
        lst.append(rec)
        return True

    if target_type == "prop_batch":
        try:
            rec = PropBatchSOA.model_validate(data)
        except Exception:
            return False
        lst[:] = [x for x in lst if x.batch_id != rec.batch_id]
        lst.append(rec)
        return True
    return False


def apply_overrides(collections: IRCollections, path: Path | None = None) -> list[dict[str, Any]]:
    p = path or (PATCH_DIR / "overrides.geojson")
    if not p.exists():
        return []
    doc = json.loads(p.read_text(encoding="utf-8"))
    features = doc.get("features") or []
    if not features:
        return []
    indexed = list(enumerate(features))
    indexed.sort(key=lambda t: (OP_PRIORITY.get(str((t[1].get("properties") or {}).get("op")), 99), t[0]))
    applied: list[dict[str, Any]] = []
    for _, feat in indexed:
        props = feat.get("properties") or {}
        op = str(props.get("op") or "")
        geom = feat.get("geometry")
        ok = False
        detail: Any = None
        if op == "patch_attr":
            ok = _apply_patch_attr(collections, props)
        elif op == "delete":
            ok = _apply_delete(collections, props)
        elif op == "replace_geom":
            ok = _apply_replace_geom(collections, props, geom)
        elif op == "carve_zone":
            detail = _apply_carve_zone(collections, props, geom)
            ok = True
        elif op == "add":
            ok = _apply_add(collections, props, geom)
        else:
            raise ValueError(f"Unknown override op: {op!r} in {p}")
        applied.append(
            {
                "id": props.get("id"),
                "op": op,
                "target_type": props.get("target_type"),
                "ok": bool(ok),
                "detail": detail,
            }
        )
    collections.applied = applied
    return applied
