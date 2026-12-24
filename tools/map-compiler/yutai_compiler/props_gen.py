"""Procedural street furniture & tree prop batches (structure-of-arrays)."""

from __future__ import annotations

import math
from collections import defaultdict
from typing import Any

from shapely.geometry import LineString, Point, Polygon
from shapely.strtree import STRtree

from .common import HashRng, Point2, hash32, iter_lines
from .roads import corridor_half_width, road_elevation_at
from .schema import PropBatchSOA, PropType, ShopBusinessKind
from .waters import WaterBuildResult

TREE_SPACING_M = 13.0
WILLOW_SPACING_M = 14.0
LAMP_ARTERIAL_SPACING_M = 28.0
LAMP_SECONDARY_SPACING_M = 32.0
INTERSECTION_TREE_CLEAR_M = 14.0
INTERSECTION_LAMP_CLEAR_M = 12.0
GUARDRAIL_SPACING_M = 2.0


class _BatchCollector:
    def __init__(self) -> None:
        self.rows: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)

    def add(
        self,
        prop_type: PropType,
        archetype: str,
        *,
        x: float,
        y: float,
        z: float,
        rot: float,
        scale: float,
        seed: int,
        color: int = 0,
        flags: int = 0,
        label: str | None = None,
    ) -> None:
        self.rows[(str(prop_type), archetype)].append(
            {
                "px": round(float(x), 2),
                "py": round(float(y), 2),
                "pz": round(float(z), 2),
                "rot": round(float(rot), 3),
                "scale": round(float(scale), 3),
                "seed": int(seed) & 0xFFFFFFFF,
                "color": int(color),
                "flags": int(flags),
                "label": label,
            }
        )

    def build(self) -> list[PropBatchSOA]:
        batches: list[PropBatchSOA] = []
        for (ptype, arch), items in sorted(self.rows.items(), key=lambda kv: (kv[0][0], kv[0][1])):
            if not items:
                continue
            labels = [it["label"] or "" for it in items]
            has_labels = any(l != "" for l in labels)
            batches.append(
                PropBatchSOA(
                    batch_id=f"pb_{ptype}_{arch}",
                    prop_type=PropType(ptype),
                    archetype=arch,
                    owner_cell_id="",
                    cell_ids=[],
                    count=len(items),
                    px=[it["px"] for it in items],
                    py=[it["py"] for it in items],
                    pz=[it["pz"] for it in items],
                    rot_y_rad=[it["rot"] for it in items],
                    scale=[it["scale"] for it in items],
                    seed_u32=[it["seed"] for it in items],
                    color_index=[it["color"] for it in items],
                    flags=[it["flags"] for it in items],
                    labels=labels if has_labels else None,
                )
            )
        return batches


def _point_clear_of(
    x: float,
    z: float,
    *,
    avoid_points: list[tuple[float, float]],
    clear_m: float,
    water_poly: Polygon | None,
    water_buf: float = 1.0,
    building_tree: STRtree | None = None,
    building_polys: list[Polygon] | None = None,
) -> bool:
    for px, pz in avoid_points:
        if (px - x) ** 2 + (pz - z) ** 2 < clear_m * clear_m:
            return False
    pt = Point(x, z)
    if water_poly is not None:
        if water_poly.buffer(water_buf).contains(pt):
            return False
    if building_tree is not None and building_polys:
        idxs = building_tree.query(pt)
        for idx in idxs:
            try:
                if building_polys[int(idx)].contains(pt):
                    return False
            except Exception:
                continue
    return True


