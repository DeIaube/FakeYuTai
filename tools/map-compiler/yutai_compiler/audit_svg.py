"""Compiled-city 2D vector audit map (dist/audit-compiled-2d.svg)."""

from __future__ import annotations

import html
import math
from typing import Any

import networkx as nx
from shapely.geometry import LineString, Polygon

from .common import project_point
from .loader import OsmData
from .schema import BuildingArchetype, LandUse

ROAD_COLORS = {
    "arterial_4lane": "#4f565f",
    "old_town_commercial": "#a35d35",
    "secondary_branch": "#7e858d",
    "riverside_trail_alley": "#6f9c6a",
    "custom": "#888888",
}

BLOCK_COLORS = {
    "residential": "#e9e3d5",
    "commercial": "#f2d8c4",
    "mixed": "#eee4cf",
    "industrial": "#d8dfdc",
    "public": "#e5daeb",
    "education": "#dce6d8",
    "medical": "#f0d6d8",
    "park": "#d3e6c4",
    "plaza": "#f4e7c8",
    "water": "#b9d8e4",
    "agricultural": "#e2e8c9",
    "other": "#e6e2d8",
}

ARCHETYPE_COLORS = {
    "street_shophouse": "#d98c55",
    "highrise_residential": "#6f93bd",
    "civic_compound": "#a486bd",
    "old_town_house": "#b8a78c",
    "riverside_pavilion": "#7fae74",
    "industrial_warehouse": "#6fa394",
    "commercial_mall": "#d4a23f",
    "generic": "#9a9a9a",
}


def trace_slice_route(osm: OsmData, region: dict[str, Any]) -> tuple[list[tuple[float, float]], list[str]]:
    corridor = region["slice_corridor"]
    waypoints = corridor.get("waypoints", [])
    wp_local = [project_point(float(w["lon"]), float(w["lat"])) for w in waypoints]
    wp_ids = [str(w["id"]) for w in waypoints]

    graph = nx.Graph()
    for way in osm.ways:
        tags = way.tags
        if "highway" not in tags:
            continue
        if tags.get("highway") in ("proposed", "construction", "raceway", "bus_guideway", "platform", "steps"):
            continue
        nids = [n for n in way.nodes if n in osm.nodes_local]
        for a, b in zip(nids, nids[1:]):
            if a == b:
                continue
            pa, pb = osm.nodes_local[a], osm.nodes_local[b]
            w = math.hypot(pa[0] - pb[0], pa[1] - pb[1])
            if graph.has_edge(a, b):
                if w < graph[a][b]["weight"]:
                    graph[a][b]["weight"] = w
            else:
                graph.add_edge(a, b, weight=w)
    if graph.number_of_nodes() == 0:
        return wp_local, wp_ids
    graph_nodes = list(graph.nodes)
    snapped: list[int] = []
    for x, z in wp_local:
        best = min(graph_nodes, key=lambda nid: (osm.nodes_local[nid][0] - x) ** 2 + (osm.nodes_local[nid][1] - z) ** 2)
        snapped.append(best)
    pts: list[tuple[float, float]] = []
    try:
        route: list[int] = []
        for i in range(len(snapped) - 1):
            path = nx.shortest_path(graph, snapped[i], snapped[i + 1], weight="weight")
            if i > 0:
                path = path[1:]
            route.extend(path)
        pts = [osm.nodes_local[n] for n in route]
    except Exception:
        pts = list(wp_local)
    # Prepend / append exact waypoints for clean endpoints.
    pts = [wp_local[0]] + pts + [wp_local[-1]]
    return pts, wp_ids


def _fmt(v: float) -> str:
    return f"{v:.1f}"


