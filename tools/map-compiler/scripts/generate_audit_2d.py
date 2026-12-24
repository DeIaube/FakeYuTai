#!/usr/bin/env python3
"""Generate ``dist/audit-2d.html`` — a single-file, offline 2D overlay audit page.

Reads the frozen raw snapshots in ``data/raw/`` and the reference anchors in
``data/reference/`` and emits one self-contained HTML file (no network, no CDN):

* Esri World Imagery z18 (base64-embedded JPEG + exact WGS-84 bounds)
* OSM roads + road names, bridges, water (西支河 / 日本沟), named residential AOI,
  named POIs and buildings (for comparison)
* Overture Maps building footprints
* Core bbox (2.00 × 2.34 km), 1.14 km vertical slice corridor (OSM road-traced),
  landmark labels, coverage statistics panel

Interactions: mouse-wheel zoom, drag pan, double-click zoom, layer toggles,
view-fit buttons, cursor lon/lat readout and dynamic scale bar.

Usage:
    .venv/bin/python tools/map-compiler/scripts/generate_audit_2d.py
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

import duckdb
import networkx as nx
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Polygon, box

SCRIPT_DIR = Path(__file__).resolve().parent
COMPILER_ROOT = SCRIPT_DIR.parent
REPO_ROOT = SCRIPT_DIR.parents[2]
if str(COMPILER_ROOT) not in sys.path:
    sys.path.insert(0, str(COMPILER_ROOT))

from yutai_compiler.region import load_region  # noqa: E402

RAW_DIR = REPO_ROOT / "data" / "raw"
REF_DIR = REPO_ROOT / "data" / "reference"
OUT_PATH = REPO_ROOT / "dist" / "audit-2d.html"

ROAD_CLASSES = {
    "motorway", "trunk", "primary", "secondary", "tertiary", "unclassified",
    "residential", "living_street", "service", "pedestrian", "cycleway",
    "footway", "path", "track", "steps",
}
POI_KEYS = ("amenity", "shop", "tourism", "office", "healthcare", "historic", "leisure", "public_transport", "railway", "place")


# --------------------------------------------------------------------------- #
# Geometry helpers
# --------------------------------------------------------------------------- #
def round6(v: float) -> float:
    return round(float(v), 6)


def flatten(coords: Iterable[tuple[float, float]]) -> list[float]:
    out: list[float] = []
    for x, y in coords:
        out.append(round6(x))
        out.append(round6(y))
    return out


def _iter_geoms(g: Any) -> list[Any]:
    if g is None or g.is_empty:
        return []
    t = g.geom_type
    if t in ("LineString", "LinearRing", "Polygon"):
        return [g]
    if t in ("MultiLineString", "MultiPolygon", "GeometryCollection"):
        out: list[Any] = []
        for sub in g.geoms:
            out.extend(_iter_geoms(sub))
        return out
    return []


def clip_lines(coords: list[tuple[float, float]], clip_box: Polygon) -> list[list[tuple[float, float]]]:
    if len(coords) < 2:
        return []
    try:
        geom = LineString(coords).intersection(clip_box)
    except Exception:
        return []
    segs: list[list[tuple[float, float]]] = []
    for g in _iter_geoms(geom):
        if g.geom_type in ("LineString", "LinearRing") and len(g.coords) >= 2:
            segs.append([(float(c[0]), float(c[1])) for c in g.coords])
    return segs


def clip_polygon(coords: list[tuple[float, float]], clip_box: Polygon) -> list[list[tuple[float, float]]]:
    if len(coords) < 4:
        return []
    try:
        poly = Polygon(coords)
        if not poly.is_valid:
            poly = poly.buffer(0)
        geom = poly.intersection(clip_box)
    except Exception:
        return []
    rings: list[list[tuple[float, float]]] = []
    for g in _iter_geoms(geom):
        if g.geom_type == "Polygon" and not g.is_empty and g.area > 0:
            rings.append([(float(c[0]), float(c[1])) for c in g.exterior.coords])
    return rings


def haversine_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    r = 6371008.8
    dlat = math.radians(b[1] - a[1])
    dlon = math.radians(b[0] - a[0])
    la1 = math.radians(a[1])
    la2 = math.radians(b[1])
    h = math.sin(dlat / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin(dlon / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(h)))


def in_box(lon: float, lat: float, b: tuple[float, float, float, float]) -> bool:
    return b[0] <= lon <= b[2] and b[1] <= lat <= b[3]


# --------------------------------------------------------------------------- #
# OSM extraction
# --------------------------------------------------------------------------- #
def load_osm():
    data = json.loads((RAW_DIR / "osm_horizon.json").read_text(encoding="utf-8"))
    nodes: dict[int, tuple[float, float]] = {}
    node_tags: dict[int, dict[str, Any]] = {}
    ways: list[dict[str, Any]] = []
    relations: list[dict[str, Any]] = []
    for el in data.get("elements", []):
        t = el.get("type")
        if t == "node" and "lon" in el and "lat" in el:
            nodes[el["id"]] = (float(el["lon"]), float(el["lat"]))
            if el.get("tags"):
                node_tags[el["id"]] = el["tags"]
        elif t == "way":
            ways.append(el)
        elif t == "relation":
            relations.append(el)
    return nodes, node_tags, ways, relations


def way_coords(way: dict[str, Any], nodes: dict[int, tuple[float, float]]) -> list[tuple[float, float]]:
    return [nodes[n] for n in way.get("nodes", []) if n in nodes]


def normalize_road_class(raw: str | None) -> str:
    if not raw:
        return "other"
    cls = raw[:-5] if raw.endswith("_link") else raw
    if cls in ("road", "yes"):
        cls = "unclassified"
    return cls if cls in ROAD_CLASSES else "other"


def is_bridge_tags(tags: dict[str, Any]) -> bool:
    b = tags.get("bridge")
    return (b is not None and str(b).lower() not in ("no", "false", "0")) or tags.get("man_made") == "bridge"


def is_waterway_tags(tags: dict[str, Any]) -> bool:
    return ("waterway" in tags) or tags.get("natural") == "water" or ("water" in tags) or tags.get("landuse") == "reservoir"


def extract_osm_layers(region: dict[str, Any]):
    core_box = box(region["core"]["min_lon"], region["core"]["min_lat"], region["core"]["max_lon"], region["core"]["max_lat"])
    horizon_box = box(region["horizon"]["min_lon"], region["horizon"]["min_lat"], region["horizon"]["max_lon"], region["horizon"]["max_lat"])
    core_bounds = (region["core"]["min_lon"], region["core"]["min_lat"], region["core"]["max_lon"], region["core"]["max_lat"])
    nodes, node_tags, ways, relations = load_osm()

    roads: list[dict[str, Any]] = []
    bridges: list[dict[str, Any]] = []
    water: list[dict[str, Any]] = []
    aoi: list[dict[str, Any]] = []
    pois: list[dict[str, Any]] = []

    sh: defaultdict[str, int] = defaultdict(int)
    sc: defaultdict[str, int] = defaultdict(int)

    for way in ways:
        tags = way.get("tags") or {}
        wid = way["id"]
        coords = way_coords(way, nodes)
        if len(coords) < 2:
            continue
        is_closed = len(coords) >= 4 and coords[0] == coords[-1]

        # ---- roads ----
        if "highway" in tags:
            segs = clip_lines(coords, horizon_box)
            if segs:
                cls = normalize_road_class(tags.get("highway"))
                bridge = is_bridge_tags(tags)
                try:
                    core_hit = LineString(coords).intersects(core_box)
                except Exception:
                    core_hit = any(in_box(p[0], p[1], core_bounds) for p in coords)
                sh["osm_roads"] += 1
                if core_hit:
                    sc["osm_roads"] += 1
                for i, seg in enumerate(segs):
                    roads.append({
                        "id": f"way/{wid}" + (f"#{i}" if i else ""),
                        "n": tags.get("name"),
                        "c": cls,
                        "b": bridge,
                        "pts": flatten(seg),
                    })

        # ---- bridges (any way carrying a bridge tag, incl. man_made=bridge) ----
        if is_bridge_tags(tags):
            segs = clip_lines(coords, horizon_box)
            if segs:
                try:
                    core_hit = LineString(coords).intersects(core_box)
                except Exception:
                    core_hit = any(in_box(p[0], p[1], core_bounds) for p in coords)
                sh["osm_bridges"] += 1
                if core_hit:
                    sc["osm_bridges"] += 1
                for i, seg in enumerate(segs):
                    bridges.append({
                        "id": f"way/{wid}" + (f"#{i}" if i else ""),
                        "n": tags.get("name"),
                        "c": normalize_road_class(tags.get("highway")) if "highway" in tags else "other",
                        "b": True,
                        "pts": flatten(seg),
                    })

        # ---- water ----
        if is_waterway_tags(tags):
            name = tags.get("name")
            is_poly = is_closed and ("waterway" not in tags) and (
                tags.get("natural") == "water" or "water" in tags or tags.get("landuse") == "reservoir"
            )
            feature_hit = False
            if is_poly:
                rings = clip_polygon(coords, horizon_box)
                if rings:
                    feature_hit = True
                    try:
                        poly = Polygon(coords)
                        if not poly.is_valid:
                            poly = poly.buffer(0)
                        core_hit = poly.intersects(core_box)
                    except Exception:
                        core_hit = False
                    kind = tags.get("water") or tags.get("landuse") or "water"
                    for ring in rings:
                        water.append({
                            "id": f"way/{wid}",
                            "n": name,
                            "k": kind,
                            "poly": True,
                            "r": [flatten(ring)],
                        })
            else:
                segs = clip_lines(coords, horizon_box)
                if segs:
                    feature_hit = True
                    try:
                        core_hit = LineString(coords).intersects(core_box)
                    except Exception:
                        core_hit = any(in_box(p[0], p[1], core_bounds) for p in coords)
                    kind = tags.get("waterway") or "water"
                    for i, seg in enumerate(segs):
                        water.append({
                            "id": f"way/{wid}" + (f"#{i}" if i else ""),
                            "n": name,
                            "k": kind,
                            "poly": False,
                            "pts": flatten(seg),
                        })
            if feature_hit:
                sh["osm_water"] += 1
                if core_hit:
                    sc["osm_water"] += 1
                if name == "西支河":
                    sh["water_xizhi"] += 1
                    if core_hit:
                        sc["water_xizhi"] += 1
                if name == "日本沟":
                    sh["water_ribengou"] += 1
                    if core_hit:
                        sc["water_ribengou"] += 1

        # ---- named residential AOI ----
        if tags.get("landuse") == "residential" and tags.get("name"):
            ring_coords = coords if is_closed else coords + [coords[0]]
            if len(ring_coords) >= 4:
                try:
                    poly = Polygon(ring_coords)
                    if not poly.is_valid:
                        poly = poly.buffer(0)
                    ring_list = clip_polygon(ring_coords, horizon_box)
                    if ring_list and not poly.is_empty:
                        core_hit = poly.intersects(core_box)
                        rp = poly.representative_point()
                        c = [round6(rp.x), round6(rp.y)]
                        sh["osm_aoi"] += 1
                        if core_hit:
                            sc["osm_aoi"] += 1
                        aoi.append({
                            "id": f"way/{wid}",
                            "n": tags["name"],
                            "r": [flatten(r) for r in ring_list],
                            "c": c,
                        })
                except Exception:
                    pass

        # ---- OSM buildings (comparison stats only) ----
        if "building" in tags:
            try:
                poly = Polygon(coords)
                if not poly.is_valid:
                    poly = poly.buffer(0)
                if not poly.is_empty:
                    sh["osm_buildings"] += 1
                    if poly.intersects(core_box):
                        sc["osm_buildings"] += 1
            except Exception:
                pass

    # ---- POIs (named + unnamed nodes) ----
    for nid, tags in node_tags.items():
        if nid not in nodes:
            continue
        lon, lat = nodes[nid]
        kind = None
        for key in POI_KEYS:
            if key in tags:
                kind = f"{key}={tags[key]}"
                break
        if kind is None and tags.get("highway") in ("bus_stop", "halt", "station"):
            kind = f"highway={tags['highway']}"
        if kind is None:
            continue
        name = tags.get("name")
        named = bool(name)
        pois.append({
            "id": f"node/{nid}",
            "n": name,
            "k": kind,
            "lon": round6(lon),
            "lat": round6(lat),
        })
        sh["osm_poi_total"] += 1
        if in_box(lon, lat, core_bounds):
            sc["osm_poi_total"] += 1
        if named:
            sh["osm_poi_named"] += 1
            if in_box(lon, lat, core_bounds):
                sc["osm_poi_named"] += 1

    return {
        "nodes": nodes,
        "ways": ways,
        "relations": relations,
        "roads": roads,
        "bridges": bridges,
        "water": water,
        "aoi": aoi,
        "pois": pois,
        "stats_h": sh,
        "stats_c": sc,
    }


# --------------------------------------------------------------------------- #
# Overture buildings
# --------------------------------------------------------------------------- #
def load_overture_buildings(region: dict[str, Any]) -> tuple[list[dict[str, Any]], int, int]:
    path = (RAW_DIR / "overture_buildings.parquet").as_posix()
    core = region["core"]
    con = duckdb.connect()
    con.execute("LOAD spatial; SET geometry_always_xy = true;")
    total = int(con.execute(f"SELECT count(*) FROM read_parquet('{path}')").fetchall()[0][0])
    core_count = int(
        con.execute(
            f"""
            SELECT count(*) FROM read_parquet('{path}')
            WHERE ST_Intersects(
                geometry,
                ST_MakeEnvelope({core['min_lon']}, {core['min_lat']}, {core['max_lon']}, {core['max_lat']})
            )
            """
        ).fetchall()[0][0]
    )
    rows = con.execute(
        f"""
        SELECT name, height, num_floors, ST_AsGeoJSON(geometry) AS gj
        FROM read_parquet('{path}')
        """
    ).fetchall()
    con.close()

    buildings: list[dict[str, Any]] = []
    for idx, (name, height, num_floors, gj) in enumerate(rows):
        geom = json.loads(gj)
        rings_raw: list[Any] = []
        if geom["type"] == "Polygon":
            rings_raw.append(geom["coordinates"][0])
        elif geom["type"] == "MultiPolygon":
            for poly in geom["coordinates"]:
                rings_raw.append(poly[0])
        rings = [flatten([(c[0], c[1]) for c in ring]) for ring in rings_raw if len(ring) >= 4]
        if not rings:
            continue
        rec: dict[str, Any] = {"i": idx, "r": rings}
        if name:
            rec["n"] = name
        if height is not None:
            rec["h"] = round(float(height), 1)
        if num_floors is not None:
            rec["f"] = int(num_floors)
        buildings.append(rec)
    return buildings, total, core_count


# --------------------------------------------------------------------------- #
# Slice corridor route tracing (shortest path along OSM road graph)
# --------------------------------------------------------------------------- #
def trace_slice_route(region: dict[str, Any], ways: list[dict[str, Any]], nodes: dict[int, tuple[float, float]]):
    corridor = region["slice_corridor"]
    waypoints = corridor["waypoints"]
    wp_ll = [(float(w["lon"]), float(w["lat"])) for w in waypoints]

    graph = nx.Graph()
    for way in ways:
        tags = way.get("tags") or {}
        if "highway" not in tags:
            continue
        if tags.get("highway") in ("proposed", "construction", "raceway", "bus_guideway", "platform"):
            continue
        nids = [n for n in way.get("nodes", []) if n in nodes]
        for a, b in zip(nids, nids[1:]):
            if a == b:
                continue
            d = haversine_m(nodes[a], nodes[b])
            if graph.has_edge(a, b):
                if d < graph[a][b]["weight"]:
                    graph[a][b]["weight"] = d
            else:
                graph.add_edge(a, b, weight=d)

    snapped: list[int] = []
    snap_info: list[dict[str, Any]] = []
    connected = len(graph) > 0
    if connected:
        graph_nodes = list(graph.nodes)
        for wp, (lon, lat) in zip(waypoints, wp_ll):
            best_nid = min(graph_nodes, key=lambda nid: haversine_m((lon, lat), nodes[nid]))
            best_d = haversine_m((lon, lat), nodes[best_nid])
            snapped.append(best_nid)
            slon, slat = nodes[best_nid]
            snap_info.append({
                "id": wp["id"],
                "snapped_node": int(best_nid),
                "snapped_lon": round6(slon),
                "snapped_lat": round6(slat),
                "snap_distance_m": round(best_d, 1),
            })

    traced: list[tuple[float, float]] | None = None
    trace_error: str | None = None
    if connected:
        try:
            route_nids: list[int] = []
            for i in range(len(snapped) - 1):
                path = nx.shortest_path(graph, snapped[i], snapped[i + 1], weight="weight")
                if i > 0:
                    path = path[1:]
                route_nids.extend(path)
            if route_nids:
                traced = [nodes[n] for n in route_nids]
        except Exception as exc:  # noqa: BLE001
            trace_error = f"{type(exc).__name__}: {exc}"

    if traced is None:
        # fallback: straight polyline through the declared waypoints
        poly = wp_ll[:]
        mode = "waypoints_fallback"
    else:
        poly = [wp_ll[0]] + traced + [wp_ll[-1]]
        mode = "osm_road_traced"

    # de-duplicate consecutive identical points
    dedup: list[tuple[float, float]] = []
    for p in poly:
        if not dedup or (abs(p[0] - dedup[-1][0]) > 1e-9 or abs(p[1] - dedup[-1][1]) > 1e-9):
            dedup.append(p)

    length_m = sum(haversine_m(a, b) for a, b in zip(dedup, dedup[1:]))
    lons = [p[0] for p in dedup]
    lats = [p[1] for p in dedup]
    return {
        "id": corridor["id"],
        "name": corridor["name"],
        "nominal_length_km": corridor["length_km"],
        "length_km": round(length_m / 1000.0, 3),
        "length_m": round(length_m, 1),
        "route_mode": mode,
        "trace_error": trace_error,
        "pts": flatten(dedup),
        "bbox": {
            "min_lon": round6(min(lons)),
            "min_lat": round6(min(lats)),
            "max_lon": round6(max(lons)),
            "max_lat": round6(max(lats)),
        },
        "waypoints": [
            {
                "id": w["id"],
                "name": w["name"],
                "lon": round6(float(w["lon"])),
                "lat": round6(float(w["lat"])),
                "kind": w.get("kind", "via"),
            }
            for w in waypoints
        ],
        "snap_info": snap_info,
    }


# --------------------------------------------------------------------------- #
# Assemble audit payload
# --------------------------------------------------------------------------- #
def build_audit_data(region: dict[str, Any]) -> dict[str, Any]:
    osm = extract_osm_layers(region)
    buildings, b_total, b_core = load_overture_buildings(region)
    slice_route = trace_slice_route(region, osm["ways"], osm["nodes"])

    # landmarks (WGS-84 anchors from the tracked reference template)
    landmark_specs = json.loads((REF_DIR / "landmark_specs.json").read_text(encoding="utf-8"))
    core_bounds = (region["core"]["min_lon"], region["core"]["min_lat"], region["core"]["max_lon"], region["core"]["max_lat"])
    landmarks: list[dict[str, Any]] = []
    lm_core = 0
    for lm in landmark_specs.get("landmarks", []):
        lon = float(lm["anchor_wgs84"]["lon"])
        lat = float(lm["anchor_wgs84"]["lat"])
        landmarks.append({
            "id": lm["id"],
            "name": lm["name"],
            "category": lm.get("category", "other"),
            "priority": lm.get("priority", 5),
            "lon": round6(lon),
            "lat": round6(lat),
        })
        if in_box(lon, lat, core_bounds):
            lm_core += 1

    # stats
    sh: dict[str, int] = dict(osm["stats_h"])
    sc: dict[str, int] = dict(osm["stats_c"])
    sh["overture_buildings"] = int(b_total)
    sc["overture_buildings"] = int(b_core)
    sh["landmarks"] = len(landmarks)
    sc["landmarks"] = lm_core

    # esri imagery metadata + base64
    esri_meta = json.loads((RAW_DIR / "esri_z18_core.json").read_text(encoding="utf-8"))
    img_path = RAW_DIR / "esri_z18_core.jpg"
    img_b64 = base64.b64encode(img_path.read_bytes()).decode("ascii")

    manifest = json.loads((RAW_DIR / "manifest.json").read_text(encoding="utf-8"))
    ov_release = manifest.get("overture", {}).get("release", "unknown")
    osm_ts = manifest.get("osm", {}).get("osm_base_timestamp") or "unknown"

    data: dict[str, Any] = {
        "meta": {
            "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            "region_name": region.get("meta", {}).get("title", "鱼台县城核心区"),
            "origin_wgs84": region["origin_wgs84"],
            "grid_step_m": region["grid"]["step_m"],
            "overture_release": ov_release,
            "osm_base_timestamp": osm_ts,
            "esri_zoom": esri_meta.get("zoom", 18),
            "esri_tile_count": esri_meta.get("tile_count", 0),
            "esri_image_px": esri_meta.get("image_px", {}),
            "layer_count": {
                "roads": len(osm["roads"]),
                "bridges": len(osm["bridges"]),
                "water": len(osm["water"]),
                "aoi": len(osm["aoi"]),
                "buildings": len(buildings),
                "pois": len(osm["pois"]),
                "landmarks": len(landmarks),
            },
        },
        "core_bbox": region["core"],
        "horizon_bbox": region["horizon"],
        "esri": {
            "dataUri": "data:image/jpeg;base64," + img_b64,
            "bbox": esri_meta["stitched_bbox_wgs84"],
            "requestedCoreBbox": esri_meta["requested_core_bbox"],
            "coreCropPx": esri_meta.get("core_crop_px"),
            "imagePx": esri_meta.get("image_px"),
            "zoom": esri_meta.get("zoom", 18),
            "tileCount": esri_meta.get("tile_count", 0),
            "attribution": esri_meta.get("attribution", ""),
        },
        "roads": osm["roads"],
        "bridges": osm["bridges"],
        "water": osm["water"],
        "aoi": osm["aoi"],
        "pois": osm["pois"],
        "buildings": buildings,
        "landmarks": landmarks,
        "slice": slice_route,
        "stats": {"horizon": sh, "core": sc},
    }
    return data


# --------------------------------------------------------------------------- #
# HTML template
# --------------------------------------------------------------------------- #
HTML_TEMPLATE = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>鱼台县城 · 2D 叠图数据体检</title>
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; overflow: hidden; background: #0b1016; color: #e8eef5; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; }
#map { position: fixed; inset: 0; width: 100%; height: 100%; display: block; cursor: grab; touch-action: none; }
.panel { position: fixed; z-index: 10; background: rgba(12, 18, 26, 0.88); border: 1px solid rgba(148, 163, 184, 0.18); border-radius: 10px; backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45); font-size: 12px; line-height: 1.45; }
#layers { top: 12px; left: 12px; width: 252px; max-height: calc(100vh - 24px); overflow: auto; padding: 10px 12px 12px; }
#stats { top: 12px; right: 12px; width: 286px; max-height: calc(100vh - 24px); overflow: auto; padding: 10px 12px 12px; }
.panel-title { font-size: 13px; font-weight: 700; letter-spacing: .04em; color: #f1f5f9; margin-bottom: 8px; display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.panel-title small { font-weight: 500; color: #94a3b8; font-size: 11px; white-space: nowrap; }
.layer-row { display: flex; align-items: center; gap: 8px; padding: 3px 0; cursor: pointer; user-select: none; }
.layer-row input { accent-color: #38bdf8; margin: 0; width: 13px; height: 13px; flex: none; }
.swatch { width: 12px; height: 12px; border-radius: 3px; flex: none; border: 1px solid rgba(255,255,255,.25); }
.layer-name { flex: 1; }
.layer-count { color: #94a3b8; font-variant-numeric: tabular-nums; font-size: 11px; }
.btn-row { display: flex; gap: 6px; margin-top: 10px; padding-top: 10px; border-top: 1px solid rgba(148,163,184,.16); }
.btn-row button { flex: 1; background: rgba(56, 189, 248, .14); color: #bae6fd; border: 1px solid rgba(56, 189, 248, .38); border-radius: 6px; padding: 5px 0; font-size: 11.5px; cursor: pointer; font-family: inherit; }
.btn-row button:hover { background: rgba(56, 189, 248, .26); }
.stat-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.stat-table th { text-align: right; font-weight: 600; color: #94a3b8; padding: 2px 0 4px; font-size: 11px; }
.stat-table th:first-child { text-align: left; }
.stat-table td { padding: 2.5px 0; border-top: 1px dashed rgba(148,163,184,.12); }
.stat-table td:not(:first-child) { text-align: right; }
.stat-table td.core { color: #fbbf24; font-weight: 700; }
.stat-table td.hzn { color: #cbd5e1; }
.stat-note { margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(148,163,184,.16); color: #94a3b8; font-size: 11px; line-height: 1.55; }
.kv { display: flex; justify-content: space-between; gap: 8px; }
.kv span:last-child { color: #cbd5e1; text-align: right; }
.route-steps { margin-top: 6px; color: #fda4af; font-size: 11px; line-height: 1.5; }
#hud { position: fixed; right: 12px; bottom: 12px; z-index: 10; background: rgba(12,18,26,.82); border: 1px solid rgba(148,163,184,.18); border-radius: 8px; padding: 6px 9px; font-size: 11px; color: #cbd5e1; display: flex; align-items: center; gap: 10px; font-variant-numeric: tabular-nums; pointer-events: none; }
#scale-wrap { display: flex; align-items: center; gap: 5px; }
#scale-bar { height: 5px; border-left: 1.5px solid #e2e8f0; border-right: 1.5px solid #e2e8f0; border-bottom: 1.5px solid #e2e8f0; width: 80px; }
#scale-label { color: #e2e8f0; }
@media (max-width: 760px) { #stats { display: none; } #layers { width: 196px; } #hud { display: none; } }
</style>
</head>
<body>
<canvas id="map"></canvas>
<div id="layers" class="panel">
  <div class="panel-title">图层 <small>点击勾选开关</small></div>
  <div id="layer-list"></div>
  <div class="btn-row">
    <button type="button" data-view="horizon">全景</button>
    <button type="button" data-view="core">核心区</button>
    <button type="button" data-view="slice">切片</button>
  </div>
</div>
<div id="stats" class="panel">
  <div class="panel-title">覆盖统计 <small id="stats-sub"></small></div>
  <div id="stats-body"></div>
</div>
<div id="hud">
  <span id="coord">滚轮缩放 · 拖拽平移</span>
  <span id="scale-wrap"><span id="scale-bar"></span><span id="scale-label"></span></span>
</div>
<script id="audit-data" type="application/json">__AUDIT_DATA__</script>
<script>
(() => {
  'use strict';
  const DATA = JSON.parse(document.getElementById('audit-data').textContent);
  const canvas = document.getElementById('map');
  const ctx = canvas.getContext('2d');
  const coordEl = document.getElementById('coord');
  const scaleBarEl = document.getElementById('scale-bar');
  const scaleLabelEl = document.getElementById('scale-label');

  // ---------- Web Mercator projection helpers ----------
  const lonToU = (lon) => (lon + 180) / 360;
  const latToV = (lat) => {
    const s = Math.sin((lat * Math.PI) / 180);
    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  };
  const uToLon = (u) => u * 360 - 180;
  const vToLat = (v) => {
    const n = Math.PI - 2 * Math.PI * v;
    return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  };
  function toWorld(flat) {
    const out = new Float64Array(flat.length);
    for (let i = 0; i < flat.length; i += 2) {
      out[i] = lonToU(flat[i]);
      out[i + 1] = latToV(flat[i + 1]);
    }
    return out;
  }
  function pointWorld(lon, lat) {
    return [lonToU(lon), latToV(lat)];
  }

  // ---------- pre-project embedded geometry ----------
  const roads = DATA.roads || [];
  for (const f of roads) f.w = toWorld(f.pts);
  const bridges = DATA.bridges || [];
  for (const f of bridges) f.w = toWorld(f.pts);
  const waterPolys = (DATA.water || []).filter((f) => f.poly);
  const waterLines = (DATA.water || []).filter((f) => !f.poly);
  for (const f of waterPolys) f.wr = (f.r || []).map(toWorld);
  for (const f of waterLines) f.w = toWorld(f.pts);
  const aois = DATA.aoi || [];
  for (const f of aois) {
    f.wr = (f.r || []).map(toWorld);
    if (f.c) f.cw = pointWorld(f.c[0], f.c[1]);
  }
  const buildings = DATA.buildings || [];
  for (const b of buildings) b.wr = (b.r || []).map(toWorld);
  const pois = DATA.pois || [];
  for (const p of pois) {
    const w = pointWorld(p.lon, p.lat);
    p.u = w[0]; p.v = w[1];
  }
  const landmarks = DATA.landmarks || [];
  for (const l of landmarks) {
    const w = pointWorld(l.lon, l.lat);
    l.u = w[0]; l.v = w[1];
  }
  const slice = DATA.slice;
  slice.w = toWorld(slice.pts);
  for (const wp of slice.waypoints) {
    const w = pointWorld(wp.lon, wp.lat);
    wp.u = w[0]; wp.v = w[1];
  }

  // ---------- label indices ----------
  const ROAD_PRIORITY = { trunk: 0, primary: 0, secondary: 1, tertiary: 2 };
  function lineMidpoint(w) {
    const n = Math.floor(w.length / 2);
    let total = 0;
    const segLens = new Float64Array(Math.max(0, n - 1));
    for (let i = 0; i < n - 1; i++) {
      const len = Math.hypot(w[(i + 1) * 2] - w[i * 2], w[(i + 1) * 2 + 1] - w[i * 2 + 1]);
      segLens[i] = len;
      total += len;
    }
    if (total <= 0) return [w[0], w[1], 0, 0];
    let acc = 0;
    for (let i = 0; i < segLens.length; i++) {
      if (acc + segLens[i] >= total / 2) {
        const t = (total / 2 - acc) / segLens[i];
        const u = w[i * 2] + (w[(i + 1) * 2] - w[i * 2]) * t;
        const v = w[i * 2 + 1] + (w[(i + 1) * 2 + 1] - w[i * 2 + 1]) * t;
        let a = Math.atan2(w[(i + 1) * 2 + 1] - w[i * 2 + 1], w[(i + 1) * 2] - w[i * 2]);
        if (a > Math.PI / 2) a -= Math.PI;
        if (a < -Math.PI / 2) a += Math.PI;
        return [u, v, a, total];
      }
      acc += segLens[i];
    }
    return [w[0], w[1], 0, total];
  }
  const roadLabels = [];
  for (const f of roads) {
    if (!f.n || f.w.length < 4) continue;
    const mp = lineMidpoint(f.w);
    roadLabels.push({ name: f.n, u: mp[0], v: mp[1], angle: mp[2], cls: f.c, len: mp[3] });
  }
  roadLabels.sort((a, b) => {
    const pa = ROAD_PRIORITY[a.cls] == null ? 3 : ROAD_PRIORITY[a.cls];
    const pb = ROAD_PRIORITY[b.cls] == null ? 3 : ROAD_PRIORITY[b.cls];
    return pa - pb || b.len - a.len;
  });

  const waterLabels = [];
  {
    const byName = new Map();
    for (const f of waterLines) {
      if (!f.n || f.w.length < 4) continue;
      const mp = lineMidpoint(f.w);
      const prev = byName.get(f.n);
      if (!prev || mp[3] > prev.len) byName.set(f.n, { name: f.n, u: mp[0], v: mp[1], angle: mp[2], len: mp[3] });
    }
    for (const v of byName.values()) waterLabels.push(v);
  }

  // ---------- state ----------
  const layers = {
    esri: true, roads: true, bridges: true, water: true, aoi: true,
    buildings: true, core: true, slice: true, landmarks: true, pois: false,
  };
  const view = { cx: 0.5, cy: 0.4, k: 2 ** 18 * 256 };
  let W = 0, H = 0, DPR = 1, raf = 0, fitK = 1, initialized = false;

  const HB = DATA.horizon_bbox;
  const LIMIT = (() => {
    const u0 = lonToU(HB.min_lon), u1 = lonToU(HB.max_lon);
    const v0 = latToV(HB.max_lat), v1 = latToV(HB.min_lat);
    const mx = (u1 - u0) * 0.45, my = (v1 - v0) * 0.45;
    return { u0: u0 - mx, u1: u1 + mx, v0: v0 - my, v1: v1 + my };
  })();
  function clampView() {
    view.cx = Math.min(LIMIT.u1, Math.max(LIMIT.u0, view.cx));
    view.cy = Math.min(LIMIT.v1, Math.max(LIMIT.v0, view.cy));
  }
  function schedule() {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(); });
  }
  function fitBBox(bb, pad) {
    pad = pad == null ? 26 : pad;
    const u0 = lonToU(bb.min_lon), u1 = lonToU(bb.max_lon);
    const v0 = latToV(bb.max_lat), v1 = latToV(bb.min_lat);
    const wide = W > 900;
    const left = pad + (wide ? 268 : 0);
    const right = pad + (wide ? 300 : 0);
    const top = pad, bottom = pad;
    const aw = Math.max(120, W - left - right);
    const ah = Math.max(120, H - top - bottom);
    const k = Math.min(aw / (u1 - u0), ah / (v1 - v0));
    view.k = k;
    const sx = left + aw / 2, sy = top + ah / 2;
    view.cx = (u0 + u1) / 2 - (sx - W / 2) / k;
    view.cy = (v0 + v1) / 2 - (sy - H / 2) / k;
    clampView();
    schedule();
  }
  function zoomAt(mx, my, factor) {
    const kMin = fitK * 0.5;
    const kMax = (2 ** 18 * 256) * 5;
    const k2 = Math.min(kMax, Math.max(kMin, view.k * factor));
    if (k2 === view.k) return;
    const u = (mx - W / 2) / view.k + view.cx;
    const v = (my - H / 2) / view.k + view.cy;
    view.k = k2;
    view.cx = u - (mx - W / 2) / k2;
    view.cy = v - (my - H / 2) / k2;
    clampView();
    schedule();
  }

  // ---------- drawing helpers ----------
  function addPath(c, arr, ox, oy, k) {
    c.moveTo(arr[0] * k + ox, arr[1] * k + oy);
    for (let i = 2; i < arr.length; i += 2) c.lineTo(arr[i] * k + ox, arr[i + 1] * k + oy);
  }
  function addRingPath(c, wr, ox, oy, k) {
    for (const ring of wr) addPath(c, ring, ox, oy, k);
  }
  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }
  function drawPill(text, x, y, opts) {
    opts = opts || {};
    const font = opts.font || '600 12px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.font = font;
    const padX = opts.padX == null ? 7 : opts.padX;
    const padY = opts.padY == null ? 3 : opts.padY;
    const tw = ctx.measureText(text).width;
    const th = opts.textH || 12;
    const w = tw + padX * 2, h = th + padY * 2 + 2;
    let bx = x, by = y;
    if (opts.align === 'center') bx = x - w / 2;
    else if (opts.align === 'right') bx = x - w;
    roundRect(ctx, bx, by, w, h, 4);
    ctx.fillStyle = opts.bg || 'rgba(9, 13, 20, 0.86)';
    ctx.fill();
    if (opts.border) {
      ctx.strokeStyle = opts.border;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.fillStyle = opts.color || '#e8eef5';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(text, bx + padX, by + padY + 1);
    return { x: bx, y: by, w, h };
  }
  function overlapAny(rect, placed) {
    for (const p of placed) {
      if (!(rect.x + rect.w < p.x || rect.x > p.x + p.w || rect.y + rect.h < p.y || rect.y > p.y + p.h)) return true;
    }
    return false;
  }
  function drawRoadLabels(ox, oy, k) {
    const minorVisible = k > 1.35e7;
    const placed = [];
    const seen = new Set();
    let drawn = 0;
    ctx.save();
    ctx.font = '600 11px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const l of roadLabels) {
      const pr = ROAD_PRIORITY[l.cls] == null ? 3 : ROAD_PRIORITY[l.cls];
      if (pr === 3 && !minorVisible) continue;
      if (seen.has(l.name)) continue;
      const x = l.u * k + ox, y = l.v * k + oy;
      if (x < -30 || y < -20 || x > W + 30 || y > H + 20) continue;
      const tw = ctx.measureText(l.name).width;
      const rect = { x: x - tw / 2 - 5, y: y - 9, w: tw + 10, h: 18 };
      if (overlapAny(rect, placed)) continue;
      placed.push(rect);
      seen.add(l.name);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(l.angle);
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = 'rgba(4, 8, 13, 0.9)';
      ctx.strokeText(l.name, 0, 0);
      ctx.fillStyle = pr === 0 ? '#fde68a' : pr === 1 ? '#bfdbfe' : '#e2e8f0';
      ctx.fillText(l.name, 0, 0);
      ctx.restore();
      drawn++;
      if (drawn >= 180) break;
    }
    ctx.restore();
  }
  function drawAoiLabels(ox, oy, k) {
    const placed = [];
    let drawn = 0;
    ctx.save();
    ctx.font = '600 10px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const f of aois) {
      if (!f.n || !f.cw) continue;
      const x = f.cw[0] * k + ox, y = f.cw[1] * k + oy;
      if (x < -20 || y < -10 || x > W + 20 || y > H + 10) continue;
      const tw = ctx.measureText(f.n).width;
      const rect = { x: x - tw / 2 - 4, y: y - 8, w: tw + 8, h: 16 };
      if (overlapAny(rect, placed)) continue;
      placed.push(rect);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(4, 12, 8, 0.88)';
      ctx.strokeText(f.n, x, y);
      ctx.fillStyle = '#86efac';
      ctx.fillText(f.n, x, y);
      drawn++;
      if (drawn >= 90) break;
    }
    ctx.restore();
  }
  function updateScaleBar() {
    const lat = vToLat(view.cy);
    const mPerPx = (40075016.686 * Math.cos((lat * Math.PI) / 180)) / view.k;
    const targets = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
    let best = targets[0];
    for (const t of targets) {
      best = t;
      if (t / mPerPx >= 56) break;
    }
    const pxWidth = Math.max(36, Math.min(180, best / mPerPx));
    scaleBarEl.style.width = pxWidth.toFixed(0) + 'px';
    scaleLabelEl.textContent = best >= 1000 ? (best / 1000) + ' km' : best + ' m';
  }

  // ---------- imagery ----------
  const esriImg = new Image();
  let esriReady = false;
  esriImg.onload = () => { esriReady = true; schedule(); };
  esriImg.src = DATA.esri.dataUri;

  // ---------- main draw ----------
  function draw() {
    if (!W || !H) return;
    const k = view.k;
    const ox = W / 2 - view.cx * k;
    const oy = H / 2 - view.cy * k;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0b1016';
    ctx.fillRect(0, 0, W, H);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // 1. Esri World Imagery z18
    if (layers.esri && esriReady && esriImg.naturalWidth > 0) {
      const b = DATA.esri.bbox;
      const x0 = lonToU(b.min_lon) * k + ox, x1 = lonToU(b.max_lon) * k + ox;
      const y0 = latToV(b.max_lat) * k + oy, y1 = latToV(b.min_lat) * k + oy;
      if (x1 > 0 && x0 < W && y1 > 0 && y0 < H) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(esriImg, x0, y0, x1 - x0, y1 - y0);
        const vx0 = Math.max(0, x0), vy0 = Math.max(0, y0);
        const vx1 = Math.min(W, x1), vy1 = Math.min(H, y1);
        ctx.fillStyle = 'rgba(8, 12, 18, 0.16)';
        ctx.fillRect(vx0, vy0, vx1 - vx0, vy1 - vy0);
      }
    }

    // 2. Named residential AOI
    if (layers.aoi && aois.length) {
      ctx.beginPath();
      for (const f of aois) addRingPath(ctx, f.wr, ox, oy, k);
      ctx.fillStyle = 'rgba(74, 222, 128, 0.10)';
      ctx.fill('nonzero');
      ctx.strokeStyle = 'rgba(74, 222, 128, 0.62)';
      ctx.lineWidth = 1.1;
      ctx.stroke();
    }

    // 3. Water (西支河 / 日本沟 / ponds / ditches)
    if (layers.water) {
      if (waterPolys.length) {
        ctx.beginPath();
        for (const f of waterPolys) addRingPath(ctx, f.wr, ox, oy, k);
        ctx.fillStyle = 'rgba(56, 189, 248, 0.26)';
        ctx.fill('nonzero');
        ctx.strokeStyle = 'rgba(125, 211, 252, 0.75)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.beginPath();
      for (const f of waterLines) {
        if (f.k === 'river') continue;
        addPath(ctx, f.w, ox, oy, k);
      }
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      const riverScale = Math.max(0.8, Math.min(2.4, k / 2.2e7));
      ctx.beginPath();
      for (const f of waterLines) {
        if (f.k !== 'river') continue;
        addPath(ctx, f.w, ox, oy, k);
      }
      ctx.strokeStyle = 'rgba(8, 47, 73, 0.9)';
      ctx.lineWidth = 7.5 * riverScale;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.92)';
      ctx.lineWidth = 4.2 * riverScale;
      ctx.stroke();
    }

    // 4. Overture building footprints
    if (layers.buildings && buildings.length) {
      ctx.beginPath();
      for (const b of buildings) {
        for (const ring of b.wr) addPath(ctx, ring, ox, oy, k);
      }
      ctx.fillStyle = 'rgba(196, 181, 253, 0.12)';
      ctx.fill('nonzero');
      const zoomed = k > 2.5e7;
      ctx.strokeStyle = zoomed ? 'rgba(226, 217, 255, 0.78)' : 'rgba(216, 205, 255, 0.52)';
      ctx.lineWidth = zoomed ? 1.0 : 0.55;
      ctx.stroke();
    }

    // 5. OSM roads
    if (layers.roads && roads.length) {
      const wScale = Math.max(0.85, Math.min(2.2, k / 1.8e7));
      const groups = new Map();
      for (const f of roads) {
        const cls = f.c === 'trunk' ? 'primary' : f.c;
        const key = (cls === 'primary' || cls === 'secondary' || cls === 'tertiary') ? cls : 'minor';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(f);
      }
      const styles = {
        minor: { color: 'rgba(148, 163, 184, 0.85)', w: 1.0, casing: 'rgba(3, 7, 12, 0.55)', cw: 2.2 },
        tertiary: { color: '#c4b5fd', w: 1.7, casing: 'rgba(3, 7, 12, 0.6)', cw: 3.4 },
        secondary: { color: '#60a5fa', w: 2.1, casing: 'rgba(3, 7, 12, 0.65)', cw: 4.2 },
        primary: { color: '#fbbf24', w: 2.7, casing: 'rgba(3, 7, 12, 0.7)', cw: 5.2 },
      };
      for (const key of ['minor', 'tertiary', 'secondary', 'primary']) {
        const list = groups.get(key);
        if (!list || !list.length) continue;
        const st = styles[key];
        ctx.beginPath();
        for (const f of list) addPath(ctx, f.w, ox, oy, k);
        ctx.strokeStyle = st.casing;
        ctx.lineWidth = st.cw * wScale;
        ctx.stroke();
        ctx.strokeStyle = st.color;
        ctx.lineWidth = st.w * wScale;
        ctx.stroke();
      }
    }

    // 6. OSM bridges
    if (layers.bridges && bridges.length) {
      ctx.beginPath();
      for (const f of bridges) addPath(ctx, f.w, ox, oy, k);
      ctx.strokeStyle = 'rgba(15, 8, 2, 0.9)';
      ctx.lineWidth = 7.5;
      ctx.stroke();
      ctx.strokeStyle = '#fb923c';
      ctx.lineWidth = 3.8;
      ctx.stroke();
    }

    // 7. Core bbox (2.00 km × 2.34 km)
    if (layers.core) {
      const cb = DATA.core_bbox;
      const x0 = lonToU(cb.min_lon) * k + ox, x1 = lonToU(cb.max_lon) * k + ox;
      const y0 = latToV(cb.max_lat) * k + oy, y1 = latToV(cb.min_lat) * k + oy;
      ctx.save();
      ctx.setLineDash([9, 6]);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.lineWidth = 1.6;
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
      ctx.restore();
      drawPill('核心框 2.00 × 2.34 km', x0 + 6, y0 + 6, {
        font: '600 11px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
        color: '#f8fafc',
        bg: 'rgba(9, 13, 20, 0.84)',
        border: 'rgba(255, 255, 255, 0.35)',
      });
    }

    // 8. 1.14 km vertical slice corridor
    if (layers.slice && slice && slice.w.length >= 4) {
      ctx.beginPath();
      addPath(ctx, slice.w, ox, oy, k);
      ctx.strokeStyle = 'rgba(255, 77, 109, 0.22)';
      ctx.lineWidth = 13;
      ctx.stroke();
      ctx.strokeStyle = '#ff4d6d';
      ctx.lineWidth = 3.2;
      ctx.stroke();
      slice.waypoints.forEach((wp, idx) => {
        const x = wp.u * k + ox, y = wp.v * k + oy;
        const isEnd = wp.kind === 'start' || wp.kind === 'end';
        const r = isEnd ? 8 : 6;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = isEnd ? '#ffe4e6' : '#fff1f2';
        ctx.fill();
        ctx.lineWidth = 2.4;
        ctx.strokeStyle = '#e11d48';
        ctx.stroke();
        ctx.fillStyle = '#9f1239';
        ctx.font = '700 10px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(idx + 1), x, y + 0.5);
      });
      const mp = lineMidpoint(slice.w);
      drawPill('切片走廊 · ' + slice.length_km.toFixed(2) + ' km', mp[0] * k + ox, mp[1] * k + oy - 26, {
        align: 'center',
        font: '700 11px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
        color: '#fecdd3',
        bg: 'rgba(40, 8, 16, 0.88)',
        border: 'rgba(255, 77, 109, 0.65)',
      });
    }

    // 9. Water names
    if (layers.water && waterLabels.length) {
      ctx.save();
      ctx.font = '700 12px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const l of waterLabels) {
        const x = l.u * k + ox, y = l.v * k + oy;
        if (x < -30 || y < -20 || x > W + 30 || y > H + 20) continue;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(l.angle);
        ctx.lineWidth = 3.5;
        ctx.strokeStyle = 'rgba(4, 16, 26, 0.9)';
        ctx.strokeText(l.name, 0, 0);
        ctx.fillStyle = '#7dd3fc';
        ctx.fillText(l.name, 0, 0);
        ctx.restore();
      }
      ctx.restore();
    }

    // 10. Road names & AOI names
    if (layers.roads) drawRoadLabels(ox, oy, k);
    if (layers.aoi && k > 1.25e7) drawAoiLabels(ox, oy, k);

    // 11. Landmark labels
    if (layers.landmarks && landmarks.length) {
      ctx.save();
      for (const lm of landmarks) {
        const x = lm.u * k + ox, y = lm.v * k + oy;
        if (x < -80 || y < -60 || x > W + 80 || y > H + 60) continue;
        ctx.beginPath();
        ctx.moveTo(x, y - 8);
        ctx.lineTo(x + 8, y);
        ctx.lineTo(x, y + 8);
        ctx.lineTo(x - 8, y);
        ctx.closePath();
        ctx.fillStyle = '#f59e0b';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(8, 12, 18, 0.95)';
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x, y, 2.2, 0, Math.PI * 2);
        ctx.fillStyle = '#1c1917';
        ctx.fill();
        drawPill(lm.name, x + 12, y - 12, {
          font: '700 12px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
          color: '#fef3c7',
          bg: 'rgba(24, 16, 4, 0.9)',
          border: 'rgba(245, 158, 11, 0.7)',
        });
      }
      ctx.restore();
    }

    // 12. OSM POI dots (reference layer)
    if (layers.pois && pois.length) {
      for (const p of pois) {
        const x = p.u * k + ox, y = p.v * k + oy;
        if (x < -4 || y < -4 || x > W + 4 || y > H + 4) continue;
        ctx.beginPath();
        ctx.arc(x, y, p.n ? 2.2 : 1.3, 0, Math.PI * 2);
        ctx.fillStyle = p.n ? 'rgba(253, 224, 71, 0.92)' : 'rgba(148, 163, 184, 0.7)';
        ctx.fill();
      }
    }

    updateScaleBar();
  }

  // ---------- layer panel ----------
  const LAYER_DEFS = [
    { key: 'esri', name: 'Esri z18 卫星底图', swatch: 'linear-gradient(135deg, #445a3e, #7a8b62)', count: DATA.esri.tileCount + ' tiles' },
    { key: 'roads', name: 'OSM 道路与路名', swatch: '#fbbf24', count: DATA.stats.horizon.osm_roads },
    { key: 'bridges', name: 'OSM 桥梁', swatch: '#fb923c', count: DATA.stats.horizon.osm_bridges },
    { key: 'water', name: '西支河 / 日本沟水系', swatch: '#38bdf8', count: DATA.stats.horizon.osm_water },
    { key: 'aoi', name: 'OSM 命名小区 AOI', swatch: '#4ade80', count: DATA.stats.horizon.osm_aoi },
    { key: 'buildings', name: 'Overture 建筑轮廓', swatch: '#c4b5fd', count: DATA.stats.horizon.overture_buildings },
    { key: 'core', name: '核心框 2.00 × 2.34 km', swatch: '#ffffff', count: '1' },
    { key: 'slice', name: '1.14 km 垂直切片走廊', swatch: '#ff4d6d', count: slice.length_km.toFixed(2) + ' km' },
    { key: 'landmarks', name: '核心地标标注', swatch: '#f59e0b', count: DATA.stats.horizon.landmarks },
    { key: 'pois', name: 'OSM POI 点位（参考）', swatch: '#facc15', count: DATA.stats.horizon.osm_poi_named },
  ];
  const layerListEl = document.getElementById('layer-list');
  layerListEl.innerHTML = LAYER_DEFS.map((d) =>
    '<label class="layer-row">' +
      '<input type="checkbox" data-layer="' + d.key + '"' + (layers[d.key] ? ' checked' : '') + ' />' +
      '<span class="swatch" style="background:' + d.swatch + '"></span>' +
      '<span class="layer-name">' + d.name + '</span>' +
      '<span class="layer-count">' + d.count + '</span>' +
    '</label>'
  ).join('');
  layerListEl.addEventListener('change', (e) => {
    const el = e.target;
    if (el && el.dataset && el.dataset.layer) {
      layers[el.dataset.layer] = el.checked;
      schedule();
    }
  });

  // ---------- stats panel ----------
  (function buildStats() {
    const h = DATA.stats.horizon, c = DATA.stats.core;
    const rows = [
      ['OSM 道路', 'osm_roads'],
      ['OSM 桥梁', 'osm_bridges'],
      ['OSM 水系（含西支河/日本沟）', 'osm_water'],
      ['OSM 命名小区 AOI', 'osm_aoi'],
      ['OSM 命名 POI', 'osm_poi_named'],
      ['Overture 建筑', 'overture_buildings'],
      ['OSM 建筑（对比）', 'osm_buildings'],
      ['核心地标', 'landmarks'],
    ];
    const fmt = (n) => Number(n || 0).toLocaleString('en-US');
    let html = '<table class="stat-table"><thead><tr><th>要素</th><th>horizon</th><th>核心框</th></tr></thead><tbody>';
    for (const [label, key] of rows) {
      html += '<tr><td>' + label + '</td><td class="hzn">' + fmt(h[key]) + '</td><td class="core">' + fmt(c[key]) + '</td></tr>';
    }
    html += '</tbody></table>';
    const m = DATA.meta;
    html += '<div class="stat-note">' +
      '<div class="kv"><span>核心框</span><span>2.00 × 2.34 km</span></div>' +
      '<div class="kv"><span>Overture release</span><span>' + m.overture_release + '</span></div>' +
      '<div class="kv"><span>OSM base</span><span>' + m.osm_base_timestamp + '</span></div>' +
      '<div class="kv"><span>Esri 底图</span><span>z' + m.esri_zoom + ' · ' + m.esri_tile_count + ' tiles</span></div>' +
      '<div class="kv"><span>切片走廊实测</span><span>' + slice.length_km.toFixed(2) + ' km</span></div>' +
      '<div class="kv"><span>西支河 / 日本沟</span><span>' + h.water_xizhi + ' / ' + h.water_ribengou + ' 条</span></div>' +
      '<div class="route-steps">' + slice.waypoints.map((w, i) => (i + 1) + ' ' + w.name).join(' → ') + '</div>' +
      '</div>';
    document.getElementById('stats-body').innerHTML = html;
    document.getElementById('stats-sub').textContent = String(m.generated_at).slice(0, 16).replace('T', ' ');
  })();

  // ---------- interaction ----------
  function updateCoord(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const mx = clientX - rect.left, my = clientY - rect.top;
    const u = (mx - W / 2) / view.k + view.cx;
    const v = (my - H / 2) / view.k + view.cy;
    coordEl.textContent = uToLon(u).toFixed(6) + ', ' + vToLat(v).toFixed(6);
  }
  let drag = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, cx: view.cx, cy: view.cy };
    canvas.style.cursor = 'grabbing';
  });
  canvas.addEventListener('pointermove', (e) => {
    if (drag) {
      view.cx = drag.cx - (e.clientX - drag.x) / view.k;
      view.cy = drag.cy - (e.clientY - drag.y) / view.k;
      clampView();
      schedule();
    }
    updateCoord(e.clientX, e.clientY);
  });
  function endDrag() {
    if (drag) {
      drag = null;
      canvas.style.cursor = 'grab';
    }
  }
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('pointerleave', () => {
    if (!drag) coordEl.textContent = '滚轮缩放 · 拖拽平移';
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const factor = Math.exp(-e.deltaY * 0.0015);
    zoomAt(e.clientX - rect.left, e.clientY - rect.top, factor);
  }, { passive: false });
  canvas.addEventListener('dblclick', (e) => {
    const rect = canvas.getBoundingClientRect();
    zoomAt(e.clientX - rect.left, e.clientY - rect.top, 1.8);
  });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const v = btn.getAttribute('data-view');
      if (v === 'horizon') fitBBox(DATA.horizon_bbox, 26);
      else if (v === 'core') fitBBox(DATA.core_bbox, 44);
      else if (v === 'slice') fitBBox(slice.bbox, 70);
    });
  });

  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    if (!initialized) {
      initialized = true;
      fitBBox(DATA.horizon_bbox, 26);
      fitK = view.k;
    } else {
      clampView();
      schedule();
    }
  }
  window.addEventListener('resize', resize);
  resize();
})();
</script>
</body>
</html>
"""


def render_html(data: dict[str, Any]) -> str:
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    return HTML_TEMPLATE.replace("__AUDIT_DATA__", payload)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate dist/audit-2d.html from data/raw/")
    parser.add_argument("--out", type=Path, default=OUT_PATH)
    args = parser.parse_args(argv)

    region = load_region()
    data = build_audit_data(region)
    html = render_html(data)
    out: Path = args.out
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8")

    hz = data["stats"]["horizon"]
    core = data["stats"]["core"]
    print(f"[audit] wrote {out} ({out.stat().st_size / 1e6:.2f} MB)")
    print(f"[audit] slice route: {data['slice']['route_mode']} length={data['slice']['length_km']} km "
          f"(nominal {data['slice']['nominal_length_km']} km)")
    print(f"[audit] horizon counts: {hz}")
    print(f"[audit] core counts: {core}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
