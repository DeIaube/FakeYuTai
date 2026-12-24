"""Road network cleaning, dual-carriageway merging, PSLG junctions & bridge ramps.

Reads ``data/raw/osm_horizon.json`` roads, merges dual carriageways / parallel
bridge duplicates, builds a planar straight-line graph, chamfered junction
envelopes and raised-cosine bridge elevation profiles.
"""

from __future__ import annotations

import math
from collections import defaultdict
from typing import Any

import networkx as nx
from shapely.geometry import LineString, MultiLineString, Point, Polygon, box
from shapely.ops import linemerge, nearest_points, snap, unary_union
from shapely.strtree import STRtree

from .common import (
    Point2,
    clamp_num,
    iter_lines,
    resample_line,
    ring_ccw,
)
from .loader import OsmData, OsmWay, profiles_by_id
from .schema import (
    IntersectionKind,
    IntersectionRecord,
    RoadClass,
    RoadProfileId,
    RoadRecord,
    Wgs84Point,
)
from .common import inverse_many, project_ring

# Explicit street-name → profile overrides (task specification).
ARTERIAL_NAMES = {
    "湖陵二路",
    "观鱼大道",
    "北环路",
    "湖陵三路",
    "湖陵四路",
    "西环路",
    "东环路",
    "北三环路",
    "西支河桥",
}
OLD_TOWN_NAMES = {
    "鱼新一路",
    "湖陵一路",
    "鱼新二路",
    "古亭老街",
    "鱼新三路",
}
RIVERSIDE_NAME_PREFIXES = ("西支河",)

ROAD_CLASS_VALUES = {c.value for c in RoadClass}

PROFILE_PRIORITY = {
    "arterial_4lane": 0,
    "old_town_commercial": 1,
    "secondary_branch": 2,
    "riverside_trail_alley": 3,
    "custom": 4,
}

EXCLUDED_HIGHWAY = {"proposed", "construction", "raceway", "bus_guideway", "platform", "elevator"}


def normalize_road_class(raw: str | None) -> RoadClass:
    if not raw:
        return RoadClass.OTHER
    cls = raw[:-5] if raw.endswith("_link") else raw
    if cls in ("road", "yes"):
        cls = "unclassified"
    if cls in ROAD_CLASS_VALUES:
        return RoadClass(cls)
    return RoadClass.OTHER


def select_profile_id(name: str | None, road_class: RoadClass) -> RoadProfileId:
    if name:
        if name in ARTERIAL_NAMES:
            return RoadProfileId.ARTERIAL_4LANE
        if name in OLD_TOWN_NAMES:
            return RoadProfileId.OLD_TOWN_COMMERCIAL
        if any(name.startswith(p) for p in RIVERSIDE_NAME_PREFIXES):
            return RoadProfileId.RIVERSIDE_TRAIL_ALLEY
    if road_class in (RoadClass.TRUNK, RoadClass.PRIMARY):
        return RoadProfileId.ARTERIAL_4LANE
    if road_class in (
        RoadClass.SERVICE,
        RoadClass.PEDESTRIAN,
        RoadClass.CYCLEWAY,
        RoadClass.FOOTWAY,
        RoadClass.PATH,
        RoadClass.TRACK,
        RoadClass.STEPS,
    ):
        return RoadProfileId.RIVERSIDE_TRAIL_ALLEY
    return RoadProfileId.SECONDARY_BRANCH


def is_bridge_tags(tags: dict[str, Any]) -> bool:
    b = tags.get("bridge")
    if b is not None and str(b).lower() not in ("no", "false", "0"):
        return True
    return tags.get("man_made") == "bridge"


def is_tunnel_tags(tags: dict[str, Any]) -> bool:
    t = tags.get("tunnel")
    return t is not None and str(t).lower() not in ("no", "false", "0")


def corridor_half_width(profile_id: str, profiles: dict[str, dict[str, Any]]) -> float:
    p = profiles.get(profile_id)
    if not p:
        return 4.0
    return float(p.get("total_width_m", 10.0)) / 2.0


def road_corridor_polygon(record: RoadRecord, profiles: dict[str, dict[str, Any]], extra: float = 0.0) -> Polygon:
    half = corridor_half_width(str(record.profile_id), profiles) + extra
    line = LineString(record.centerline)
    return line.buffer(half, cap_style=2, join_style=2, quad_segs=3)


