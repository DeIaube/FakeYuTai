"""Block partitioning from road corridors + water, AOI land-use overlay & compound walls."""

from __future__ import annotations

from typing import Any

from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import unary_union

from .common import (
    Point2,
    clean_polygon,
    iter_lines,
    iter_polygons,
    ring_ccw,
    ring_cw,
)
from .loader import OsmData, iter_osm_polygons, load_landmark_specs
from .roads import corridor_half_width
from .schema import BlockRecord, LandUse, RoadRecord
from .waters import WaterBuildResult

GATE_WIDTH_RESIDENTIAL_M = 12.0
GATE_WIDTH_PUBLIC_M = 14.0


def road_corridor_union(
    roads: list[RoadRecord],
    profiles: dict[str, dict[str, Any]],
    extra: float = 0.0,
) -> Any:
    polys = []
    for r in roads:
        half = corridor_half_width(str(r.profile_id), profiles) + extra
        line = LineString(r.centerline)
        polys.append(line.buffer(half, cap_style=2, join_style=2, quad_segs=3))
    if not polys:
        return None
    return unary_union(polys)


def collect_aois(osm: OsmData, core_box: Polygon, landmark_specs: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Collect named AOIs (residential compounds, parks, schools, civic, commercial)."""
    aois: list[dict[str, Any]] = []
    for oid, tags, poly in iter_osm_polygons(osm):
        if not poly.intersects(core_box):
            continue
        name = tags.get("name")
        land_use: LandUse | None = None
        kind = "other"

        lu = tags.get("landuse")
        leisure = tags.get("leisure")
        amenity = tags.get("amenity")
        if lu == "residential":
            land_use = LandUse.RESIDENTIAL
            kind = "residential"
        elif lu == "commercial":
            land_use = LandUse.COMMERCIAL
            kind = "commercial"
        elif lu == "industrial":
            land_use = LandUse.INDUSTRIAL
            kind = "industrial"
        elif lu in ("construction", "greenfield", "farmland", "forest", "grass", "recreation_ground"):
            land_use = LandUse.PARK if lu in ("forest", "grass", "recreation_ground") else LandUse.OTHER
            kind = "open"
        elif leisure in ("park", "garden"):
            land_use = LandUse.PARK
            kind = "park"
        elif leisure == "square":
            land_use = LandUse.PLAZA
            kind = "plaza"
        elif amenity in ("school", "kindergarten", "college", "university"):
            land_use = LandUse.EDUCATION
            kind = "education"
        elif amenity in ("hospital", "clinic", "doctors") or tags.get("healthcare"):
            land_use = LandUse.MEDICAL
            kind = "medical"
        elif amenity in ("townhall", "courthouse", "police", "fire_station", "post_office") or tags.get("office") == "government":
            land_use = LandUse.PUBLIC
            kind = "civic"
        elif leisure == "pitch" or leisure == "sports_centre":
            land_use = LandUse.EDUCATION
            kind = "sports"
        elif amenity == "parking":
            land_use = LandUse.OTHER
            kind = "parking"
        if land_use is None:
            continue
        if not name and kind not in ("education", "medical", "civic", "park", "plaza"):
            # Unnamed residential/commercial polygons still carry land-use signal.
            pass
        aois.append(
            {
                "id": oid,
                "name": name,
                "kind": kind,
                "land_use": land_use,
                "geom": poly,
                "area": poly.area,
            }
        )

    # Landmark-derived zones (civic square / government compound / commercial core / civic center).
    specs = landmark_specs or load_landmark_specs()
    for lm in specs.get("landmarks", []):
        lon = float(lm["anchor_wgs84"]["lon"])
        lat = float(lm["anchor_wgs84"]["lat"])
        from .common import project_point

        px, pz = project_point(lon, lat)
        cat = lm.get("category")
        if cat == "civic_square":
            radius, kind, land_use = 44.0, "plaza", LandUse.PLAZA
        elif cat == "government":
            radius, kind, land_use = 38.0, "civic", LandUse.PUBLIC
        elif cat == "cultural_center":
            radius, kind, land_use = 38.0, "civic", LandUse.PUBLIC
        elif cat == "commercial":
            radius, kind, land_use = 46.0, "commercial", LandUse.COMMERCIAL
        elif cat == "bridge":
            radius, kind, land_use = 18.0, "water", LandUse.WATER
        else:
            continue
        geom = Point(px, pz).buffer(radius, quad_segs=10)
        if geom.intersects(core_box):
            aois.append(
                {
                    "id": f"landmark:{lm['id']}",
                    "name": lm.get("name"),
                    "kind": kind,
                    "land_use": land_use,
                    "geom": geom,
                    "area": geom.area,
                }
            )
    return aois


def _assign_block_aoi(block_poly: Polygon, aois: list[dict[str, Any]]) -> dict[str, Any] | None:
    best = None
    best_overlap = 0.0
    for a in aois:
        try:
            if not block_poly.intersects(a["geom"]):
                continue
            ov = block_poly.intersection(a["geom"]).area
        except Exception:
            continue
        if ov > best_overlap:
            best_overlap = ov
            best = a
    if best is None:
        return None
    threshold = max(120.0, 0.16 * block_poly.area)
    if best_overlap < threshold:
        return None
    return best


def _wall_chains_for_block(
    block_poly: Polygon,
    road_infos: list[tuple[RoadRecord, LineString]],
    *,
    gate_width: float,
) -> list[list[Point2]]:
    inset = block_poly.buffer(-1.2, join_style=2, quad_segs=2)
    polys = iter_polygons(inset)
    if not polys:
        return []
    inner = max(polys, key=lambda p: p.area)
    if inner.area < 600.0:
        return []
    ring = LineString(list(inner.exterior.coords))
    # Choose gate: boundary point closest to a major road centerline.
    major = [(r, ln) for r, ln in road_infos if r.profile_id in ("arterial_4lane", "old_town_commercial")]
    candidates = major if major else road_infos
    if not candidates:
        return []
    gate_pt: Point | None = None
    best_d = float("inf")
    # Sample along the ring to find point nearest to a major road.
    n_samples = max(24, int(ring.length / 8.0))
    for i in range(n_samples):
        p = ring.interpolate(i / n_samples, normalized=True)
        for r, ln in candidates:
            d = ln.distance(p)
            # Prefer wider roads slightly.
            score = d - (4.0 if r.profile_id == "arterial_4lane" else 0.0 if r.profile_id == "old_town_commercial" else -8.0)
            if score < best_d:
                best_d = score
                gate_pt = p
    if gate_pt is None:
        return []
    cutter = gate_pt.buffer(gate_width * 0.5, quad_segs=6)
    try:
        cut = ring.difference(cutter)
    except Exception:
        cut = ring
    chains: list[list[Point2]] = []
    for seg in iter_lines(cut):
        if seg.length < 4.0:
            continue
        seg = seg.simplify(0.3, preserve_topology=False)
        if seg.length < 4.0:
            continue
        chains.append([(float(c[0]), float(c[1])) for c in seg.coords])
    chains.sort(key=lambda ch: (round(ch[0][1], 1), round(ch[0][0], 1)))
    return chains


def build_blocks(
    osm: OsmData,
    core_box: Polygon,
    roads: list[RoadRecord],
    water: WaterBuildResult,
    profile_doc: dict[str, Any],
) -> tuple[list[BlockRecord], list[dict[str, Any]], dict[str, Any]]:
    from .loader import profiles_by_id

    profiles = profiles_by_id(profile_doc)
    aois = collect_aois(osm, core_box)
    road_union = road_corridor_union(roads, profiles, extra=0.0)
    obstacles: list[Any] = []
    if road_union is not None:
        obstacles.append(road_union)
    if water.water_union is not None:
        obstacles.append(water.water_union)
    land = core_box if not obstacles else core_box.difference(unary_union(obstacles))
    polys = iter_polygons(land)

    road_infos = [(r, LineString(r.centerline)) for r in roads]
    major_roads = [r for r in roads if r.profile_id in ("arterial_4lane", "old_town_commercial")]

    raw_blocks: list[dict[str, Any]] = []
    for poly in polys:
        if poly.area < 1.0:
            continue
        poly = clean_polygon(poly)
        if poly is None or poly.area < 1.0:
            continue
        aoi = _assign_block_aoi(poly, aois)
        centroid = poly.centroid
        if aoi is not None:
            land_use = aoi["land_use"]
            name = aoi["name"]
            kind = aoi["kind"]
        else:
            # Default zoning: commercial if hugging a major street, else residential.
            land_use = LandUse.RESIDENTIAL
            name = None
            kind = "generic"
            if major_roads:
                near = min(LineString(r.centerline).distance(centroid) for r in major_roads)
                if near < 95.0:
                    land_use = LandUse.MIXED
        # Adjacent road ids (corridor touching block within 1m).
        close = poly.buffer(1.0)
        adjacent: list[str] = []
        for r, ln in road_infos:
            half = corridor_half_width(str(r.profile_id), profiles)
            if ln.distance(poly) <= half + 1.5:
                adjacent.append(r.id)
        raw_blocks.append(
            {
                "poly": poly,
                "name": name,
                "land_use": land_use,
                "kind": kind,
                "road_ids": adjacent,
            }
        )

    # Deterministic ordering (north→south, west→east).
    raw_blocks.sort(key=lambda b: (round(b["poly"].centroid.y, 1), round(b["poly"].centroid.x, 1), -b["poly"].area))

    records: list[BlockRecord] = []
    wall_total = 0
    walled_blocks = 0
    for idx, b in enumerate(raw_blocks, start=1):
        bid = f"blk_{idx:05d}"
        poly: Polygon = b["poly"]
        ext = ring_ccw(list(poly.exterior.coords)[:-1])
        holes = [ring_cw(list(h.coords)[:-1]) for h in poly.interiors]
        walls: list[list[Point2]] | None = None
        kind = b["kind"]
        if kind == "residential" and b["name"] and poly.area > 1800.0:
            walls = _wall_chains_for_block(poly, road_infos, gate_width=GATE_WIDTH_RESIDENTIAL_M)
        elif kind in ("civic", "education", "medical") and poly.area > 1800.0:
            walls = _wall_chains_for_block(poly, road_infos, gate_width=GATE_WIDTH_PUBLIC_M)
        if walls:
            walled_blocks += 1
            wall_total += len(walls)
        records.append(
            BlockRecord(
                id=bid,
                name=b["name"],
                land_use=b["land_use"],
                polygon=ext,
                holes=holes,
                area_m2=max(0.01, float(poly.area)),
                road_ids=sorted(set(b["road_ids"])),
                building_ids=[],
                landmark_ids=[],
                owner_cell_id="",
                cell_ids=[],
                wall_chains=walls,
            )
        )

    stats = {
        "block_count": len(records),
        "land_use_histogram": {},
        "named_blocks": sum(1 for b in records if b.name),
        "walled_blocks": walled_blocks,
        "wall_chain_count": wall_total,
        "aoi_count": len(aois),
    }
    hist: dict[str, int] = {}
    for b in records:
        hist[str(b.land_use)] = hist.get(str(b.land_use), 0) + 1
    stats["land_use_histogram"] = hist
    return records, aois, stats
