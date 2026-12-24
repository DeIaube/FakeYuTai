"""Xizhi River sunken channel, water polygons and embankment railings."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box
from shapely.ops import unary_union

from .common import (
    Point2,
    clean_polygon,
    iter_lines,
    iter_polygons,
    ring_ccw,
    ring_cw,
)
from .loader import OsmData, OvertureData, iter_osm_polygons, region_context
from .schema import WaterKind, WaterRecord, WaterSurface

RIVER_HALF_WIDTH_M = 24.0  # ~48 m nominal channel width
WATER_LEVEL_M = -1.80
RIVERBED_M = -3.20
RAILING_OFFSET_M = 25.2
BRIDGE_OPENING_MARGIN_M = 2.0
CORRIDOR_HALF = {
    "arterial_4lane": 18.0,
    "old_town_commercial": 11.0,
    "secondary_branch": 7.5,
    "riverside_trail_alley": 2.5,
    "custom": 5.0,
}


@dataclass
class WaterBuildResult:
    records: list[WaterRecord]
    river_poly: Polygon | None
    river_centerline: LineString | None
    railing_chains: list[list[Point2]] = field(default_factory=list)
    bridge_road_ids: list[str] = field(default_factory=list)
    water_union: Any = None
    meta: dict[str, Any] = field(default_factory=dict)


def _xizhi_centerline(osm: OsmData) -> LineString | None:
    """Assemble the OSM 西支河 centerline (merge connected river ways)."""
    parts: list[LineString] = []
    for way in osm.ways:
        tags = way.tags
        if tags.get("waterway") == "river" and tags.get("name") == "西支河":
            line = osm.way_line(way)
            if line is not None and line.length > 5:
                parts.append(line)
    if not parts:
        return None
    if len(parts) == 1:
        return parts[0]
    from shapely.ops import linemerge

    merged = linemerge(unary_union(parts))
    lines = iter_lines(merged)
    if not lines:
        return None
    lines.sort(key=lambda l: -l.length)
    return lines[0]


def build_water(
    overture: OvertureData,
    osm: OsmData,
    core_box: Polygon,
    roads: list[WaterRecord] | list[Any],
    profile_doc: dict[str, Any],
) -> WaterBuildResult:
    ctx = region_context()
    core_local = ctx["core_local"]
    centerline = _xizhi_centerline(osm)

    # ---- 1) Xizhi river water polygon: Overture polygon ∪ smoothed 48 m buffer of centerline ----
    river_polys: list[Polygon] = []
    if centerline is not None:
        cl_buf = centerline.buffer(60.0)
        for w in overture.water:
            if w.surface != "polygon":
                continue
            for poly in iter_polygons(w.local_geom):
                if poly.intersects(cl_buf) and poly.intersects(core_box):
                    river_polys.append(poly)
    # Also the named 西支河 polygon if any.
    for w in overture.water:
        if w.name == "西支河" and w.surface == "polygon":
            for poly in iter_polygons(w.local_geom):
                river_polys.append(poly)

    river_core: Polygon | None = None
    if river_polys:
        base = unary_union(river_polys)
        if centerline is not None:
            # Keep the real Overture water surface but clamp it into the
            # 44–55 m channel band and fill any gaps along the centerline.
            base = base.intersection(centerline.buffer(27.5, quad_segs=5))
            base = unary_union([base, centerline.buffer(22.0, quad_segs=5)])
        # Smooth shoreline and clip to core.
        base = base.simplify(0.7, preserve_topology=True)
        try:
            base = base.buffer(1.2, join_style=1, quad_segs=4).buffer(-1.2, join_style=1, quad_segs=4)
        except Exception:
            pass
        clipped = base.intersection(core_box)
        polys = iter_polygons(clipped)
        if polys:
            river_core = max(polys, key=lambda p: p.area)
            river_core = clean_polygon(river_core)
    elif centerline is not None:
        clipped = centerline.buffer(RIVER_HALF_WIDTH_M, quad_segs=6).intersection(core_box)
        polys = iter_polygons(clipped)
        if polys:
            river_core = clean_polygon(max(polys, key=lambda p: p.area))

    # ---- 2) Other water polygons (ponds / lakes) from Overture + OSM ----
    other_polys: list[tuple[str, str | None, WaterKind, Polygon, list[str], bool]] = []
    river_zone = river_core.buffer(6.0) if river_core is not None else None
    for w in overture.water:
        if w.surface != "polygon":
            continue
        kind_map = {
            "pond": WaterKind.POND,
            "lake": WaterKind.LAKE,
            "reservoir": WaterKind.RESERVOIR,
            "river": WaterKind.RIVER,
            "canal": WaterKind.CANAL,
            "basin": WaterKind.BASIN,
            "stream": WaterKind.STREAM,
        }
        kind = kind_map.get(str(w.subtype or w.wclass or "").lower(), WaterKind.POND)
        for poly in iter_polygons(w.local_geom):
            if not poly.intersects(core_box):
                continue
            clipped = poly.intersection(core_box)
            for cp in iter_polygons(clipped):
                if cp.area < 25.0:
                    continue
                if river_zone is not None:
                    overlap = cp.intersection(river_zone).area
                    if overlap > 0.45 * cp.area:
                        continue
                other_polys.append((f"overture:{w.id}", w.name, kind, cp, [f"overture/{w.id}"], w.is_intermittent))

    for oid, tags, poly in iter_osm_polygons(osm):
        if not (tags.get("natural") == "water" or tags.get("water") or tags.get("landuse") == "reservoir"):
            continue
        if not poly.intersects(core_box):
            continue
        clipped = poly.intersection(core_box)
        for cp in iter_polygons(clipped):
            if cp.area < 25.0:
                continue
            if river_zone is not None:
                overlap = cp.intersection(river_zone).area
                if overlap > 0.45 * cp.area:
                    continue
            # De-duplicate against Overture polygons.
            if any(op.intersection(cp).area > 0.55 * cp.area for *_, op, _s, _i in other_polys):
                continue
            water_val = tags.get("water", "")
            kind = WaterKind.POND if water_val in ("pond", "", None) else {
                "lake": WaterKind.LAKE, "river": WaterKind.RIVER, "canal": WaterKind.CANAL,
                "stream": WaterKind.STREAM, "basin": WaterKind.BASIN, "reservoir": WaterKind.RESERVOIR,
            }.get(str(water_val), WaterKind.POND)
            other_polys.append((oid, tags.get("name"), kind, cp, [oid], tags.get("intermittent") == "yes"))

    # ---- 3) Water lines (日本沟 etc.) ----
    water_lines: list[tuple[str, str | None, WaterKind, LineString, list[str]]] = []
    for w in overture.water:
        if w.surface != "line":
            continue
        if w.name == "西支河":
            # Merged into the main river polygon record above.
            continue
        for ln in iter_lines(w.local_geom):
            if ln.length < 10 or not ln.intersects(core_box):
                continue
            clipped = ln.intersection(core_box)
            for seg in iter_lines(clipped):
                if seg.length < 10:
                    continue
                kind = WaterKind.CANAL if "canal" in str(w.subtype or "").lower() else WaterKind.RIVER
                water_lines.append((f"overture:{w.id}", w.name, kind, seg, [f"overture/{w.id}"]))

    # ---- 4) Bridge roads & railing chains ----
    bridge_road_ids: list[str] = []
    bridge_obstacles: list[Any] = []
    if river_core is not None:
        for r in roads:
            line = LineString(r.centerline)
            try:
                inter = line.intersection(river_core)
                ilen = sum(s.length for s in iter_lines(inter))
            except Exception:
                ilen = 0.0
            crosses = ilen > 1.0
            is_bridgeish = crosses or bool(getattr(r, "bridge", False))
            if crosses:
                bridge_road_ids.append(r.id)
            if is_bridgeish:
                half = CORRIDOR_HALF.get(str(r.profile_id), 5.0) + BRIDGE_OPENING_MARGIN_M
                bridge_obstacles.append(line.buffer(half, cap_style=2, join_style=2, quad_segs=3))
        # Also cut openings at any road corridor that physically touches the bank
        # (e.g. riverside levee roads crossing the embankment railing).
        for r in roads:
            line = LineString(r.centerline)
            try:
                if line.distance(river_core) < 3.0:
                    half = CORRIDOR_HALF.get(str(r.profile_id), 5.0) + 1.0
                    bridge_obstacles.append(line.buffer(half, cap_style=2, join_style=2, quad_segs=2))
            except Exception:
                continue

    railing_chains: list[list[Point2]] = []
    if river_core is not None:
        # Railings follow the smoothed shoreline, excluding the artificial
        # cut lines where the river exits the core box.
        boundary = LineString(list(river_core.exterior.coords))
        core_edge_zone = core_box.boundary.buffer(3.5)
        bank = boundary.difference(core_edge_zone)
        obstacles = unary_union(bridge_obstacles) if bridge_obstacles else None
        for seg in iter_lines(bank):
            if obstacles is not None:
                try:
                    seg = seg.difference(obstacles)
                except Exception:
                    pass
            for piece in iter_lines(seg):
                if piece.length < 8.0:
                    continue
                piece = piece.simplify(0.45, preserve_topology=False)
                if piece.length < 8.0:
                    continue
                railing_chains.append([(float(c[0]), float(c[1])) for c in piece.coords])
    elif centerline is not None:
        bank_lines: list[LineString] = []
        for sign in (1.0, -1.0):
            try:
                off = centerline.offset_curve(sign * RAILING_OFFSET_M, quad_segs=4, join_style="round")
            except Exception:
                try:
                    off = centerline.parallel_offset(RAILING_OFFSET_M if sign > 0 else -RAILING_OFFSET_M, "left", join_style=1)
                except Exception:
                    continue
            for ln in iter_lines(off):
                if ln.length > 5:
                    bank_lines.append(ln)
        clip_region = core_box.buffer(-1.0)
        obstacles = unary_union(bridge_obstacles) if bridge_obstacles else None
        for bl in bank_lines:
            clipped = bl.intersection(clip_region)
            for seg in iter_lines(clipped):
                if obstacles is not None:
                    try:
                        seg = seg.difference(obstacles)
                    except Exception:
                        pass
                for piece in iter_lines(seg):
                    if piece.length < 8.0:
                        continue
                    piece = piece.simplify(0.45, preserve_topology=False)
                    if piece.length < 8.0:
                        continue
                    railing_chains.append([(float(c[0]), float(c[1])) for c in piece.coords])

    # De-duplicate identical chains and sort deterministically.
    seen: set[tuple[int, int, int, int]] = set()
    uniq_chains: list[list[Point2]] = []
    for ch in railing_chains:
        if len(ch) < 2:
            continue
        k = (round(ch[0][0]), round(ch[0][1]), round(ch[-1][0]), round(ch[-1][1]))
        if k in seen:
            continue
        seen.add(k)
        uniq_chains.append(ch)
    uniq_chains.sort(key=lambda ch: (round(ch[0][1]), round(ch[0][0]), -len(ch)))

    # ---- 5) Assemble WaterRecords ----
    records: list[WaterRecord] = []
    idx = 0

    def next_id() -> str:
        nonlocal idx
        idx += 1
        return f"wat_{idx:05d}"

    if river_core is not None and river_core.area > 50.0:
        ext = ring_ccw(list(river_core.exterior.coords)[:-1])
        holes = [ring_cw(list(h.coords)[:-1]) for h in river_core.interiors]
        records.append(
            WaterRecord(
                id=next_id(),
                name="西支河",
                water_kind=WaterKind.RIVER,
                surface=WaterSurface.POLYGON,
                polygon=ext,
                holes=holes,
                centerline=None,
                width_m=round(RIVER_HALF_WIDTH_M * 2.0, 1),
                bank_width_m=4.0,
                water_level_m=WATER_LEVEL_M,
                riverbed_m=RIVERBED_M,
                bridge_road_ids=sorted(bridge_road_ids),
                embankment=True,
                intermittent=False,
                owner_cell_id="",
                cell_ids=[],
                source_ids=["overture:c04daa01", "osm/way/288487864"],
                railing_chains=uniq_chains if uniq_chains else None,
            )
        )

    # Other water polygons (deterministic by source id).
    other_polys.sort(key=lambda row: (round(row[3].centroid.y, 1), round(row[3].centroid.x, 1), row[0]))
    for oid, name, kind, poly, src, intermittent in other_polys:
        ext = ring_ccw(list(poly.exterior.coords)[:-1])
        holes = [ring_cw(list(h.coords)[:-1]) for h in poly.interiors]
        records.append(
            WaterRecord(
                id=next_id(),
                name=name,
                water_kind=kind,
                surface=WaterSurface.POLYGON,
                polygon=ext,
                holes=holes,
                width_m=None,
                bank_width_m=None,
                water_level_m=WATER_LEVEL_M,
                riverbed_m=RIVERBED_M,
                bridge_road_ids=[],
                embankment=False,
                intermittent=bool(intermittent),
                owner_cell_id="",
                cell_ids=[],
                source_ids=src,
            )
        )

    water_lines.sort(key=lambda row: (row[0], round(row[3].centroid.y, 1)))
    for oid, name, kind, seg, src in water_lines:
        pts = [(float(c[0]), float(c[1])) for c in seg.coords]
        if len(pts) < 2:
            continue
        records.append(
            WaterRecord(
                id=next_id(),
                name=name,
                water_kind=kind,
                surface=WaterSurface.LINE,
                polygon=None,
                holes=[],
                centerline=pts,
                width_m=10.0,
                bank_width_m=None,
                water_level_m=WATER_LEVEL_M,
                riverbed_m=RIVERBED_M,
                bridge_road_ids=[],
                embankment=False,
                intermittent=False,
                owner_cell_id="",
                cell_ids=[],
                source_ids=src,
            )
        )

    # Union of all water polygons for setback clipping / block carving.
    all_polys: list[Polygon] = []
    if river_core is not None:
        all_polys.append(river_core)
    all_polys.extend(row[3] for row in other_polys)
    water_union = unary_union(all_polys) if all_polys else None

    avg_width = 0.0
    if river_core is not None and centerline is not None:
        try:
            cl_len = centerline.intersection(core_box.buffer(30.0)).length or 1.0
            avg_width = river_core.area / cl_len
        except Exception:
            avg_width = 0.0

    meta = {
        "river_polygon_area_m2": round(river_core.area, 1) if river_core is not None else 0.0,
        "river_avg_width_m": round(avg_width, 1),
        "railing_chain_count": len(uniq_chains),
        "railing_total_length_m": round(sum(LineString(c).length for c in uniq_chains), 1),
        "bridge_road_ids": sorted(bridge_road_ids),
        "other_water_count": len(other_polys),
        "water_line_count": len(water_lines),
    }
    return WaterBuildResult(
        records=records,
        river_poly=river_core,
        river_centerline=centerline,
        railing_chains=uniq_chains,
        bridge_road_ids=sorted(bridge_road_ids),
        water_union=water_union,
        meta=meta,
    )