def _sample_offset_line(
    line: LineString,
    offset: float,
    spacing: float,
    start: float,
) -> list[tuple[Point2, Point2]]:
    """Sample (point, unit tangent) along a lateral offset of ``line``."""
    try:
        off_line = line.offset_curve(offset, quad_segs=3, join_style="round")
    except Exception:
        return []
    out: list[tuple[Point2, Point2]] = []
    total = off_line.length
    if total < spacing * 0.5:
        return out
    d = start % spacing if spacing > 0 else 0.0
    while d <= total:
        p = off_line.interpolate(d)
        eps = 0.75
        p0 = off_line.interpolate(max(0.0, d - eps))
        p1 = off_line.interpolate(min(total, d + eps))
        dx = p1.x - p0.x
        dy = p1.y - p0.y
        ln = math.hypot(dx, dy) or 1.0
        out.append(((float(p.x), float(p.y)), (dx / ln, dy / ln)))
        d += spacing
    return out


def build_props(
    roads: list[Any],
    intersections: list[Any],
    water: WaterBuildResult,
    buildings: list[Any],
    osm: Any,
    profile_doc: dict[str, Any],
    core_box: Polygon,
) -> tuple[list[PropBatchSOA], dict[str, Any]]:
    from .loader import profiles_by_id

    profiles = profiles_by_id(profile_doc)
    col = _BatchCollector()
    intersection_pts = [(it.position[0], it.position[1]) for it in intersections]
    water_poly = water.river_poly
    building_polys = [Polygon(b.footprint) for b in buildings]
    building_tree = STRtree(building_polys) if building_polys else None
    road_lines = [LineString(r.centerline) for r in roads]
    road_half = [corridor_half_width(str(r.profile_id), profiles) for r in roads]
    road_tree = STRtree(road_lines) if road_lines else None

    def inside_core(x: float, z: float, margin: float = 0.0) -> bool:
        return core_box.buffer(-margin).contains(Point(x, z))

    # ------------------------------------------------------------------ #
    # 1) 法桐 street trees on arterial & old-town commercial sidewalks
    # ------------------------------------------------------------------ #
    tree_count = 0
    for r in roads:
        pid = str(r.profile_id)
        if pid not in ("arterial_4lane", "old_town_commercial"):
            continue
        if r.profile_id == "arterial_4lane":
            offsets = [12.4, -12.4]
            seed_base = 11
        else:
            offsets = [6.8, -6.8]
            seed_base = 23
        line = LineString(r.centerline)
        for side_idx, off in enumerate(offsets):
            for k, (pt, tan) in enumerate(_sample_offset_line(line, off, TREE_SPACING_M, start=6.5 + side_idx * 3.2)):
                x, z = pt
                if not inside_core(x, z, 2.0):
                    continue
                if not _point_clear_of(
                    x, z,
                    avoid_points=intersection_pts,
                    clear_m=INTERSECTION_TREE_CLEAR_M,
                    water_poly=water_poly,
                    water_buf=1.5,
                    building_tree=building_tree,
                    building_polys=building_polys,
                ):
                    continue
                rng = HashRng(f"tree:{r.id}:{side_idx}:{k}")
                col.add(
                    PropType.STREET_TREE,
                    "platanus",
                    x=x,
                    y=0.15,
                    z=z,
                    rot=rng.uniform(0, math.tau),
                    scale=rng.uniform(0.86, 1.24),
                    seed=hash32(f"platanus:{r.id}:{side_idx}:{k}"),
                    color=rng.randint(0, 3),
                    flags=0,
                )
                tree_count += 1

    # ------------------------------------------------------------------ #
    # 2) 垂柳 willows along Xizhi River levee crests (14 m spacing)
    # ------------------------------------------------------------------ #
    willow_count = 0
    bank_lines: list[LineString] = []
    if water.railing_chains:
        bank_lines = [LineString(ch) for ch in water.railing_chains]
    elif water.river_centerline is not None:
        for sign in (1.0, -1.0):
            try:
                off = water.river_centerline.offset_curve(sign * 27.0, quad_segs=4, join_style="round")
                bank_lines.extend(iter_lines(off))
            except Exception:
                pass
    for bi, bl in enumerate(bank_lines):
        # Sample along the levee railing chain, then push each site 2.4 m behind
        # the railing on the landward side of the shoreline.
        chain_pts = _sample_offset_line(bl, 0.0, WILLOW_SPACING_M, start=7.0 + (bi % 3) * 2.0)
        for k, (pt, tan) in enumerate(chain_pts):
            x, z = pt
            if not inside_core(x, z, 2.0):
                continue
            if water_poly is not None:
                ptg = Point(x, z)
                if water_poly.distance(ptg) < 2.4:
                    from shapely.ops import nearest_points

                    _, edge = nearest_points(ptg, water_poly.exterior)
                    vx, vz = x - edge.x, z - edge.y
                    ln = math.hypot(vx, vz)
                    if ln < 1e-3:
                        vx, vz = x - water_poly.centroid.x, z - water_poly.centroid.y
                        ln = math.hypot(vx, vz) or 1.0
                    x = edge.x + vx / ln * 2.4
                    z = edge.y + vz / ln * 2.4
            if not _point_clear_of(
                x, z,
                avoid_points=intersection_pts,
                clear_m=10.0,
                water_poly=water_poly,
                water_buf=0.5,
                building_tree=building_tree,
                building_polys=building_polys,
            ):
                continue
            # Avoid street beds: skip if inside any road corridor.
            if road_tree is not None:
                ptg = Point(x, z)
                idxs = road_tree.query_nearest(ptg, max_distance=30.0)
                if idxs is not None and len(idxs) > 0:
                    try:
                        idx_list = [int(v) for v in idxs]
                    except TypeError:
                        idx_list = [int(idxs)]
                    if any(road_lines[j].distance(ptg) < road_half[j] + 0.5 for j in idx_list):
                        continue
            rng = HashRng(f"willow:{bi}:{k}")
            col.add(
                PropType.STREET_TREE,
                "willow",
                x=x,
                y=0.15,
                z=z,
                rot=rng.uniform(0, math.tau),
                scale=rng.uniform(0.9, 1.3),
                seed=hash32(f"willow:{bi}:{k}"),
                color=rng.randint(0, 3),
                flags=1,
            )
            willow_count += 1

    # ------------------------------------------------------------------ #
    # 3) Street lamps: arterial 28 m double-arm, others 32 m single-arm
    # ------------------------------------------------------------------ #
    lamp_count = 0
    for r in roads:
        pid = str(r.profile_id)
        line = LineString(r.centerline)
        if pid == "arterial_4lane":
            spacing = LAMP_ARTERIAL_SPACING_M
            for k, (pt, tan) in enumerate(_sample_offset_line(line, 0.0, spacing, start=5.0)):
                x, z = pt
                if not inside_core(x, z, 2.0):
                    continue
                if not _point_clear_of(
                    x, z,
                    avoid_points=intersection_pts,
                    clear_m=INTERSECTION_LAMP_CLEAR_M + 4.0,
                    water_poly=None,
                    building_tree=None,
                    building_polys=None,
                ):
                    continue
                elev = road_elevation_at(r, (x, z))
                rng = HashRng(f"lampA:{r.id}:{k}")
                col.add(
                    PropType.STREET_LAMP,
                    "double_arm",
                    x=x,
                    y=round(elev + 0.05, 2),
                    z=z,
                    rot=math.atan2(tan[0], tan[1]),
                    scale=rng.uniform(0.96, 1.05),
                    seed=hash32(f"lampA:{r.id}:{k}"),
                    color=0,
                    flags=2,
                )
                lamp_count += 1
        elif pid in ("old_town_commercial", "secondary_branch"):
            spacing = LAMP_SECONDARY_SPACING_M
            off_abs = float(r.width_m) / 2.0 + 0.9
            for side_idx, off in enumerate([off_abs, -off_abs]):
                for k, (pt, tan) in enumerate(_sample_offset_line(line, off, spacing, start=8.0 + side_idx * 4.0)):
                    x, z = pt
                    if not inside_core(x, z, 2.0):
                        continue
                    if not _point_clear_of(
                        x, z,
                        avoid_points=intersection_pts,
                        clear_m=INTERSECTION_LAMP_CLEAR_M,
                        water_poly=water_poly,
                        water_buf=1.0,
                        building_tree=building_tree,
                        building_polys=building_polys,
                    ):
                        continue
                    rng = HashRng(f"lampS:{r.id}:{side_idx}:{k}")
                    col.add(
                        PropType.STREET_LAMP,
                        "single_arm",
                        x=x,
                        y=0.15,
                        z=z,
                        rot=math.atan2(tan[0], tan[1]),
                        scale=rng.uniform(0.95, 1.08),
                        seed=hash32(f"lampS:{r.id}:{side_idx}:{k}"),
                        color=0,
                        flags=1 if side_idx == 0 else 3,
                    )
                    lamp_count += 1

    # ------------------------------------------------------------------ #
    # 4) Traffic signals & T-shaped road-name signs at signalized junctions
    # ------------------------------------------------------------------ #
    road_by_id = {r.id: r for r in roads}
    signal_count = 0
    sign_count = 0
    for it in intersections:
        if not it.has_signal:
            continue
        ix, iz = it.position
        rids = list(it.road_ids)
        names: list[str] = []
        for rid in rids:
            r = road_by_id.get(rid)
            if r and r.name and r.name not in names:
                names.append(r.name)
        # One cantilever signal head per arm.
        for ri, rid in enumerate(rids):
            r = road_by_id.get(rid)
            if r is None:
                continue
            line = LineString(r.centerline)
            pt = line.interpolate(line.project(Point(ix, iz)))
            eps = 4.0
            p0 = line.interpolate(max(0.0, line.project(Point(ix, iz)) - eps))
            p1 = line.interpolate(min(line.length, line.project(Point(ix, iz)) + eps))
            dx, dz = p1.x - p0.x, p1.y - p0.y
            ln = math.hypot(dx, dz) or 1.0
            dx, dz = dx / ln, dz / ln
            px, pz = -dz, dx
            half = float(r.width_m) / 2.0 + 1.4
            side = 1.0 if ri % 2 == 0 else -1.0
            sx = ix + px * half * side
            sz = iz + pz * half * side
            rng = HashRng(f"sig:{it.id}:{ri}")
            col.add(
                PropType.TRAFFIC_SIGNAL,
                "cantilever",
                x=sx,
                y=0.15,
                z=sz,
                rot=math.atan2(dx, dz),
                scale=1.0,
                seed=hash32(f"sig:{it.id}:{ri}"),
                color=ri % 3,
                flags=1 if side > 0 else 0,
            )
            signal_count += 1
        # T-shaped road name sign (carries real road names in labels).
        if names:
            primary_name = names[0]
            other_name = names[1] if len(names) > 1 else ""
            label = f"{primary_name} × {other_name}" if other_name else primary_name
            col.add(
                PropType.ROAD_SIGN,
                "t_sign",
                x=ix + 2.4,
                y=0.15,
                z=iz + 2.4,
                rot=0.0,
                scale=1.0,
                seed=hash32(f"sign:{it.id}:{label}"),
                color=0,
                flags=0,
                label=label,
            )
            sign_count += 1

    # ------------------------------------------------------------------ #
    # 5) Jing-style guardrails along arterial motor/bike separators
    # ------------------------------------------------------------------ #
    railing_count = 0
    for r in roads:
        if str(r.profile_id) != "arterial_4lane":
            continue
        line = LineString(r.centerline)
        sep_off = float(r.width_m) / 2.0 + 0.15
        for side_idx, off in enumerate([sep_off, -sep_off]):
            for k, (pt, tan) in enumerate(_sample_offset_line(line, off, GUARDRAIL_SPACING_M, start=1.0 + side_idx)):
                x, z = pt
                if not inside_core(x, z, 1.0):
                    continue
                if any((px - x) ** 2 + (pz - z) ** 2 < 13.0 * 13.0 for px, pz in intersection_pts):
                    continue
                elev = road_elevation_at(r, (x, z))
                col.add(
                    PropType.RAILING,
                    "jing_guardrail",
                    x=x,
                    y=round(elev + 0.02, 2),
                    z=z,
                    rot=math.atan2(tan[0], tan[1]),
                    scale=1.0,
                    seed=hash32(f"rail:{r.id}:{side_idx}:{k}"),
                    color=0,
                    flags=1 if side_idx == 0 else 0,
                )
                railing_count += 1

    # ------------------------------------------------------------------ #
    # 6) Parked ebikes & three-wheelers clustered in front of shopfronts
    # ------------------------------------------------------------------ #
    bike_count = 0
    kind_density = {
        ShopBusinessKind.CRAYFISH_RESTAURANT: (1, 4),
        ShopBusinessKind.YUTAI_RICE_SHOP: (0, 2),
        ShopBusinessKind.MUTTON_SOUP_SHOP: (1, 4),
        ShopBusinessKind.SUPERMARKET: (2, 6),
        ShopBusinessKind.PHARMACY: (0, 2),
        ShopBusinessKind.HARDWARE_STORE: (1, 3),
        ShopBusinessKind.BARBER_SHOP: (0, 2),
        ShopBusinessKind.EBIKE_DEALER: (3, 7),
        ShopBusinessKind.CONVENIENCE_STORE: (1, 3),
        ShopBusinessKind.RESTAURANT: (1, 4),
        ShopBusinessKind.CLOTHING_STORE: (0, 2),
        ShopBusinessKind.OTHER: (0, 1),
    }
    for b in buildings:
        if not b.shop_units:
            continue
        ring = b.footprint
        n = len(ring)
        # Map front edge index -> edge geometry / outward normal.
        edge_cache: dict[int, tuple[Point2, Point2, Point2, float]] = {}
        for fe in b.street_front_edges:
            ei = fe.edge_index
            if ei >= n:
                continue
            a = ring[ei]
            c = ring[(ei + 1) % n]
            ex, ey = c[0] - a[0], c[1] - a[1]
            elen = math.hypot(ex, ey) or 1.0
            nx, ny = ey / elen, -ex / elen
            edge_cache[ei] = (a, c, (nx, ny), elen)
        for su in b.shop_units:
            if su.front_edge_index not in edge_cache:
                continue
            a, c, (nx, ny), elen = edge_cache[su.front_edge_index]
            # Find the front edge record for setback.
            setback = 3.0
            for fe in b.street_front_edges:
                if fe.edge_index == su.front_edge_index:
                    setback = float(fe.setback_m)
                    break
            dx = (c[0] - a[0]) / elen
            dz = (c[1] - a[1]) / elen
            lo, hi = kind_density.get(su.business_kind, (0, 2))
            rng = HashRng(su.sign_seed_u32 ^ 0x5F3759DF)
            count = rng.randint(lo, hi)
            if count <= 0:
                continue
            # Unit centre along the front edge (approximate from edge start).
            base_along = su.unit_index * su.width_m + su.width_m * 0.5
            # unit_index is global per building; compute offset within this edge from
            # the sum of preceding units on the same edge.
            edge_start_along = 0.0
            for other in b.shop_units:
                if other.front_edge_index == su.front_edge_index and other.unit_index < su.unit_index:
                    edge_start_along += other.width_m
            along = edge_start_along + su.width_m * 0.5
            along = max(0.6, min(elen - 0.6, along))
            cx = a[0] + dx * along + nx * min(2.4, max(1.1, setback - 0.7))
            cz = a[1] + dz * along + ny * min(2.4, max(1.1, setback - 0.7))
            for k in range(count):
                jitter_along = rng.uniform(-max(0.4, su.width_m * 0.35), max(0.4, su.width_m * 0.35))
                jitter_out = rng.uniform(-0.35, 0.55)
                bx = cx + dx * jitter_along + nx * jitter_out
                bz = cz + dz * jitter_along + ny * jitter_out
                if not inside_core(bx, bz, 1.0):
                    continue
                if water_poly is not None and water_poly.buffer(0.5).contains(Point(bx, bz)):
                    continue
                is_sanjiao = rng.random() < 0.26
                col.add(
                    PropType.PARKED_BIKE,
                    "sanjiao" if is_sanjiao else "ebike",
                    x=bx,
                    y=0.15,
                    z=bz,
                    rot=math.atan2(dx, dz) + rng.uniform(-0.45, 0.45),
                    scale=rng.uniform(0.92, 1.08),
                    seed=hash32(f"bike:{b.fid}:{su.unit_index}:{k}"),
                    color=rng.randint(0, 4),
                    flags=1 if is_sanjiao else 0,
                )
                bike_count += 1

    # ------------------------------------------------------------------ #
    # 7) Deduplicated OSM bus stops
    # ------------------------------------------------------------------ #
    bus_raw: list[dict[str, Any]] = []
    for nid, tags in osm.node_tags.items():
        if nid not in osm.nodes_local:
            continue
        if not (tags.get("highway") == "bus_stop" or tags.get("public_transport") in ("platform", "bus_stop")):
            continue
        x, z = osm.nodes_local[nid]
        if not core_box.contains(Point(x, z)):
            continue
        name = tags.get("name") or "公交站"
        bus_raw.append({"name": str(name), "pos": (x, z)})
    bus_raw.sort(key=lambda b: (b["name"], b["pos"][0], b["pos"][1]))
    clusters: list[dict[str, Any]] = []
    for b in bus_raw:
        found = False
        for c in clusters:
            if c["name"] == b["name"]:
                d = math.hypot(c["pos"][0] - b["pos"][0], c["pos"][1] - b["pos"][1])
                if d < 45.0:
                    c["pts"].append(b["pos"])
                    c["pos"] = (
                        sum(p[0] for p in c["pts"]) / len(c["pts"]),
                        sum(p[1] for p in c["pts"]) / len(c["pts"]),
                    )
                    found = True
                    break
        if not found:
            clusters.append({"name": b["name"], "pos": b["pos"], "pts": [b["pos"]]})
    bus_count = 0
    # Deduplicate opposite-direction platforms globally by stop name, keeping
    # the platform nearest to the city origin.
    clusters.sort(key=lambda c: (c["pos"][0] ** 2 + c["pos"][1] ** 2, c["name"]))
    seen_bus_names: set[str] = set()
    unique_clusters: list[dict[str, Any]] = []
    for c in clusters:
        if c["name"] in seen_bus_names:
            continue
        seen_bus_names.add(c["name"])
        unique_clusters.append(c)
    for i, c in enumerate(unique_clusters):
        x, z = c["pos"]
        # Orient towards nearest road.
        rot = 0.0
        if road_tree is not None:
            idxs = road_tree.query_nearest(Point(x, z), max_distance=40.0)
            if idxs is not None and len(idxs) > 0:
                try:
                    j = int(idxs[0])
                except TypeError:
                    j = int(idxs)
                ln = road_lines[j]
                p = ln.interpolate(ln.project(Point(x, z)))
                rot = math.atan2(p.x - x, p.y - z)
        col.add(
            PropType.BUS_STOP,
            "shelter",
            x=x,
            y=0.15,
            z=z,
            rot=rot,
            scale=1.0,
            seed=hash32(f"bus:{c['name']}:{i}"),
            color=i % 3,
            flags=1,
            label=c["name"],
        )
        bus_count += 1

    batches = col.build()
    stats = {
        "batch_count": len(batches),
        "street_tree_platanus": tree_count,
        "street_tree_willow": willow_count,
        "street_lamp": lamp_count,
        "traffic_signal": signal_count,
        "road_sign": sign_count,
        "railing": railing_count,
        "parked_bike": bike_count,
        "bus_stop": bus_count,
        "total_instances": tree_count + willow_count + lamp_count + signal_count + sign_count + railing_count + bike_count + bus_count,
    }
    return batches, stats