def render_audit_svg(
    collections: Any,
    cells: list[Any],
    grid: Any,
    route_pts: list[tuple[float, float]],
    *,
    stats: dict[str, Any] | None = None,
) -> str:
    region_ctx_core = None
    from .loader import region_context

    ctx = region_context()
    cminx, cminz, cmaxx, cmaxz = ctx["core_local"]
    cw = cmaxx - cminx
    ch = cmaxz - cminz

    W, H = 1820, 1640
    map_x, map_y, map_w, map_h = 36, 96, 1430, 1480
    scale = min(map_w / cw, map_h / ch)
    ox = map_x + (map_w - cw * scale) / 2.0 - cminx * scale
    oy = map_y + (map_h - ch * scale) / 2.0 - cminz * scale

    def P(x: float, z: float) -> tuple[float, float]:
        return (ox + x * scale, oy + z * scale)

    def Pth(pts: Any, close: bool = False, nd: int = 1) -> str:
        parts = []
        for i, pt in enumerate(pts):
            sx, sy = P(float(pt[0]), float(pt[1]))
            parts.append(f"{'M' if i == 0 else 'L'}{sx:.{nd}f},{sy:.{nd}f}")
        if close:
            parts.append("Z")
        return "".join(parts)

    def esc(s: Any) -> str:
        return html.escape(str(s))

    lines: list[str] = []
    lines.append(
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" '
        f'font-family="PingFang SC, Noto Sans CJK SC, Microsoft YaHei, sans-serif">'
    )
    lines.append("<defs>")
    lines.append('<pattern id="hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">'
                 '<line x1="0" y1="0" x2="0" y2="8" stroke="#c0392b" stroke-width="1.2" opacity="0.5"/></pattern>')
    lines.append("</defs>")
    lines.append(f'<rect x="0" y="0" width="{W}" height="{H}" fill="#fbfaf7"/>')
    # Map background / core frame
    x0, y0 = P(cminx, cminz)
    x1, y1 = P(cmaxx, cmaxz)
    lines.append(
        f'<rect x="{x0:.1f}" y="{y0:.1f}" width="{x1 - x0:.1f}" height="{y1 - y0:.1f}" fill="#f3f0e8" stroke="#3d3d3d" stroke-width="2"/>'
    )
    lines.append(f'<clipPath id="coreClip"><rect x="{x0:.1f}" y="{y0:.1f}" width="{x1 - x0:.1f}" height="{y1 - y0:.1f}"/></clipPath>')
    lines.append('<g clip-path="url(#coreClip)">')

    # ---- Blocks ----
    lines.append('<g id="blocks">')
    for b in collections.blocks:
        fill = BLOCK_COLORS.get(str(b.land_use), "#e6e2d8")
        d = Pth(b.polygon, close=True)
        for h in b.holes:
            d += " " + Pth(h, close=True)
        lines.append(f'<path d="{d}" fill="{fill}" fill-rule="evenodd" opacity="0.85"/>')
    lines.append("</g>")

    # ---- Water ----
    lines.append('<g id="water">')
    for w in collections.water:
        if w.polygon:
            d = Pth(w.polygon, close=True)
            for h in w.holes:
                d += " " + Pth(h, close=True)
            lines.append(
                f'<path d="{d}" fill="#8fc0d4" fill-rule="evenodd" stroke="#4d84a0" stroke-width="1.4"/>'
            )
            if w.railing_chains:
                for ch in w.railing_chains:
                    lines.append(
                        f'<path d="{Pth(ch)}" fill="none" stroke="#2f617a" stroke-width="1.6" stroke-dasharray="5 3"/>'
                    )
        elif w.centerline:
            lines.append(
                f'<path d="{Pth(w.centerline)}" fill="none" stroke="#6ba6c0" stroke-width="{max(2.0, (w.width_m or 8) * scale):.1f}" opacity="0.8"/>'
            )
    lines.append("</g>")

    # ---- Road corridors (sidewalk + bike + carriageway) ----
    lines.append('<g id="road-corridors">')
    from .loader import load_street_profiles, profiles_by_id

    profiles = profiles_by_id(load_street_profiles())
    for r in collections.roads:
        prof = profiles.get(str(r.profile_id), {})
        total_w = float(prof.get("total_width_m", 10.0) or 10.0)
        px_w = max(1.5, total_w * scale)
        lines.append(
            f'<path d="{Pth(r.centerline)}" fill="none" stroke="#dbd6ca" stroke-width="{px_w:.1f}" '
            f'stroke-linecap="round" stroke-linejoin="round"/>'
        )
    lines.append("</g>")
    lines.append('<g id="roads">')
    for r in collections.roads:
        col = ROAD_COLORS.get(str(r.profile_id), "#888888")
        cw_px = max(1.2, float(r.width_m) * scale)
        dash = ' stroke-dasharray="5 4"' if r.tunnel else ""
        lines.append(
            f'<path d="{Pth(r.centerline)}" fill="none" stroke="{col}" stroke-width="{cw_px:.1f}" '
            f'stroke-linecap="round" stroke-linejoin="round"{dash}/>'
        )
        if r.profile_id in ("arterial_4lane", "old_town_commercial"):
            line_px = max(0.6, 0.35 * scale)
            lines.append(
                f'<path d="{Pth(r.centerline)}" fill="none" stroke="#f4e9b8" stroke-width="{line_px:.1f}" '
                f'stroke-dasharray="10 7" opacity="0.85"/>'
            )
    lines.append("</g>")

    # ---- Intersections ----
    lines.append('<g id="intersections">')
    for it in collections.intersections:
        if it.polygon:
            lines.append(
                f'<path d="{Pth(it.polygon, close=True)}" fill="#666d76" stroke="#33373d" stroke-width="1"/>'
            )
        sx, sy = P(*it.position)
        if it.has_signal:
            lines.append(f'<circle cx="{sx:.1f}" cy="{sy:.1f}" r="3.2" fill="#e03131" stroke="#ffffff" stroke-width="0.8"/>')
    lines.append("</g>")

    # ---- Compound walls ----
    lines.append('<g id="walls">')
    for b in collections.blocks:
        if not b.wall_chains:
            continue
        for ch in b.wall_chains:
            lines.append(
                f'<path d="{Pth(ch)}" fill="none" stroke="#6b5a45" stroke-width="2.0" stroke-linecap="round"/>'
            )
    lines.append("</g>")

    # ---- Buildings (regularised footprints, sampled roof colour) ----
    lines.append('<g id="buildings">')
    for b in collections.buildings:
        stroke = ARCHETYPE_COLORS.get(str(b.archetype), "#8a8a8a")
        fill = b.roof_color or "#c9c3b6"
        if b.landmark_override_id:
            extra = ' stroke-dasharray="4 2"'
        else:
            extra = ""
        d = Pth(b.footprint, close=True)
        for h in b.holes:
            d += " " + Pth(h, close=True)
        lines.append(
            f'<path d="{d}" fill="{fill}" fill-rule="evenodd" stroke="{stroke}" stroke-width="1.1" '
            f'opacity="0.93"{extra}/>'
        )
    lines.append("</g>")

    # ---- Landmark carve zones ----
    lines.append('<g id="landmarks">')
    for lm in collections.landmarks:
        lx, ly = P(*lm.position)
        r_px = (lm.carve_radius_m or 30.0) * scale
        lines.append(
            f'<circle cx="{lx:.1f}" cy="{ly:.1f}" r="{r_px:.1f}" fill="url(#hatch)" stroke="#c0392b" '
            f'stroke-width="2" stroke-dasharray="7 4"/>'
        )
        if lm.footprint:
            lines.append(
                f'<path d="{Pth(lm.footprint, close=True)}" fill="none" stroke="#c0392b" stroke-width="1.0" opacity="0.7"/>'
            )
        lines.append(
            f'<text x="{lx:.1f}" y="{ly - r_px - 6:.1f}" font-size="14" font-weight="700" fill="#a12a1f" '
            f'text-anchor="middle" paint-order="stroke" stroke="#ffffff" stroke-width="3">{esc(lm.name)}</text>'
        )
    lines.append("</g>")

    # ---- 1.14 km slice route ----
    if route_pts:
        lines.append('<g id="slice-route">')
        lines.append(
            f'<path d="{Pth(route_pts)}" fill="none" stroke="#ffffff" stroke-width="7" stroke-linecap="round" opacity="0.9"/>'
        )
        lines.append(
            f'<path d="{Pth(route_pts)}" fill="none" stroke="#e03131" stroke-width="3.6" stroke-linecap="round" '
            f'stroke-dasharray="12 5"/>'
        )
        wp_a, wp_b = route_pts[0], route_pts[-1]
        for wx, wz in (wp_a, wp_b):
            sx, sy = P(wx, wz)
            lines.append(f'<circle cx="{sx:.1f}" cy="{sy:.1f}" r="6" fill="#e03131" stroke="#ffffff" stroke-width="2"/>')
        lines.append("</g>")

    # ---- Road name labels ----
    lines.append('<g id="labels">')
    import math as _math

    for r in collections.roads:
        if not r.name or r.profile_id not in ("arterial_4lane", "old_town_commercial"):
            continue
        if len(r.centerline) < 2:
            continue
        line = LineString(r.centerline)
        mid = line.interpolate(0.5, normalized=True)
        eps = 8.0
        p0 = line.interpolate(max(0.0, line.length * 0.5 - eps))
        p1 = line.interpolate(min(line.length, line.length * 0.5 + eps))
        ang = _math.degrees(_math.atan2(p1.y - p0.y, p1.x - p0.x))
        fx, fy = P(mid.x, mid.y)
        lines.append(
            f'<text x="{fx:.1f}" y="{fy:.1f}" font-size="13" font-weight="600" fill="#2b3036" text-anchor="middle" '
            f'transform="rotate({ang:.1f} {fx:.1f} {fy:.1f})" paint-order="stroke" stroke="#fbfaf7" stroke-width="4">{esc(r.name)}</text>'
        )
    # River label
    water_main = next((w for w in collections.water if w.name == "西支河" and w.polygon), None)
    if water_main is not None:
        poly = Polygon(water_main.polygon)
        rp = poly.representative_point()
        sx, sy = P(rp.x, rp.y)
        lines.append(
            f'<text x="{sx:.1f}" y="{sy:.1f}" font-size="22" font-weight="800" fill="#235a75" text-anchor="middle" '
            f'letter-spacing="8" paint-order="stroke" stroke="#d9eef7" stroke-width="4" transform="rotate(58 {sx:.1f} {sy:.1f})">西支河</text>'
        )
    lines.append("</g>")
    lines.append("</g>")  # end clip

    # ---- Right panel: title, legend, stats ----
    panel_x = map_x + map_w + 24
    lines.append(f'<g id="panel">')
    lines.append(f'<text x="{panel_x}" y="46" font-size="20" font-weight="800" fill="#1d2227">鱼台县城 · 编译后 2D 矢量核验图</text>')
    lines.append(f'<text x="{panel_x}" y="70" font-size="11.5" fill="#555b63">City IR v1 离线编译产物 · 本地米坐标</text>')
    lines.append(f'<text x="{panel_x}" y="86" font-size="11.5" fill="#555b63">+X=东 / +Z=南，原点孝贤广场中心</text>')
    legend_y = 108

    def legend_row(label: str, kind: str, color: str, y: int) -> None:
        if kind == "line":
            lines.append(f'<line x1="{panel_x}" y1="{y}" x2="{panel_x + 30}" y2="{y}" stroke="{color}" stroke-width="5" stroke-linecap="round"/>')
        elif kind == "dash":
            lines.append(f'<line x1="{panel_x}" y1="{y}" x2="{panel_x + 30}" y2="{y}" stroke="{color}" stroke-width="3" stroke-dasharray="6 3"/>')
        else:
            lines.append(f'<rect x="{panel_x}" y="{y - 8}" width="30" height="16" fill="{color}" stroke="#555" stroke-width="0.6"/>')
        lines.append(f'<text x="{panel_x + 40}" y="{y + 4}" font-size="13" fill="#2b3036">{esc(label)}</text>')

    lines.append(f'<text x="{panel_x}" y="{legend_y}" font-size="16" font-weight="700" fill="#1d2227">道路断面</text>')
    legend_y += 22
    for pid, label in (
        ("arterial_4lane", "主干道 arterial_4lane (36m)"),
        ("old_town_commercial", "老城商业街 old_town_commercial (22m)"),
        ("secondary_branch", "次干道/支路 secondary_branch (15m)"),
        ("riverside_trail_alley", "滨河步道/小巷 riverside (5m)"),
    ):
        legend_row(label, "line", ROAD_COLORS[pid], legend_y)
        legend_y += 22
    legend_y += 8
    lines.append(f'<text x="{panel_x}" y="{legend_y}" font-size="16" font-weight="700" fill="#1d2227">建筑原型</text>')
    legend_y += 22
    for arch, label in (
        ("street_shophouse", "临街底商板楼 street_shophouse"),
        ("highrise_residential", "高层住宅 highrise_residential"),
        ("civic_compound", "公建大院 civic_compound"),
        ("old_town_house", "老城民居 old_town_house"),
        ("commercial_mall", "大型商业 commercial_mall"),
        ("industrial_warehouse", "厂房/蓝彩钢棚 industrial_warehouse"),
        ("riverside_pavilion", "滨河亭廊 riverside_pavilion"),
    ):
        legend_row(label, "fill", ARCHETYPE_COLORS[arch], legend_y)
        legend_y += 22
    legend_y += 8
    lines.append(f'<text x="{panel_x}" y="{legend_y}" font-size="16" font-weight="700" fill="#1d2227">水系 / 围墙 / 地标 / 切片</text>')
    legend_y += 24
    legend_row("西支河水面 + 驳岸护栏", "fill", "#8fc0d4", legend_y)
    legend_y += 24
    legend_row("小区/大院围墙（含大门开口）", "line", "#6b5a45", legend_y)
    legend_y += 24
    legend_row("5 大地标净空 carve_zone", "dash", "#c0392b", legend_y)
    legend_y += 24
    legend_row("1.14 km 切片走廊（孝贤广场→人民商场）", "dash", "#e03131", legend_y)
    legend_y += 24
    legend_row("信号灯路口", "fill", "#e03131", legend_y)
    legend_y += 34

    # Stats block
    st = stats or {}
    lines.append(f'<text x="{panel_x}" y="{legend_y}" font-size="16" font-weight="700" fill="#1d2227">编译统计</text>')
    legend_y += 22
    stat_rows = [
        ("道路", st.get("roads")),
        ("路口（信号灯）", f"{st.get('intersections')}（{st.get('signalized')}）"),
        ("水面", st.get("water")),
        ("街坊地块", st.get("blocks")),
        ("建筑（核心框内）", st.get("buildings")),
        ("地标", st.get("landmarks")),
        ("道具批次 / 实例", f"{st.get('prop_batches')} / {st.get('prop_instances')}"),
        ("底商店铺开间", st.get("shop_units")),
        ("压路建筑", st.get("buildings_overlap_road", 0)),
        ("落水建筑", st.get("buildings_in_water", 0)),
    ]
    for k, v in stat_rows:
        lines.append(f'<text x="{panel_x}" y="{legend_y}" font-size="13" fill="#4a5058">{esc(k)}</text>')
        lines.append(f'<text x="{panel_x + 280}" y="{legend_y}" font-size="13" font-weight="600" fill="#1d2227" text-anchor="end">{esc(v)}</text>')
        legend_y += 21
    lines.append("</g>")

    # Scale bar (bottom-left inside map)
    bar_m = 500.0
    bar_px = bar_m * scale
    bx, by = map_x + 20, map_y + map_h - 18
    lines.append(f'<g id="scalebar">')
    lines.append(f'<rect x="{bx - 10}" y="{by - 26}" width="{bar_px + 110:.1f}" height="40" fill="#fbfaf7" opacity="0.88" rx="4"/>')
    lines.append(f'<line x1="{bx}" y1="{by}" x2="{bx + bar_px:.1f}" y2="{by}" stroke="#1d2227" stroke-width="3"/>')
    lines.append(f'<line x1="{bx}" y1="{by - 6}" x2="{bx}" y2="{by + 6}" stroke="#1d2227" stroke-width="2"/>')
    lines.append(f'<line x1="{bx + bar_px:.1f}" y1="{by - 6}" x2="{bx + bar_px:.1f}" y2="{by + 6}" stroke="#1d2227" stroke-width="2"/>')
    lines.append(f'<text x="{bx + bar_px / 2:.1f}" y="{by - 8}" font-size="12" fill="#1d2227" text-anchor="middle">500 m</text>')
    lines.append("</g>")
    lines.append("</svg>")
    return "\n".join(lines)
