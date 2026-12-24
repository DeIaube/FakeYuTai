"""Raw snapshot + reference template loaders for the Yutai map compiler."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pyarrow.parquet as pq
from shapely import wkb
from shapely.geometry import LineString, Polygon

from .common import Point2, clean_polygon, dedupe_ring, project_coords
from .region import REPO_ROOT, load_region

RAW_DIR = REPO_ROOT / "data" / "raw"
REF_DIR = REPO_ROOT / "data" / "reference"
PATCH_DIR = REPO_ROOT / "data" / "patches"
CONFIG_DIR = REPO_ROOT / "config"
PUBLIC_DATA_DIR = REPO_ROOT / "public" / "data"
DIST_DIR = REPO_ROOT / "dist"


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def load_street_profiles() -> dict[str, Any]:
    return load_json(REF_DIR / "street_profiles.json")


def load_landmark_specs() -> dict[str, Any]:
    return load_json(REF_DIR / "landmark_specs.json")


def load_sign_corpus() -> dict[str, Any]:
    return load_json(CONFIG_DIR / "yutai_sign_corpus.json")


def load_manifest() -> dict[str, Any]:
    return load_json(RAW_DIR / "manifest.json")


def load_esri_meta() -> dict[str, Any]:
    return load_json(RAW_DIR / "esri_z18_core.json")


def profiles_by_id(profiles_doc: dict[str, Any] | None = None) -> dict[str, dict[str, Any]]:
    doc = profiles_doc or load_street_profiles()
    return {p["id"]: p for p in doc.get("profiles", [])}


# --------------------------------------------------------------------------- #
# OSM snapshot
# --------------------------------------------------------------------------- #
@dataclass
class OsmWay:
    id: int
    nodes: list[int]
    tags: dict[str, Any]

    @property
    def name(self) -> str | None:
        v = self.tags.get("name")
        return str(v) if v not in (None, "") else None


@dataclass
class OsmData:
    nodes_wgs: dict[int, tuple[float, float]]
    nodes_local: dict[int, Point2]
    node_tags: dict[int, dict[str, Any]]
    ways: list[OsmWay]
    relations: list[dict[str, Any]]

    def way_points(self, way: OsmWay) -> list[Point2]:
        return [self.nodes_local[n] for n in way.nodes if n in self.nodes_local]

    def way_line(self, way: OsmWay) -> LineString | None:
        pts = self.way_points(way)
        if len(pts) < 2:
            return None
        return LineString(pts)


def load_osm() -> OsmData:
    data = load_json(RAW_DIR / "osm_horizon.json")
    elements = data.get("elements", [])
    nodes_wgs: dict[int, tuple[float, float]] = {}
    node_tags: dict[int, dict[str, Any]] = {}
    ways: list[OsmWay] = []
    relations: list[dict[str, Any]] = []
    for el in elements:
        t = el.get("type")
        if t == "node" and "lon" in el and "lat" in el:
            nid = int(el["id"])
            nodes_wgs[nid] = (float(el["lon"]), float(el["lat"]))
            if el.get("tags"):
                node_tags[nid] = el["tags"]
        elif t == "way":
            ways.append(OsmWay(id=int(el["id"]), nodes=[int(n) for n in el.get("nodes", [])], tags=el.get("tags") or {}))
        elif t == "relation":
            relations.append(el)

    # Batch-project every node once.
    ids = list(nodes_wgs.keys())
    projected = project_coords(nodes_wgs[i] for i in ids)
    nodes_local = dict(zip(ids, projected))
    return OsmData(nodes_wgs=nodes_wgs, nodes_local=nodes_local, node_tags=node_tags, ways=ways, relations=relations)


def iter_osm_polygons(osm: OsmData, *, include_relations: bool = True):
    """Yield (id, tags, Polygon) for closed OSM ways / multipolygon relations (local coords)."""
    way_by_id = {w.id: w for w in osm.ways}
    for w in osm.ways:
        if len(w.nodes) >= 4 and w.nodes[0] == w.nodes[-1]:
            pts = osm.way_points(w)
            if len(pts) < 4:
                continue
            poly = clean_polygon(Polygon(pts))
            if poly is not None:
                yield f"way/{w.id}", w.tags, poly
    if include_relations:
        for rel in osm.relations:
            tags = rel.get("tags") or {}
            if tags.get("type") != "multipolygon":
                continue
            outers: list[LineString] = []
            inners: list[LineString] = []
            for m in rel.get("members", []):
                if m.get("type") != "way":
                    continue
                w = way_by_id.get(int(m.get("ref", 0)))
                if w is None:
                    continue
                line = osm.way_line(w)
                if line is None or len(line.coords) < 2:
                    continue
                if m.get("role") == "inner":
                    inners.append(line)
                else:
                    outers.append(line)
            if not outers:
                continue
            try:
                from shapely.ops import linemerge, polygonize

                merged = linemerge(outers)
                polys = list(polygonize(merged))
                if inners:
                    from shapely.ops import unary_union

                    hole = unary_union(polygonize(linemerge(inners)) or [])
                    polys = [p.difference(hole) for p in polys]
                for p in polys:
                    from .common import iter_polygons

                    for sub in iter_polygons(p):
                        if sub.area > 5:
                            yield f"relation/{rel.get('id')}", tags, sub
            except Exception:
                continue


# --------------------------------------------------------------------------- #
# Overture snapshots (parquet via pyarrow + shapely WKB)
# --------------------------------------------------------------------------- #
@dataclass
class OvertureBuilding:
    id: str
    name: str | None
    wgs_poly: Polygon
    local_poly: Polygon
    height: float | None = None
    num_floors: int | None = None
    bclass: str | None = None
    subtype: str | None = None
    level: int | None = None


@dataclass
class OvertureWater:
    id: str
    name: str | None
    wclass: str | None
    subtype: str | None
    is_intermittent: bool
    surface: str
    local_geom: Any  # Polygon or LineString in local coords
    wgs_geom: Any


@dataclass
class OvertureData:
    buildings: list[OvertureBuilding] = field(default_factory=list)
    water: list[OvertureWater] = field(default_factory=list)


def _geom_rings(geom: Any) -> list[list[tuple[float, float]]]:
    t = geom.geom_type
    if t == "Polygon":
        return [list(geom.exterior.coords)[:-1]]
    if t == "MultiPolygon":
        rings: list[list[tuple[float, float]]] = []
        for poly in geom.geoms:
            rings.append(list(poly.exterior.coords)[:-1])
        return rings
    return []


def load_overture() -> OvertureData:
    out = OvertureData()

    # ---- buildings ----
    table = pq.read_table(
        RAW_DIR / "overture_buildings.parquet",
        columns=["id", "name", "height", "num_floors", "level", "class", "subtype", "geometry"],
    )
    ids = table["id"].to_pylist()
    names = table["name"].to_pylist()
    heights = table["height"].to_pylist()
    floors = table["num_floors"].to_pylist()
    levels = table["level"].to_pylist()
    classes = table["class"].to_pylist()
    subtypes = table["subtype"].to_pylist()
    geoms = table["geometry"].to_pylist()

    # Collect all exterior ring coordinates for a single batched projection.
    all_coords: list[tuple[float, float]] = []
    slices: list[tuple[int, int]] = []
    wgs_polys: list[Polygon | None] = []
    for gj in geoms:
        g = wkb.loads(gj) if isinstance(gj, (bytes, bytearray)) else None
        if g is None or g.geom_type != "Polygon" or g.is_empty:
            wgs_polys.append(None)
            slices.append((0, 0))
            continue
        ring = list(g.exterior.coords)[:-1]
        start = len(all_coords)
        all_coords.extend((float(c[0]), float(c[1])) for c in ring)
        slices.append((start, len(all_coords)))
        wgs_polys.append(g)

    projected = project_coords(all_coords)
    for i, gj in enumerate(geoms):
        wg = wgs_polys[i]
        if wg is None:
            continue
        s, e = slices[i]
        ring = dedupe_ring(projected[s:e])
        if len(ring) < 3:
            continue
        poly = clean_polygon(Polygon(ring))
        if poly is None:
            continue
        out.buildings.append(
            OvertureBuilding(
                id=str(ids[i]),
                name=names[i] if names[i] else None,
                wgs_poly=wg,
                local_poly=poly,
                height=float(heights[i]) if heights[i] is not None else None,
                num_floors=int(floors[i]) if floors[i] is not None else None,
                bclass=classes[i],
                subtype=subtypes[i],
                level=int(levels[i]) if levels[i] is not None else None,
            )
        )

    # ---- water ----
    wtable = pq.read_table(
        RAW_DIR / "overture_water.parquet",
        columns=["id", "name", "subtype", "class", "is_intermittent", "geometry"],
    )
    wids = wtable["id"].to_pylist()
    wnames = wtable["name"].to_pylist()
    wsub = wtable["subtype"].to_pylist()
    wcls = wtable["class"].to_pylist()
    wint = wtable["is_intermittent"].to_pylist()
    wgeoms = wtable["geometry"].to_pylist()

    for i, gj in enumerate(wgeoms):
        g = wkb.loads(gj) if isinstance(gj, (bytes, bytearray)) else None
        if g is None or g.is_empty:
            continue
        local_geom: Any = None
        surface = "unknown"
        if g.geom_type == "LineString":
            pts = project_coords(list(g.coords))
            local_geom = LineString(pts)
            surface = "line"
        elif g.geom_type == "Polygon":
            ring = project_coords(list(g.exterior.coords)[:-1])
            local_geom = clean_polygon(Polygon(dedupe_ring(ring)))
            surface = "polygon"
        elif g.geom_type == "MultiPolygon":
            from shapely.geometry import MultiPolygon

            polys = []
            for poly in g.geoms:
                if poly.geom_type != "Polygon":
                    continue
                ring = project_coords(list(poly.exterior.coords)[:-1])
                cp = clean_polygon(Polygon(dedupe_ring(ring)))
                if cp is not None:
                    polys.append(cp)
            if polys:
                local_geom = polys[0] if len(polys) == 1 else MultiPolygon(polys)
                surface = "polygon"
        if local_geom is None or local_geom.is_empty:
            continue
        out.water.append(
            OvertureWater(
                id=str(wids[i]),
                name=wnames[i] if wnames[i] else None,
                wclass=wcls[i],
                subtype=wsub[i],
                is_intermittent=bool(wint[i]) if wint[i] is not None else False,
                surface=surface,
                local_geom=local_geom,
                wgs_geom=g,
            )
        )
    return out


def region_context() -> dict[str, Any]:
    """Convenience bundle of region bounds in local metres."""
    from .region import wgs84_to_local

    region = load_region()
    core = region["core"]
    horizon = region["horizon"]
    corners_core = project_coords(
        [
            (core["min_lon"], core["min_lat"]),
            (core["max_lon"], core["max_lat"]),
        ]
    )
    xs = [c[0] for c in corners_core]
    zs = [c[1] for c in corners_core]
    core_local = (min(xs), min(zs), max(xs), max(zs))
    corners_h = project_coords(
        [
            (horizon["min_lon"], horizon["min_lat"]),
            (horizon["max_lon"], horizon["max_lat"]),
        ]
    )
    xs = [c[0] for c in corners_h]
    zs = [c[1] for c in corners_h]
    horizon_local = (min(xs), min(zs), max(xs), max(zs))
    return {
        "region": region,
        "core_bbox_wgs84": (core["min_lon"], core["min_lat"], core["max_lon"], core["max_lat"]),
        "horizon_bbox_wgs84": (
            horizon["min_lon"],
            horizon["min_lat"],
            horizon["max_lon"],
            horizon["max_lat"],
        ),
        "core_local": core_local,  # (min_x, min_z, max_x, max_z)
        "horizon_local": horizon_local,
    }