# --------------------------------------------------------------------------- #
# Base road construction
# --------------------------------------------------------------------------- #
def _build_named_group_records(
    name: str,
    named_ways: list[tuple[OsmWay, LineString, RoadClass, bool]],
    osm: OsmData,
    core_box: Polygon,
    profiles: dict[str, dict[str, Any]],
    meta: dict[str, Any],
) -> list[tuple[RoadRecord, dict[str, Any]]]:
    # Graph over OSM node ids with edge length weight.
    graph = nx.Graph()
    edge_meta: dict[tuple[int, int], dict[str, Any]] = {}
    for way, line, road_class, is_bridge in named_ways:
        nids = [n for n in way.nodes if n in osm.nodes_local]
        for a, b in zip(nids, nids[1:]):
            if a == b:
                continue
            pa, pb = osm.nodes_local[a], osm.nodes_local[b]
            d = math.hypot(pa[0] - pb[0], pa[1] - pb[1])
            if d <= 1e-6:
                continue
            key = (min(a, b), max(a, b))
            if key not in edge_meta or d < edge_meta[key]["weight"]:
                edge_meta[key] = {
                    "weight": d,
                    "bridge": is_bridge,
                    "way_id": way.id,
                    "oneway": str(way.tags.get("oneway", "")).lower() in ("yes", "true", "1", "-1"),
                }
                graph.add_edge(a, b, weight=d)

    records: list[tuple[RoadRecord, dict[str, Any]]] = []
    for comp_nodes in nx.connected_components(graph):
        sub = graph.subgraph(comp_nodes)
        total_len = sum(d["weight"] for _, _, d in sub.edges(data=True))
        if total_len < 20.0 or len(sub) < 2:
            continue
        # Quick core intersection check.
        xs = [osm.nodes_local[n][0] for n in sub.nodes]
        zs = [osm.nodes_local[n][1] for n in sub.nodes]
        if (
            max(xs) < core_box.bounds[0]
            or min(xs) > core_box.bounds[2]
            or max(zs) < core_box.bounds[1]
            or min(zs) > core_box.bounds[3]
        ):
            continue
        # Choose the pair of nodes with maximum *Euclidean* separation (road
        # extents) and take the shortest path between them. This yields one
        # clean carriageway trajectory instead of looping around dual-carriageway
        # connectors (which a graph-diameter sweep would do).
        nodes_list = list(sub.nodes)
        u = nodes_list[0]
        v = nodes_list[-1]
        best_d2 = -1.0
        max_n = len(nodes_list)
        if max_n > 450:
            # Subsample long chains to keep the quadratic search cheap.
            stride = max(1, max_n // 400)
            nodes_list = nodes_list[::stride]
        for i in range(len(nodes_list)):
            xi, zi = osm.nodes_local[nodes_list[i]]
            for j in range(i + 1, len(nodes_list)):
                xj, zj = osm.nodes_local[nodes_list[j]]
                d2 = (xi - xj) ** 2 + (zi - zj) ** 2
                if d2 > best_d2:
                    best_d2 = d2
                    u = nodes_list[i]
                    v = nodes_list[j]
        if u == v:
            continue
        path_nodes = nx.shortest_path(sub, u, v, weight="weight")
        pts = [osm.nodes_local[n] for n in path_nodes]
        if len(pts) < 2:
            continue
        path_bridge_len = 0.0
        path_total = 0.0
        source_ids: list[str] = []
        oneway_edges = 0
        for a, b in zip(path_nodes, path_nodes[1:]):
            em = edge_meta[(min(a, b), max(a, b))]
            path_total += em["weight"]
            if em["bridge"]:
                path_bridge_len += em["weight"]
            if em["oneway"]:
                oneway_edges += 1
            wid = f"way/{em['way_id']}"
            if wid not in source_ids:
                source_ids.append(wid)
        line = LineString(pts)
        clipped = line.intersection(core_box)
        for part in iter_lines(clipped):
            if part.length < 6.0:
                continue
            part = part.simplify(0.2, preserve_topology=True)
            if part.length < 6.0:
                continue
            rec, m = _make_road_record(
                line=part,
                name=name,
                road_class=named_ways[0][2],
                tags=named_ways[0][0].tags,
                profiles=profiles,
                source_ids=source_ids,
                bridge_ratio=(path_bridge_len / path_total) if path_total > 0 else 0.0,
                oneway=False,
                force_bridge=False,
            )
            records.append((rec, m))
    return records


def _merge_unnamed_lines(
    ways: list[tuple[OsmWay, LineString, RoadClass, bool]],
    core_box: Polygon,
) -> list[tuple[LineString, list[str], bool, dict[str, Any]]]:
    if not ways:
        return []
    lines = [w[1] for w in ways]
    unioned = unary_union(lines)
    if isinstance(unioned, LineString):
        merged = unioned
    else:
        try:
            merged = linemerge(unioned)
        except Exception:
            merged = unioned
    out: list[tuple[LineString, list[str], bool, dict[str, Any]]] = []
    for part in iter_lines(merged):
        clipped = part.intersection(core_box)
        for seg in iter_lines(clipped):
            if seg.length < 6.0:
                continue
            seg = seg.simplify(0.2, preserve_topology=True)
            mid = seg.interpolate(0.5, normalized=True)
            # Find nearest original way for attributes / source ids.
            best_idx = 0
            best_d = float("inf")
            for idx, (_, ln, _, _) in enumerate(ways):
                d = ln.distance(mid)
                if d < best_d:
                    best_d = d
                    best_idx = idx
            way, _, road_class, is_bridge = ways[best_idx]
            src: list[str] = []
            for idx, (w2, ln, _, _) in enumerate(ways):
                if ln.distance(mid) <= 0.3 and len(src) < 6:
                    sid = f"way/{w2.id}"
                    if sid not in src:
                        src.append(sid)
            if not src:
                src = [f"way/{way.id}"]
            out.append((seg, src, is_bridge, {"road_class": road_class, "tags": way.tags}))
    return out


def _parallel_overlap_fraction(line: LineString, other: LineString, tol: float = 42.0) -> float:
    """Fraction of sampled points on ``line`` lying within ``tol`` of ``other``
    and travelling roughly parallel to it."""
    if line.length < 30.0 or other.length < 30.0:
        return 0.0
    n = max(4, int(line.length / 18.0))
    close = 0
    for i in range(n):
        d = line.length * (i + 0.5) / n
        p = line.interpolate(d)
        if other.distance(p) > tol:
            continue
        q = other.interpolate(other.project(p))
        eps = 4.0
        p0 = line.interpolate(max(0.0, d - eps))
        p1 = line.interpolate(min(line.length, d + eps))
        q0 = other.interpolate(max(0.0, other.project(p) - eps))
        q1 = other.interpolate(min(other.length, other.project(p) + eps))
        ax, ay = p1.x - p0.x, p1.y - p0.y
        bx, by = q1.x - q0.x, q1.y - q0.y
        la = math.hypot(ax, ay) or 1.0
        lb = math.hypot(bx, by) or 1.0
        if abs((ax * bx + ay * by) / (la * lb)) >= 0.75:
            close += 1
    return close / n


def _make_road_record(
    *,
    line: LineString,
    name: str | None,
    road_class: RoadClass,
    tags: dict[str, Any],
    profiles: dict[str, dict[str, Any]],
    source_ids: list[str],
    bridge_ratio: float,
    oneway: bool,
    force_bridge: bool,
) -> tuple[RoadRecord, dict[str, Any]]:
    profile_id = select_profile_id(name, road_class)
    prof = profiles.get(str(profile_id), {})
    carriage = float(prof.get("carriageway_width_m", 0.0) or 0.0)
    total_w = float(prof.get("total_width_m", 8.0) or 8.0)
    width_m = carriage if carriage > 0 else max(2.0, total_w)
    lanes_raw = tags.get("lanes")
    lanes: int | None
    if profile_id == RoadProfileId.RIVERSIDE_TRAIL_ALLEY:
        lanes = None
    else:
        prof_lanes = int(prof.get("lanes_total", 2) or 2)
        try:
            lanes = max(1, int(str(lanes_raw).split(";")[0])) if lanes_raw else max(1, prof_lanes)
        except (TypeError, ValueError):
            lanes = max(1, prof_lanes)
    bridge = bool(force_bridge or bridge_ratio >= 0.5)
    coords = [(float(c[0]), float(c[1])) for c in line.coords]
    rec = RoadRecord(
        id="",
        name=name,
        road_class=road_class,
        profile_id=profile_id,
        lanes=lanes,
        width_m=round(width_m, 2),
        oneway=bool(oneway),
        bridge=bridge,
        tunnel=is_tunnel_tags(tags),
        surface=tags.get("surface") if tags.get("surface") else None,
        layer=int(str(tags.get("layer", 0) or 0)) if str(tags.get("layer", "0") or "0").lstrip("-").isdigit() else 0,
        centerline=coords,
        length_m=max(0.01, float(line.length)),
        intersection_ids=[],
        owner_cell_id="",
        cell_ids=[],
        source_ids=source_ids,
        centerline_y=[0.0] * len(coords),
        bike_lane_w=float(prof.get("bike_lane_width_m", 0.0) or 0.0),
        sidewalk_w=float(prof.get("sidewalk_width_m", 0.0) or 0.0),
        has_median=float(prof.get("median_width_m", 0.0) or 0.0) > 0.0,
        has_guardrail=float(prof.get("median_width_m", 0.0) or 0.0) > 0.0 or bridge,
    )
    meta = {
        "bridge_ratio": bridge_ratio,
        "total_width_m": total_w,
        "profile_priority": PROFILE_PRIORITY.get(str(profile_id), 9),
    }
    return rec, meta


def build_roads(
    osm: OsmData,
    profile_doc: dict[str, Any],
    core_box: Polygon,
) -> tuple[list[RoadRecord], dict[str, dict[str, Any]]]:
    """Build cleaned, clipped, named roads (no bridge elevation yet)."""
    profiles = profiles_by_id(profile_doc)

    raw_ways: list[tuple[OsmWay, LineString, RoadClass, bool]] = []
    for way in osm.ways:
        tags = way.tags
        hw = tags.get("highway")
        if not hw or hw in EXCLUDED_HIGHWAY:
            continue
        pts = osm.way_points(way)
        if len(pts) < 2:
            continue
        line = LineString(pts)
        if not line.intersects(core_box):
            continue
        raw_ways.append((way, line, normalize_road_class(hw), is_bridge_tags(tags)))

    # Assign unnamed primary/trunk bridge ways to the nearest named road group
    # (cleans up parallel duplicate bridge geometry such as 湖陵二路 across 西支河).
    named_ways = [w for w in raw_ways if w[0].name]
    unnamed_ways = [w for w in raw_ways if not w[0].name]
    bridge_assigned: list[tuple[OsmWay, LineString, RoadClass, bool]] = []
    remaining_unnamed: list[tuple[OsmWay, LineString, RoadClass, bool]] = []
    for item in unnamed_ways:
        way, line, road_class, is_bridge = item
        if is_bridge and road_class in (RoadClass.PRIMARY, RoadClass.TRUNK) and named_ways:
            best = None
            best_d = 45.0
            for nw in named_ways:
                if nw[2] not in (RoadClass.PRIMARY, RoadClass.TRUNK):
                    continue
                d = line.distance(nw[1])
                if d < best_d:
                    best_d = d
                    best = nw
            if best is not None and best[0].name:
                # Re-label to the nearest named road group (name only, keep original tags).
                cloned = OsmWay(
                    id=way.id,
                    nodes=way.nodes,
                    tags={**way.tags, "name": best[0].name},
                )
                bridge_assigned.append((cloned, line, road_class, is_bridge))
                continue
        remaining_unnamed.append(item)

    # Group named ways by name.
    groups: dict[str, list[tuple[OsmWay, LineString, RoadClass, bool]]] = defaultdict(list)
    for item in named_ways + bridge_assigned:
        nm = item[0].name or ""
        if nm:
            groups[nm].append(item)

    built: list[tuple[RoadRecord, dict[str, Any]]] = []
    for name, items in groups.items():
        built.extend(_build_named_group_records(name, items, osm, core_box, profiles, {}))

    # Unnamed ways: merge connected lines per class.
    unnamed_by_class: dict[RoadClass, list[tuple[OsmWay, LineString, RoadClass, bool]]] = defaultdict(list)
    for item in remaining_unnamed:
        unnamed_by_class[item[2]].append(item)
    for road_class, items in unnamed_by_class.items():
        for seg, src, is_bridge, info in _merge_unnamed_lines(items, core_box):
            rec, m = _make_road_record(
                line=seg,
                name=None,
                road_class=road_class,
                tags=info["tags"],
                profiles=profiles,
                source_ids=src,
                bridge_ratio=1.0 if is_bridge else 0.0,
                oneway=str(info["tags"].get("oneway", "")).lower() in ("yes", "true", "1", "-1"),
                force_bridge=False,
            )
            built.append((rec, m))

    # Deterministic ordering and ids.
    def sort_key(item: tuple[RoadRecord, dict[str, Any]]):
        rec = item[0]
        c = LineString(rec.centerline).centroid if len(rec.centerline) >= 2 else Point(0, 0)
        return (
            PROFILE_PRIORITY.get(str(rec.profile_id), 9),
            rec.name or "￿",
            round(c.x, 1),
            round(c.y, 1),
            -rec.length_m,
        )

    # Drop parallel duplicate carriageway records of the same named road
    # (e.g. 北环路 where the opposite carriageway is a disconnected component).
    built.sort(key=sort_key)
    kept_named: dict[str, list[LineString]] = defaultdict(list)
    deduped: list[tuple[RoadRecord, dict[str, Any]]] = []
    unnamed_built: list[tuple[RoadRecord, dict[str, Any]]] = []
    named_built: list[tuple[RoadRecord, dict[str, Any]]] = []
    for item in built:
        (named_built if item[0].name else unnamed_built).append(item)
    for rec, m in sorted(named_built, key=lambda it: -it[0].length_m):
        nm = rec.name or ""
        line = LineString(rec.centerline)
        duplicate = False
        for other in kept_named[nm]:
            if _parallel_overlap_fraction(line, other) >= 0.62:
                duplicate = True
                break
        if duplicate:
            continue
        kept_named[nm].append(line)
        deduped.append((rec, m))
    deduped.extend(unnamed_built)
    built = deduped

    built.sort(key=sort_key)
    records: list[RoadRecord] = []
    meta_by_id: dict[str, dict[str, Any]] = {}
    for idx, (rec, m) in enumerate(built, start=1):
        rid = f"rd_{idx:04d}"
        rec = rec.model_copy(update={"id": rid})
        records.append(rec)
        meta_by_id[rid] = m
    return records, meta_by_id


# --------------------------------------------------------------------------- #
# PSLG intersections
# --------------------------------------------------------------------------- #
def _snap_roads(roads: list[RoadRecord]) -> list[LineString]:
    lines = [LineString(r.centerline) for r in roads]
    if not lines:
        return []
    base = unary_union(lines)
    snapped = []
    for ln in lines:
        try:
            s = snap(ln, base, 1.0)
            snapped.append(s if isinstance(s, LineString) and s.length > 0 else ln)
        except Exception:
            snapped.append(ln)
    return snapped


def _build_junction_polygon(
    node: Point2,
    arms: list[tuple[Point2, float]],
) -> list[Point2] | None:
    """Rounded-corner junction envelope: central fillet disc ∪ arm rectangles.

    ``arms`` is a list of (outward unit direction, road half-width).
    """
    if not arms:
        return None
    # Merge arms that are within 22° of each other (avoid acute-angle spikes).
    merged: list[tuple[Point2, float]] = []
    for d, hw in sorted(arms, key=lambda a: math.atan2(a[0][1], a[0][0])):
        if merged:
            pd, phw = merged[-1]
            dot = pd[0] * d[0] + pd[1] * d[1]
            ang = math.degrees(math.acos(clamp_num(dot, -1.0, 1.0)))
            if ang < 22.0:
                # keep wider envelope, average direction
                nx_ = pd[0] + d[0]
                nz_ = pd[1] + d[1]
                ln = math.hypot(nx_, nz_) or 1.0
                merged[-1] = ((nx_ / ln, nz_ / ln), max(phw, hw))
                continue
        merged.append((d, hw))
    # Circular wrap merge
    if len(merged) >= 2:
        d0, hw0 = merged[0]
        dl, hwl = merged[-1]
        dot = d0[0] * dl[0] + d0[1] * dl[1]
        ang = math.degrees(math.acos(clamp_num(dot, -1.0, 1.0)))
        if ang < 22.0:
            nx_ = d0[0] + dl[0]
            nz_ = d0[1] + dl[1]
            ln = math.hypot(nx_, nz_) or 1.0
            merged[0] = ((nx_ / ln, nz_ / ln), max(hw0, hwl))
            merged.pop()

    max_hw = max(hw for _, hw in merged)
    R = clamp_num(max_hw * 1.45, 5.0, 12.0)
    center = Point(node[0], node[1])
    shapes: list[Any] = [center.buffer(R, quad_segs=5)]
    for (dx, dz), hw in merged:
        half = clamp_num(hw, 2.0, 9.5)
        arm_len = R + clamp_num(hw * 0.8, 2.0, 6.0)
        # rectangle from center along direction
        px, pz = -dz, dx
        hw_use = min(half, R + 0.5)
        p1 = (node[0] + px * hw_use, node[1] + pz * hw_use)
        p2 = (node[0] - px * hw_use, node[1] - pz * hw_use)
        q1 = (node[0] + dx * arm_len + px * hw_use, node[1] + dz * arm_len + pz * hw_use)
        q2 = (node[0] + dx * arm_len - px * hw_use, node[1] + dz * arm_len - pz * hw_use)
        try:
            shapes.append(Polygon([p1, q1, q2, p2]))
        except Exception:
            continue
    try:
        poly = unary_union(shapes)
        if not isinstance(poly, Polygon):
            poly = max(getattr(poly, "geoms", [poly]), key=lambda g: getattr(g, "area", 0.0))
        if not isinstance(poly, Polygon) or poly.is_empty:
            return None
        minx, minz, maxx, maxz = poly.bounds
        if (maxx - minx) > 70.0 or (maxz - minz) > 70.0:
            poly = center.buffer(min(R, 8.0), quad_segs=5)
        poly = poly.simplify(0.35, preserve_topology=True)
        if not isinstance(poly, Polygon) or poly.is_empty:
            return None
        ring = ring_ccw(list(poly.exterior.coords)[:-1])
        if len(ring) < 3:
            return None
        return ring
    except Exception:
        return None


def build_intersections(
    roads: list[RoadRecord],
    osm: OsmData,
    core_box: Polygon,
    profile_doc: dict[str, Any],
) -> tuple[list[IntersectionRecord], dict[str, dict[str, Any]]]:
    """Noded PSLG junction detection + chamfered polygons + signal flags."""
    if not roads:
        return [], {}
    profiles = profiles_by_id(profile_doc)
    road_lines = _snap_roads(roads)
    # Route each road for quick id lookup by midpoint proximity.
    road_geoms = [(r.id, LineString(r.centerline), r) for r in roads]

    noded = unary_union(road_lines)
    merged = linemerge(noded)
    edges = iter_lines(merged)
    if not edges:
        return [], {}

    def key(pt: Point2) -> tuple[int, int]:
        return (int(round(pt[0] * 10)), int(round(pt[1] * 10)))

    edge_rows: list[dict[str, Any]] = []
    incident: dict[tuple[int, int], list[dict[str, Any]]] = defaultdict(list)
    for ln in edges:
        if ln.length < 1.0:
            continue
        coords = list(ln.coords)
        a = (float(coords[0][0]), float(coords[0][1]))
        b = (float(coords[-1][0]), float(coords[-1][1]))
        ka, kb = key(a), key(b)
        if ka == kb:
            continue
        mid = ln.interpolate(0.5, normalized=True)
        best_road = None
        best_d = float("inf")
        for rid, rline, rec in road_geoms:
            d = rline.distance(mid)
            if d < best_d:
                best_d = d
                best_road = rec
        if best_road is None or best_d > 2.5:
            continue
        row = {
            "line": ln,
            "a": a,
            "b": b,
            "ka": ka,
            "kb": kb,
            "road": best_road,
        }
        edge_rows.append(row)
        incident[ka].append(row)
        incident[kb].append(row)

    signal_nodes = [
        (nid, osm.nodes_local[nid])
        for nid, tags in osm.node_tags.items()
        if tags.get("highway") == "traffic_signals" and nid in osm.nodes_local
    ]
    signal_pts = [(nid, Point(pt[0], pt[1])) for nid, pt in signal_nodes]

    # Node world positions from rounded keys.
    node_pos: dict[tuple[int, int], Point2] = {}
    for row in edge_rows:
        node_pos[row["ka"]] = row["a"]
        node_pos[row["kb"]] = row["b"]

    junctions: list[dict[str, Any]] = []
    for k, inc in incident.items():
        if len(inc) < 3:
            continue
        pos = node_pos[k]
        if not core_box.contains(Point(pos[0], pos[1])):
            # allow boundary-touching junctions slightly inside
            if core_box.distance(Point(pos[0], pos[1])) > 1.0:
                continue
        # Arms: direction outward along each incident edge.
        arms: list[tuple[Point2, float]] = []
        road_set: dict[str, RoadRecord] = {}
        for row in inc:
            ln: LineString = row["line"]
            other = row["b"] if row["ka"] == k else row["a"]
            dx = other[0] - pos[0]
            dz = other[1] - pos[1]
            dlen = math.hypot(dx, dz)
            if dlen < 1e-6:
                # use 2nd vertex
                coords = list(ln.coords)
                if row["ka"] == k and len(coords) > 1:
                    dx = coords[1][0] - pos[0]
                    dz = coords[1][1] - pos[1]
                else:
                    dx = coords[-2][0] - pos[0]
                    dz = coords[-2][1] - pos[1]
                dlen = math.hypot(dx, dz) or 1.0
            u = (dx / dlen, dz / dlen)
            rec: RoadRecord = row["road"]
            road_set[rec.id] = rec
            arms.append((u, float(rec.width_m) / 2.0))

        # Distinct arms (merge collinear duplicate directions for degree count).
        arm_dirs: list[Point2] = []
        for u, _ in arms:
            dup = False
            for v in arm_dirs:
                if u[0] * v[0] + u[1] * v[1] > 0.94:
                    dup = True
                    break
            if not dup:
                arm_dirs.append(u)
        degree = len(arm_dirs)
        if degree < 3:
            continue

        road_list = sorted(
            road_set.values(),
            key=lambda r: (
                PROFILE_PRIORITY.get(str(r.profile_id), 9),
                -(r.width_m),
                r.id,
            ),
        )
        named = [r for r in road_list if r.name]
        names: list[str] = []
        for r in named:
            if r.name and r.name not in names:
                names.append(r.name)
        if len(names) >= 2:
            jname = f"{names[0]} × {names[1]}"
        elif names:
            jname = names[0]
        else:
            jname = None

        # Signal: OSM signal node nearby OR main×main / main×secondary crossing.
        near_signal_id: int | None = None
        near_signal_d = 16.0
        for nid, spt in signal_pts:
            d = spt.distance(Point(pos[0], pos[1]))
            if d < near_signal_d:
                near_signal_d = d
                near_signal_id = nid
        profiles_in = [str(r.profile_id) for r in road_list]
        drivable_roads = [r for r in road_list if str(r.profile_id) != "riverside_trail_alley"]
        major_hits = sum(1 for r in drivable_roads if str(r.profile_id) in ("arterial_4lane", "old_town_commercial"))
        secondary_hits = sum(1 for r in drivable_roads if str(r.profile_id) == "secondary_branch")
        has_signal = near_signal_id is not None or (
            major_hits >= 1 and len(drivable_roads) >= 2 and major_hits + secondary_hits >= 2
        )

        kind = IntersectionKind.SIGNALIZED if has_signal else IntersectionKind.JUNCTION
        # Bridge head detection: incident road has elevated deck within 35m.
        for r in road_list:
            if r.bridge:
                kind = IntersectionKind.BRIDGE_HEAD
                break

        poly_ring = _build_junction_polygon(pos, arms)
        junctions.append(
            {
                "key": k,
                "pos": pos,
                "road_ids": [r.id for r in road_list],
                "roads": road_list,
                "degree": degree,
                "name": jname,
                "has_signal": bool(has_signal),
                "signal_node_id": near_signal_id,
                "kind": kind,
                "polygon": poly_ring,
            }
        )

    # Deterministic ids: west→east, north→south (z ascending = north first).
    junctions.sort(key=lambda j: (round(j["pos"][1], 1), round(j["pos"][0], 1)))
    records: list[IntersectionRecord] = []
    meta: dict[str, dict[str, Any]] = {}
    for idx, j in enumerate(junctions, start=1):
        jid = f"int_{idx:04d}"
        pos = j["pos"]
        lon, lat = inverse_many([pos])[0]
        rec = IntersectionRecord(
            id=jid,
            osm_node_id=str(j["signal_node_id"]) if j["signal_node_id"] is not None else None,
            name=j["name"],
            kind=j["kind"],
            position=pos,
            wgs84=Wgs84Point(lon=lon, lat=lat),
            road_ids=j["road_ids"],
            degree=int(j["degree"]),
            has_signal=bool(j["has_signal"]),
            owner_cell_id="",
            polygon=j["polygon"],
            elevation_m=0.0,
        )
        records.append(rec)
        meta[jid] = {
            "roads": j["roads"],
            "key": j["key"],
            "polygon_area": Polygon(j["polygon"]).area if j["polygon"] else 0.0,
        }
    return records, meta


def attach_intersections_to_roads(
    roads: list[RoadRecord],
    intersections: list[IntersectionRecord],
) -> list[RoadRecord]:
    by_rid: dict[str, list[str]] = defaultdict(list)
    for it in intersections:
        for rid in it.road_ids:
            by_rid[rid].append(it.id)
    return [
        r.model_copy(update={"intersection_ids": by_rid.get(r.id, [])})
        for r in roads
    ]


# --------------------------------------------------------------------------- #
# Bridge elevation profiles
# --------------------------------------------------------------------------- #
BRIDGE_PEAK_M = 1.50
MAX_GRADE = 0.05
RAMP_TARGET_M = 48.0  # raised-cosine ramp length achieving H*pi/(2L) <= 5% for H=1.5


def _cosine_ramp_y(t: float, h: float, length: float) -> float:
    if t <= 0.0:
        return 0.0
    if t >= length:
        return h
    return h * 0.5 * (1.0 - math.cos(math.pi * (t / length)))


def apply_bridge_elevations(
    roads: list[RoadRecord],
    intersections: list[IntersectionRecord],
    river_poly: Polygon | None,
    profile_doc: dict[str, Any],
) -> tuple[list[RoadRecord], list[dict[str, Any]]]:
    """Densify bridge-crossing roads and assign raised-cosine centerline_y."""
    reports: list[dict[str, Any]] = []
    if river_poly is None:
        return roads, reports
    junction_pts = [Point(it.position[0], it.position[1]) for it in intersections]
    out: list[RoadRecord] = []

    for rec in roads:
        line = LineString(rec.centerline)
        crossings: list[tuple[float, float]] = []
        try:
            inter = line.intersection(river_poly)
            for seg in iter_lines(inter):
                if seg.length < 0.5:
                    continue
                p0 = Point(seg.coords[0])
                p1 = Point(seg.coords[-1])
                d0 = line.project(p0)
                d1 = line.project(p1)
                a, b = min(d0, d1), max(d0, d1)
                crossings.append((a, b))
        except Exception:
            crossings = []
        # Merge overlapping intervals.
        crossings.sort()
        merged: list[list[float]] = []
        for a, b in crossings:
            if merged and a <= merged[-1][1] + 0.5:
                merged[-1][1] = max(merged[-1][1], b)
            else:
                merged.append([a, b])

        if not merged and rec.bridge and line.length < 260.0:
            # Bridge-tagged short segment without direct polygon crossing.
            c = line.length * 0.5
            merged = [[max(0.0, c - 15.0), min(line.length, c + 15.0)]]
        if not merged:
            # Keep original vertices with zero elevation.
            out.append(rec.model_copy(update={"centerline_y": [0.0] * len(rec.centerline)}))
            continue

        total = line.length
        # Use outermost crossing span as bridge deck plateau.
        a = merged[0][0]
        b = merged[-1][1]
        pad = 1.5
        deck_a = max(0.0, a - pad)
        deck_b = min(total, b + pad)

        # Nearest junction distances along the line, bounding ramp extents.
        # Junctions sitting on/near the bridge deck (bridgeheads / levee
        # crossings) are already at deck height and must not force the ramp to
        # collapse to zero.
        jdists: list[float] = []
        for jp in junction_pts:
            if line.distance(jp) <= 10.0:
                jd = line.project(jp)
                if deck_a - 12.0 <= jd <= deck_b + 12.0:
                    continue
                jdists.append(jd)
        left_bound = 0.0
        for jd in jdists:
            if jd < deck_a - 1.0:
                left_bound = max(left_bound, jd)
        right_bound = total
        for jd in jdists:
            if jd > deck_b + 1.0:
                right_bound = min(right_bound, jd)

        avail_left = max(0.0, deck_a - left_bound)
        avail_right = max(0.0, right_bound - deck_b)
        ramp_left = min(RAMP_TARGET_M, avail_left)
        ramp_right = min(RAMP_TARGET_M, avail_right)
        # If a ground junction sits just past the start of a full-length ramp,
        # the ramp height there is only a few centimetres (effectively flush);
        # keep the full 48 m cosine so the deck reaches +1.50 m.
        if ramp_left < RAMP_TARGET_M and deck_a >= RAMP_TARGET_M:
            t_j = RAMP_TARGET_M - avail_left
            y_j = BRIDGE_PEAK_M * 0.5 * (1.0 - math.cos(math.pi * t_j / RAMP_TARGET_M))
            if y_j <= 0.08:
                ramp_left = RAMP_TARGET_M
        if ramp_right < RAMP_TARGET_M and (total - deck_b) >= RAMP_TARGET_M:
            t_j = RAMP_TARGET_M - avail_right
            y_j = BRIDGE_PEAK_M * 0.5 * (1.0 - math.cos(math.pi * t_j / RAMP_TARGET_M))
            if y_j <= 0.08:
                ramp_right = RAMP_TARGET_M
        if min(ramp_left, ramp_right) < 8.0:
            out.append(rec.model_copy(update={"centerline_y": [0.0] * len(rec.centerline)}))
            continue
        # Height limited so max cosine slope H*pi/(2L) <= MAX_GRADE (with a
        # small margin for 1 mm output quantisation of centerline_y).
        max_slope_len = (MAX_GRADE * 0.99) * 2.0 * min(ramp_left, ramp_right) / math.pi
        h_eff = min(BRIDGE_PEAK_M, max_slope_len)
        if h_eff < 0.25:
            out.append(rec.model_copy(update={"centerline_y": [0.0] * len(rec.centerline)}))
            continue

        # Sample distances: 5m grid + exact breakpoints.
        special = {0.0, total, deck_a, deck_b, deck_a - ramp_left, deck_b + ramp_right}
        for frac_j in ():
            pass
        step = 5.0
        n = max(2, int(math.ceil(total / step)))
        dists = {total * i / n for i in range(n + 1)}
        dists.update(d for d in special if 0.0 <= d <= total)
        dists_sorted = sorted(dists)

        pts: list[Point2] = []
        ys: list[float] = []
        for d in dists_sorted:
            p = line.interpolate(d)
            if d < deck_a - ramp_left:
                y = 0.0
            elif d < deck_a:
                y = _cosine_ramp_y(d - (deck_a - ramp_left), h_eff, ramp_left)
            elif d <= deck_b:
                y = h_eff
            elif d <= deck_b + ramp_right:
                y = h_eff * 0.5 * (1.0 + math.cos(math.pi * (d - deck_b) / ramp_right))
            else:
                y = 0.0
            pts.append((float(p.x), float(p.y)))
            ys.append(float(round(y, 3)))
        # Remove consecutive duplicate points (possible at 0/total collisions).
        clean_pts: list[Point2] = []
        clean_ys: list[float] = []
        for p, y in zip(pts, ys):
            if clean_pts and abs(clean_pts[-1][0] - p[0]) < 0.05 and abs(clean_pts[-1][1] - p[1]) < 0.05:
                if y > clean_ys[-1]:
                    clean_ys[-1] = y
                continue
            clean_pts.append(p)
            clean_ys.append(y)
        if len(clean_pts) < 2:
            out.append(rec.model_copy(update={"centerline_y": [0.0] * len(rec.centerline)}))
            continue

        new_line = LineString(clean_pts)
        elevated_span = deck_b - deck_a
        bridge_flag = bool(
            rec.bridge
            or (elevated_span >= 0.35 * total and total < 240.0)
        )
        grade_max = h_eff * math.pi / (2.0 * min(ramp_left, ramp_right))
        out.append(
            rec.model_copy(
                update={
                    "centerline": clean_pts,
                    "centerline_y": clean_ys,
                    "length_m": round(float(new_line.length), 2),
                    "bridge": bridge_flag,
                    "has_guardrail": bool(rec.has_guardrail) or bridge_flag,
                }
            )
        )
        reports.append(
            {
                "road_id": rec.id,
                "name": rec.name,
                "peak_m": round(h_eff, 2),
                "bridge_flag": bridge_flag,
                "deck_span_m": round(elevated_span, 1),
                "ramp_left_m": round(ramp_left, 1),
                "ramp_right_m": round(ramp_right, 1),
                "max_slope_pct": round(grade_max * 100.0, 2),
                "total_length_m": round(total, 1),
            }
        )
    return out, reports


def road_elevation_at(road: RoadRecord, pt: Point2) -> float:
    """Sample road centerline Y at the nearest centreline point."""
    if not road.centerline_y or len(road.centerline_y) != len(road.centerline):
        return 0.0
    xs = [c[0] for c in road.centerline]
    zs = [c[1] for c in road.centerline]
    best = min(range(len(xs)), key=lambda i: (xs[i] - pt[0]) ** 2 + (zs[i] - pt[1]) ** 2)
    return float(road.centerline_y[best])


def road_by_id(roads: list[RoadRecord]) -> dict[str, RoadRecord]:
    return {r.id: r for r in roads}
