#!/usr/bin/env python3
"""Compile the Yutai county-town core into the City IR v1 data package.

Usage:
    .venv/bin/python tools/map-compiler/scripts/compile_city.py

Outputs:
    public/data/yutai-ir.json.gz      gzip-compressed City IR v1 bundle
    public/data/yutai-horizon.json    horizon-ring Overture silhouettes
    public/data/compile-report.json   compile statistics + topology checks
    dist/audit-compiled-2d.svg        compiled 2D vector audit map
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import unary_union
from shapely.prepared import prep
from shapely.strtree import STRtree

SCRIPT_DIR = Path(__file__).resolve().parent
COMPILER_ROOT = SCRIPT_DIR.parent
REPO_ROOT = SCRIPT_DIR.parents[2]
if str(COMPILER_ROOT) not in sys.path:
    sys.path.insert(0, str(COMPILER_ROOT))

from yutai_compiler.audit_svg import render_audit_svg, trace_slice_route  # noqa: E402
from yutai_compiler.blocks import build_blocks, road_corridor_union  # noqa: E402
from yutai_compiler.buildings import build_buildings  # noqa: E402
from yutai_compiler.common import clamp_num  # noqa: E402
from yutai_compiler.landmarks import build_landmarks  # noqa: E402
from yutai_compiler.loader import (  # noqa: E402
    DIST_DIR,
    PUBLIC_DATA_DIR,
    load_landmark_specs,
    load_osm,
    load_overture,
    load_sign_corpus,
    load_street_profiles,
    profiles_by_id,
    region_context,
)
from yutai_compiler.overrides import IRCollections, apply_overrides  # noqa: E402
from yutai_compiler.packer import (  # noqa: E402
    assemble_bundle,
    assign_ownership,
    build_grid,
    build_horizon_payload,
    split_and_pack_props,
    write_ir_gz,
)
from yutai_compiler.props_gen import build_props  # noqa: E402
from yutai_compiler.roads import (  # noqa: E402
    apply_bridge_elevations,
    attach_intersections_to_roads,
    build_intersections,
    build_roads,
    corridor_half_width,
    road_elevation_at,
)
from yutai_compiler.schema import CityIRBundle  # noqa: E402
from yutai_compiler.waters import build_water  # noqa: E402


class StageClock:
    def __init__(self) -> None:
        self.t0 = time.perf_counter()
        self.last = self.t0
        self.stages: dict[str, float] = {}

    def mark(self, name: str) -> float:
        now = time.perf_counter()
        dt = now - self.last
        self.stages[name] = round(dt, 3)
        self.last = now
        return dt

    def total(self) -> float:
        return time.perf_counter() - self.t0


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _assign_block_members(
    blocks: list[Any],
    buildings: list[Any],
    landmarks: list[Any],
) -> list[Any]:
    if not blocks:
        return blocks
    block_polys = [Polygon(b.polygon) for b in blocks]
    block_preps = [(b, prep(p), Polygon(b.polygon)) for b, p in zip(blocks, block_polys)]
    tree = STRtree(block_polys)
    b_sets: dict[str, set[str]] = {b.id: set() for b in blocks}
    lm_sets: dict[str, set[str]] = {b.id: set() for b in blocks}
    for bld in buildings:
        pt = Point(bld.centroid[0], bld.centroid[1])
        hits = tree.query(pt)
        for idx in hits:
            if block_preps[int(idx)][1].contains(pt):
                b_sets[blocks[int(idx)].id].add(bld.fid)
                break
    for lm in landmarks:
        pt = Point(lm.position[0], lm.position[1])
        hits = tree.query(pt)
        for idx in hits:
            if block_preps[int(idx)][1].contains(pt):
                lm_sets[blocks[int(idx)].id].add(lm.id)
                break
    out = []
    for b in blocks:
        out.append(
            b.model_copy(
                update={
                    "building_ids": sorted(b_sets.get(b.id, set())),
                    "landmark_ids": sorted(lm_sets.get(b.id, set())),
                }
            )
        )
    return out


def _connectivity_report(roads: list[Any]) -> dict[str, Any]:
    import networkx as nx

    g = nx.Graph()
    for r in roads:
        g.add_node(r.id, length=float(r.length_m))
    for i in range(len(roads)):
        ri = roads[i]
        li = LineString(ri.centerline)
        for j in range(i + 1, len(roads)):
            rj = roads[j]
            if not li.intersects(LineString(rj.centerline).buffer(1.5)):
                continue
            # quick bbox reject via distance
            if li.distance(LineString(rj.centerline)) <= 1.5:
                g.add_edge(ri.id, rj.id)
    comps = sorted(nx.connected_components(g), key=lambda c: -sum(float(g.nodes[n]["length"]) for n in c))
    total_len = sum(float(r.length_m) for r in roads) or 1.0
    lengths = [sum(float(g.nodes[n]["length"]) for n in c) for c in comps]
    largest = lengths[0] if lengths else 0.0
    isolated = sum(1 for c in comps if len(c) == 1 and sum(float(g.nodes[n]["length"]) for n in c) < 60.0)
    # Degree histogram from intersection records
    deg_hist: dict[str, int] = {}
    for it in roads:
        pass
    return {
        "road_count": len(roads),
        "connected_components": len(comps),
        "largest_component_share_pct": round(100.0 * largest / total_len, 2),
        "largest_component_length_m": round(largest, 1),
        "total_length_m": round(total_len, 1),
        "single_road_short_components": isolated,
        "component_sizes": [len(c) for c in comps[:12]],
    }


def _geometry_checks(
    bundle: CityIRBundle,
    profiles: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    roads = bundle.roads
    buildings = bundle.buildings
    water_records = bundle.water
    # Road corridor (total width incl. sidewalks, no extra setback) union.
    corridor_polys = []
    for r in roads:
        half = corridor_half_width(str(r.profile_id), profiles)
        corridor_polys.append(LineString(r.centerline).buffer(half, cap_style=2, join_style=2, quad_segs=2))
    corridor_union = unary_union(corridor_polys) if corridor_polys else None

    water_polys = []
    for w in water_records:
        if w.polygon:
            water_polys.append(Polygon(w.polygon))
    water_union = unary_union(water_polys) if water_polys else None
    water_buf = water_union.buffer(0.5) if water_union is not None else None

    road_overlaps: list[dict[str, Any]] = []
    water_overlaps: list[dict[str, Any]] = []
    too_small = 0
    for b in buildings:
        poly = Polygon(b.footprint)
        if b.area_m2 < 18.0:
            too_small += 1
        if corridor_union is not None and not corridor_union.is_empty:
            try:
                if corridor_union.intersects(poly):
                    area = corridor_union.intersection(poly).area
                    if area > 0.5:
                        road_overlaps.append({"fid": b.fid, "overlap_m2": round(area, 2)})
            except Exception:
                pass
        if water_buf is not None and not water_buf.is_empty:
            try:
                if water_buf.intersects(poly):
                    area = water_buf.intersection(poly).area
                    if area > 0.5:
                        water_overlaps.append({"fid": b.fid, "overlap_m2": round(area, 2)})
            except Exception:
                pass

    # Polygon validity across all polygon-bearing features.
    invalid: dict[str, list[str]] = {"buildings": [], "blocks": [], "water": [], "intersections": [], "landmarks": []}
    for b in buildings:
        if not Polygon(b.footprint).is_valid:
            invalid["buildings"].append(b.fid)
    for bl in bundle.blocks:
        if not Polygon(bl.polygon).is_valid:
            invalid["blocks"].append(bl.id)
    for w in water_records:
        if w.polygon and not Polygon(w.polygon).is_valid:
            invalid["water"].append(w.id)
    for it in bundle.intersections:
        if it.polygon and not Polygon(it.polygon).is_valid:
            invalid["intersections"].append(it.id)
    for lm in bundle.landmarks:
        if lm.footprint and not Polygon(lm.footprint).is_valid:
            invalid["landmarks"].append(lm.id)
    invalid_total = sum(len(v) for v in invalid.values())

    # Block ground coverage: core box minus (road corridors ∪ water ∪ blocks).
    uncovered_m2 = 0.0
    try:
        ctx = region_context()
        core_box = box(*ctx["core_local"])
        w_polys = [Polygon(w.polygon) for w in water_records if w.polygon]
        w_union = unary_union(w_polys) if w_polys else None
        b_union = unary_union([Polygon(bl.polygon) for bl in bundle.blocks]) if bundle.blocks else None
        cover_parts = [g for g in (corridor_union, w_union, b_union) if g is not None and not g.is_empty]
        covered = unary_union(cover_parts) if cover_parts else None
        if covered is not None:
            uncovered_m2 = float(core_box.difference(covered).area)
    except Exception:
        uncovered_m2 = -1.0

    # Water railing / bridge stats.
    xizhi = next((w for w in water_records if w.name == "西支河" and w.polygon), None)
    return {
        "buildings_overlap_road_corridor": len(road_overlaps),
        "buildings_overlap_road_samples": road_overlaps[:10],
        "buildings_in_water": len(water_overlaps),
        "buildings_in_water_samples": water_overlaps[:10],
        "buildings_below_min_area_18m2": too_small,
        "invalid_polygon_count": invalid_total,
        "invalid_polygon_features": {k: v[:10] for k, v in invalid.items() if v},
        "uncovered_core_area_m2": round(uncovered_m2, 2),
        "xizhi_bridge_road_ids": xizhi.bridge_road_ids if xizhi else [],
        "xizhi_railing_chain_count": len(xizhi.railing_chains) if xizhi and xizhi.railing_chains else 0,
        "building_footprint_ccw_bad": sum(
            1
            for b in buildings
            if _signed_area(b.footprint) <= 0.0
        ),
    }


def _signed_area(ring: Any) -> float:
    s = 0.0
    n = len(ring)
    for i in range(n):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return 0.5 * s


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compile Yutai City IR v1 bundle")
    parser.add_argument("--no-svg", action="store_true", help="skip dist/audit-compiled-2d.svg generation")
    args = parser.parse_args(argv)

    clock = StageClock()
    ctx = region_context()
    region = ctx["region"]
    core_box = box(*ctx["core_local"])
    horizon_box = box(*ctx["horizon_local"])
    profiles_doc = load_street_profiles()
    profiles = profiles_by_id(profiles_doc)
    sign_corpus = load_sign_corpus()
    landmark_specs = load_landmark_specs()

    print("[1/10] loading raw snapshots (OSM + Overture)...")
    osm = load_osm()
    overture = load_overture()
    clock.mark("load")

    print("[2/10] cleaning roads, merging dual carriageways & bridges...")
    roads, road_meta = build_roads(osm, profiles_doc, core_box)
    clock.mark("roads")

    print("[3/10] building Xizhi River water channel, ponds & embankment railings...")
    water = build_water(overture, osm, core_box, roads, profiles_doc)
    clock.mark("water")

    print("[4/10] building PSLG intersections & rounded junction envelopes...")
    intersections, int_meta = build_intersections(roads, osm, core_box, profiles_doc)
    roads = attach_intersections_to_roads(roads, intersections)
    clock.mark("intersections")

    print("[5/10] computing raised-cosine bridge elevation profiles...")
    roads, bridge_reports = apply_bridge_elevations(roads, intersections, water.river_poly, profiles_doc)
    # Recompute bridge_road_ids after final geometry / resampling.
    road_map = {r.id: r for r in roads}
    if water.river_poly is not None:
        final_bridge_ids = []
        for r in roads:
            line = LineString(r.centerline)
            try:
                ilen = sum(s.length for s in _iter_lines_local(line.intersection(water.river_poly)))
            except Exception:
                ilen = 0.0
            if ilen > 1.0:
                final_bridge_ids.append(r.id)
        water.bridge_road_ids = sorted(final_bridge_ids)
        if water.records:
            for i, w in enumerate(water.records):
                if w.name == "西支河" and w.polygon:
                    water.records[i] = w.model_copy(update={"bridge_road_ids": sorted(final_bridge_ids)})
                    break
    # Junction deck elevations from road profiles.
    updated_ints = []
    for it in intersections:
        elev = 0.0
        for rid in it.road_ids:
            r = road_map.get(rid)
            if r is None:
                continue
            line = LineString(r.centerline)
            if line.distance(Point(it.position[0], it.position[1])) < 10.0:
                elev = max(elev, road_elevation_at(r, it.position))
        updated_ints.append(it.model_copy(update={"elevation_m": round(elev, 2)}))
    intersections = updated_ints
    clock.mark("bridge_elevation")

    print("[6/10] partitioning blocks, AOI land-use & compound walls...")
    blocks, aois, block_stats = build_blocks(osm, core_box, roads, water, profiles_doc)
    clock.mark("blocks")

    print("[7/10] reshaping buildings, roof sampling, archetypes & shopfronts...")
    buildings, building_stats = build_buildings(overture, osm, core_box, roads, water, profiles_doc, sign_corpus)
    clock.mark("buildings")

    print("[8/10] generating landmarks, props & applying overrides...")
    landmarks, carve_radii = build_landmarks(landmark_specs, roads, core_box)
    props_global, prop_stats = build_props(roads, intersections, water, buildings, osm, profiles_doc, core_box)
    blocks = _assign_block_members(blocks, buildings, landmarks)
    collections = IRCollections(
        roads=roads,
        intersections=intersections,
        water=water.records,
        blocks=blocks,
        buildings=buildings,
        landmarks=landmarks,
        prop_batches=props_global,
    )
    applied_overrides = apply_overrides(collections)
    clock.mark("props_overrides")

    print("[9/10] grid ownership, quantization & IR bundle assembly...")
    grid, cells = build_grid(core_box, horizon_box)
    prop_batches, _, _ = split_and_pack_props(collections.prop_batches, grid)
    collections.prop_batches = prop_batches
    collections, cells = assign_ownership(collections, grid)
    notes = [
        f"origin=孝贤广场中心; core_local x[{ctx['core_local'][0]:.1f},{ctx['core_local'][2]:.1f}] z[{ctx['core_local'][1]:.1f},{ctx['core_local'][3]:.1f}]",
        "bridge_deck_peak_m=1.50; raised-cosine approaches; max grade <= 5%",
        "buildings hard-clipped by road corridor+0.6m and water+2.5m; fragments <18m2 dropped",
        "shopfront units target module 3.8m (3.6-4.2m); real OSM POIs snapped to nearest bay",
        "5 custom landmarks carve procedural buildings via landmark_override_id",
    ]
    payload, bundle = assemble_bundle(collections, grid, cells, notes=notes)
    clock.mark("pack")

    print("[10/10] writing artifacts & running topology checks...")
    PUBLIC_DATA_DIR.mkdir(parents=True, exist_ok=True)
    DIST_DIR.mkdir(parents=True, exist_ok=True)

    ir_path = PUBLIC_DATA_DIR / "yutai-ir.json.gz"
    ir_bytes = write_ir_gz(payload, ir_path)
    # Verify gzip roundtrip + strict Pydantic validation.
    with gzip.open(ir_path, "rb") as fh:
        rt = json.loads(fh.read().decode("utf-8"))
    roundtrip_ok = rt.get("header", {}).get("stats", {}).get("buildings") == len(bundle.buildings)
    CityIRBundle.model_validate(rt)

    horizon_payload = build_horizon_payload(overture, core_box)
    horizon_path = PUBLIC_DATA_DIR / "yutai-horizon.json"
    horizon_path.write_text(json.dumps(horizon_payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    checks = _geometry_checks(bundle, profiles)
    connectivity = _connectivity_report(list(bundle.roads))
    deg_hist: dict[str, int] = {}
    for it in bundle.intersections:
        deg_hist[str(it.degree)] = deg_hist.get(str(it.degree), 0) + 1
    connectivity["intersection_degree_histogram"] = dict(sorted(deg_hist.items(), key=lambda kv: int(kv[0])))
    connectivity["signalized_intersections"] = sum(1 for it in bundle.intersections if it.has_signal)
    connectivity["bridge_roads"] = [r.id for r in bundle.roads if r.bridge]
    connectivity["elevated_road_count"] = sum(
        1 for r in bundle.roads if r.centerline_y and max(r.centerline_y) > 0.1
    )

    checks["pydantic_validation"] = "passed"
    checks["ir_gz_roundtrip"] = "passed" if roundtrip_ok else "failed"

    # ---- audit SVG ----
    svg_path = DIST_DIR / "audit-compiled-2d.svg"
    svg_bytes = 0
    if not args.no_svg:
        route_pts, wp_ids = trace_slice_route(osm, region)
        svg_stats = {
            "roads": len(bundle.roads),
            "intersections": len(bundle.intersections),
            "signalized": connectivity["signalized_intersections"],
            "water": len(bundle.water),
            "blocks": len(bundle.blocks),
            "buildings": len(bundle.buildings),
            "landmarks": len(bundle.landmarks),
            "prop_batches": len(bundle.prop_batches),
            "prop_instances": sum(b.count for b in bundle.prop_batches),
            "shop_units": sum(len(b.shop_units) for b in bundle.buildings),
            "buildings_overlap_road": checks["buildings_overlap_road_corridor"],
            "buildings_in_water": checks["buildings_in_water"],
        }
        svg = render_audit_svg(collections, cells, grid, route_pts, stats=svg_stats)
        svg_path.write_text(svg, encoding="utf-8")
        svg_bytes = svg_path.stat().st_size

    total_s = clock.total()
    ok = (
        checks["buildings_overlap_road_corridor"] == 0
        and checks["buildings_in_water"] == 0
        and checks["buildings_below_min_area_18m2"] == 0
        and checks["invalid_polygon_count"] == 0
        and checks["building_footprint_ccw_bad"] == 0
        and roundtrip_ok
    )
    report = {
        "schema": "yutai-compile-report-v1",
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "ok": bool(ok),
        "timing_s": {"total": round(total_s, 2), "stages": clock.stages},
        "outputs": {
            "ir_gz": {
                "path": str(ir_path.relative_to(REPO_ROOT)),
                "bytes": ir_bytes,
                "sha256": _sha256_file(ir_path),
            },
            "horizon_json": {
                "path": str(horizon_path.relative_to(REPO_ROOT)),
                "bytes": horizon_path.stat().st_size,
                "buildings": horizon_payload["count"],
            },
            "audit_svg": {
                "path": str(svg_path.relative_to(REPO_ROOT)),
                "bytes": svg_bytes,
            },
        },
        "counts": {
            "grid_cells": len(bundle.grid_cells),
            "core_grid_cells": sum(1 for c in bundle.grid_cells if c.is_core),
            "roads": len(bundle.roads),
            "road_profiles": _profile_hist(bundle.roads),
            "intersections": len(bundle.intersections),
            "water": len(bundle.water),
            "blocks": len(bundle.blocks),
            "buildings": len(bundle.buildings),
            "landmarks": len(bundle.landmarks),
            "prop_batches": len(bundle.prop_batches),
            "prop_instances": sum(b.count for b in bundle.prop_batches),
            "total_building_area_m2": round(sum(b.area_m2 for b in bundle.buildings), 1),
            "shop_units": sum(len(b.shop_units) for b in bundle.buildings),
            "horizon_buildings": horizon_payload["count"],
        },
        "geometry_checks": checks,
        "connectivity": connectivity,
        "bridge_reports": bridge_reports,
        "water_meta": water.meta,
        "block_stats": block_stats,
        "building_stats": {k: v for k, v in building_stats.items()},
        "prop_stats": prop_stats,
        "overrides_applied": applied_overrides,
        "landmark_carve_radii": carve_radii,
        "road_meta": {
            "total_corridor_area_m2": round(
                sum(
                    LineString(r.centerline).buffer(
                        corridor_half_width(str(r.profile_id), profiles), cap_style=2, join_style=2
                    ).area
                    for r in bundle.roads
                ),
                1,
            )
        },
    }
    report_path = PUBLIC_DATA_DIR / "compile-report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    print("\n================= COMPILE SUMMARY =================")
    print(f"total time        : {total_s:.2f} s")
    print("stage timings     : " + ", ".join(f"{k}={v:.2f}s" for k, v in clock.stages.items()))
    print(f"ir_gz             : {ir_bytes / 1024:.1f} KiB ({ir_path})")
    print(f"horizon_json      : {horizon_path.stat().st_size / 1024:.1f} KiB ({horizon_payload['count']} buildings)")
    print(f"audit_svg         : {svg_bytes / 1024:.1f} KiB")
    print(f"roads             : {len(bundle.roads)}  {_profile_hist(bundle.roads)}")
    print(f"intersections     : {len(bundle.intersections)}  signalized={connectivity['signalized_intersections']}")
    print(f"water             : {len(bundle.water)} (railing chains={checks['xizhi_railing_chain_count']})")
    print(f"blocks            : {len(bundle.blocks)}  walls={block_stats['wall_chain_count']}")
    print(f"buildings         : {len(bundle.buildings)}  area={sum(b.area_m2 for b in bundle.buildings):.0f} m2")
    print(f"  archetypes      : {building_stats['archetype_histogram']}")
    print(f"  floors (top)    : {dict(list(building_stats['floors_histogram'].items())[:12])}")
    print(f"  landmark carve  : {building_stats['landmark_override_count']} -> {building_stats['landmark_override_histogram']}")
    print(f"  shop units      : {sum(len(b.shop_units) for b in bundle.buildings)}  front edges={building_stats['street_front_edge_count']}  POI snapped={building_stats['poi_snapped_count']}")
    print(f"props             : {len(bundle.prop_batches)} batches, {sum(b.count for b in bundle.prop_batches)} instances")
    print(f"  {prop_stats}")
    print(f"landmarks         : {len(bundle.landmarks)}")
    print(f"topology checks   : overlap_road={checks['buildings_overlap_road_corridor']} in_water={checks['buildings_in_water']} tiny<18={checks['buildings_below_min_area_18m2']} invalid_poly={checks['invalid_polygon_count']} ccw_bad={checks['building_footprint_ccw_bad']} uncovered={checks['uncovered_core_area_m2']}m2")
    print(f"connectivity      : components={connectivity['connected_components']} largest={connectivity['largest_component_share_pct']}%  degree_hist={connectivity['intersection_degree_histogram']}")
    if bridge_reports:
        print("bridge ramps:")
        for br in bridge_reports:
            print(
                f"  {br['road_id']} {br.get('name') or ''}: peak={br['peak_m']}m span={br['deck_span_m']}m "
                f"ramps={br['ramp_left_m']}/{br['ramp_right_m']}m max_grade={br['max_slope_pct']}% bridge_flag={br['bridge_flag']}"
            )
    print(f"OK={ok}  report={report_path}")
    return 0 if ok else 2


def _iter_lines_local(geom: Any):
    from yutai_compiler.common import iter_lines

    return iter_lines(geom)


def _profile_hist(roads: list[Any]) -> dict[str, int]:
    hist: dict[str, int] = {}
    for r in roads:
        k = str(r.profile_id)
        hist[k] = hist.get(k, 0) + 1
    return dict(sorted(hist.items()))


if __name__ == "__main__":
    raise SystemExit(main())
