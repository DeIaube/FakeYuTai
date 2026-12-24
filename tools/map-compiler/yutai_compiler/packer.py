"""Grid indexing, feature ownership, quantization, bundle assembly & serialisation."""

from __future__ import annotations

import gzip
import json
import math
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from shapely.geometry import LineString, Point, Polygon, box
from shapely.strtree import STRtree

from .common import hash64_hex, quantize_obj
from .loader import region_context
from .overrides import IRCollections
from .schema import (
    BBoxLocal,
    BBoxWGS84,
    CityIRBundle,
    CityIRHeader,
    CityIRStats,
    ElevationLevels,
    GridCellIndex,
    GridSpec,
    OriginWGS84,
    ProjectionInfo,
    PropBatchSOA,
)

GRID_STEP_M = 250


@dataclass
class GridIndex:
    origin_x: float
    origin_z: float
    step: int
    cols: int
    rows: int
    max_x: float
    max_z: float

    def cell_id(self, col: int, row: int) -> str:
        return f"gc_c{col:02d}_r{row:02d}"

    def cell_bounds(self, col: int, row: int) -> tuple[float, float, float, float]:
        x0 = self.origin_x + col * self.step
        z0 = self.origin_z + row * self.step
        return (x0, z0, x0 + self.step, z0 + self.step)

    def point_cell(self, x: float, z: float) -> tuple[int, int]:
        col = int(math.floor((x - self.origin_x) / self.step))
        row = int(math.floor((z - self.origin_z) / self.step))
        col = max(0, min(self.cols - 1, col))
        row = max(0, min(self.rows - 1, row))
        return (col, row)

    def bbox_cells(self, min_x: float, min_z: float, max_x: float, max_z: float) -> list[tuple[int, int]]:
        c0 = max(0, int(math.floor((min_x - self.origin_x) / self.step)))
        c1 = min(self.cols - 1, int(math.floor((max_x - self.origin_x) / self.step)))
        r0 = max(0, int(math.floor((min_z - self.origin_z) / self.step)))
        r1 = min(self.rows - 1, int(math.floor((max_z - self.origin_z) / self.step)))
        out: list[tuple[int, int]] = []
        for c in range(c0, c1 + 1):
            for r in range(r0, r1 + 1):
                out.append((c, r))
        return out

    def geom_cells(self, geom: Any) -> list[tuple[int, int]]:
        minx, minz, maxx, maxz = geom.bounds
        cells: list[tuple[int, int]] = []
        for c, r in self.bbox_cells(minx, minz, maxx, maxz):
            x0, z0, x1, z1 = self.cell_bounds(c, r)
            if geom.intersects(box(x0, z0, x1, z1)):
                cells.append((c, r))
        if not cells:
            cells = [self.point_cell(geom.centroid.x, geom.centroid.y)]
        return cells


def build_grid(core_box: Polygon, horizon_box: Polygon) -> tuple[GridIndex, list[GridCellIndex]]:
    ctx = region_context()
    hminx, hminz, hmaxx, hmaxz = ctx["horizon_local"]
    cminx, cminz, cmaxx, cmaxz = ctx["core_local"]
    step = GRID_STEP_M
    cols = max(1, int(math.ceil((hmaxx - hminx) / step)))
    rows = max(1, int(math.ceil((hmaxz - hminz) / step)))
    grid = GridIndex(origin_x=hminx, origin_z=hminz, step=step, cols=cols, rows=rows, max_x=hminx + cols * step, max_z=hminz + rows * step)
    core_geom = box(cminx, cminz, cmaxx, cmaxz)
    cells: list[GridCellIndex] = []
    for col in range(cols):
        for row in range(rows):
            x0, z0, x1, z1 = grid.cell_bounds(col, row)
            cbox = box(x0, z0, x1, z1)
            neighbors: list[str] = []
            for dc in (-1, 0, 1):
                for dr in (-1, 0, 1):
                    if dc == 0 and dr == 0:
                        continue
                    nc, nr = col + dc, row + dr
                    if 0 <= nc < cols and 0 <= nr < rows:
                        neighbors.append(grid.cell_id(nc, nr))
            neighbors.sort()
            cells.append(
                GridCellIndex(
                    cell_id=grid.cell_id(col, row),
                    col=col,
                    row=row,
                    bounds_local=BBoxLocal(min_x=x0, min_z=z0, max_x=x1, max_z=z1),
                    center_local=(x0 + step / 2.0, z0 + step / 2.0),
                    is_core=bool(cbox.intersects(core_geom)),
                    render_owner_ids=[],
                    collision_overlap_ids=[],
                    neighbor_cell_ids=neighbors,
                )
            )
    return grid, cells


def _slice_batch(batch: PropBatchSOA, indices: list[int], batch_id: str, cell_id: str) -> PropBatchSOA:
    labels = None
    if batch.labels is not None:
        labels = [batch.labels[i] for i in indices]
    return PropBatchSOA(
        batch_id=batch_id,
        prop_type=batch.prop_type,
        archetype=batch.archetype,
        owner_cell_id=cell_id,
        cell_ids=[cell_id],
        count=len(indices),
        px=[batch.px[i] for i in indices],
        py=[batch.py[i] for i in indices],
        pz=[batch.pz[i] for i in indices],
        rot_y_rad=[batch.rot_y_rad[i] for i in indices],
        scale=[batch.scale[i] for i in indices],
        seed_u32=[batch.seed_u32[i] for i in indices],
        color_index=[batch.color_index[i] for i in indices],
        flags=[batch.flags[i] for i in indices],
        labels=labels,
    )


def split_and_pack_props(
    batches: list[PropBatchSOA],
    grid: GridIndex,
) -> tuple[list[PropBatchSOA], dict[str, list[str]], dict[str, list[str]]]:
    """Split global prop batches per 250 m cell and assign ownership."""
    out: list[PropBatchSOA] = []
    render_map: dict[str, list[str]] = {}
    collide_map: dict[str, list[str]] = {}
    for batch in batches:
        by_cell: dict[tuple[int, int], list[int]] = {}
        for i in range(batch.count):
            cell = grid.point_cell(batch.px[i], batch.pz[i])
            by_cell.setdefault(cell, []).append(i)
        for (col, row), idxs in sorted(by_cell.items()):
            if not idxs:
                continue
            cid = grid.cell_id(col, row)
            b = _slice_batch(batch, idxs, f"{batch.batch_id}_{cid}", cid)
            out.append(b)
            render_map.setdefault(cid, []).append(b.batch_id)
            collide_map.setdefault(cid, []).append(b.batch_id)
    out.sort(key=lambda b: (b.owner_cell_id, str(b.prop_type), b.archetype, b.batch_id))
    return out, render_map, collide_map


def assign_ownership(
    collections: IRCollections,
    grid: GridIndex,
) -> tuple[IRCollections, list[GridCellIndex]]:
    """Assign owner_cell_id / cell_ids to every feature and fill grid cell id lists."""
    ctx = region_context()
    core_box = box(*ctx["core_local"])
    horizon_box = box(*ctx["horizon_local"])
    _, cells = build_grid(core_box, horizon_box)
    cell_by_id = {c.cell_id: c for c in cells}
    render_map: dict[str, list[str]] = {}
    collide_map: dict[str, list[str]] = {}

    def register(fid: str, owner_xy: tuple[float, float], geom: Any, owner_cell_override: str | None = None) -> tuple[str, list[str]]:
        owner_cid = owner_cell_override or grid.cell_id(*grid.point_cell(owner_xy[0], owner_xy[1]))
        if geom is None:
            geom = Point(owner_xy)
        ccells = [grid.cell_id(c, r) for c, r in grid.geom_cells(geom)]
        if owner_cid not in ccells:
            ccells.append(owner_cid)
        if owner_cid not in render_map.setdefault(owner_cid, []):
            render_map[owner_cid].append(fid)
        for cid in ccells:
            collide_map.setdefault(cid, []).append(fid)
        return owner_cid, sorted(set(ccells))

    # Roads
    new_roads = []
    for r in collections.roads:
        line = LineString(r.centerline)
        mid = line.interpolate(0.5, normalized=True)
        owner_xy = (float(mid.x), float(mid.y))
        oc, cc = register(r.id, owner_xy, line)
        new_roads.append(r.model_copy(update={"owner_cell_id": oc, "cell_ids": cc}))
    collections.roads = new_roads

    # Intersections
    new_ints = []
    for it in collections.intersections:
        geom = Polygon(it.polygon) if it.polygon else Point(it.position)
        oc, cc = register(it.id, it.position, geom)
        new_ints.append(it.model_copy(update={"owner_cell_id": oc, "cell_ids": cc}))
    collections.intersections = new_ints

    # Water
    new_water = []
    for w in collections.water:
        if w.polygon:
            poly = Polygon(w.polygon)
            rp = poly.representative_point()
            oc, cc = register(w.id, (float(rp.x), float(rp.y)), poly)
        elif w.centerline:
            line = LineString(w.centerline)
            mid = line.interpolate(0.5, normalized=True)
            oc, cc = register(w.id, (float(mid.x), float(mid.y)), line)
        else:
            oc, cc = register(w.id, (0.0, 0.0), Point(0, 0))
        new_water.append(w.model_copy(update={"owner_cell_id": oc, "cell_ids": cc}))
    collections.water = new_water

    # Blocks
    new_blocks = []
    for b in collections.blocks:
        poly = Polygon(b.polygon)
        rp = poly.representative_point()
        oc, cc = register(b.id, (float(rp.x), float(rp.y)), poly)
        new_blocks.append(b.model_copy(update={"owner_cell_id": oc, "cell_ids": cc}))
    collections.blocks = new_blocks

    # Buildings
    new_buildings = []
    for b in collections.buildings:
        poly = Polygon(b.footprint)
        oc, cc = register(b.fid, b.centroid, poly)
        new_buildings.append(b.model_copy(update={"owner_cell_id": oc, "cell_ids": cc}))
    collections.buildings = new_buildings

    # Landmarks
    new_landmarks = []
    for lm in collections.landmarks:
        geom = Polygon(lm.footprint) if lm.footprint else Point(lm.position)
        oc, cc = register(lm.id, lm.position, geom)
        new_landmarks.append(lm.model_copy(update={"owner_cell_id": oc, "cell_ids": cc}))
    collections.landmarks = new_landmarks

    # Props already split per cell by split_and_pack_props; register them.
    for b in collections.prop_batches:
        cid = b.owner_cell_id
        if not cid:
            xs = b.px or [0.0]
            zs = b.pz or [0.0]
            cid = grid.cell_id(*grid.point_cell(sum(xs) / len(xs), sum(zs) / len(zs)))
            b = b.model_copy(update={"owner_cell_id": cid, "cell_ids": [cid]})
        render_map.setdefault(cid, []).append(b.batch_id)
        collide_map.setdefault(cid, []).append(b.batch_id)

    # Fill cell index lists deterministically.
    for c in cells:
        ro = sorted(set(render_map.get(c.cell_id, [])))
        co = sorted(set(collide_map.get(c.cell_id, [])))
        c.render_owner_ids = ro
        c.collision_overlap_ids = co
    return collections, cells


def _sanitize_payload_geometry(payload: dict[str, Any]) -> None:
    """Repair any self-intersecting ring introduced by 0.01 m quantisation."""
    from shapely.geometry import Polygon as SPolygon

    from .common import clean_polygon, ring_ccw, ring_cw

    def repair(entry: dict[str, Any], ring_key: str, holes_key: str | None, *, recalc_area: bool = False) -> None:
        ring = entry.get(ring_key)
        if not ring or len(ring) < 3:
            return
        holes = entry.get(holes_key) or [] if holes_key else []
        try:
            poly = SPolygon(ring, holes)
        except Exception:
            return
        if poly.is_valid:
            return
        fixed = clean_polygon(poly)
        if fixed is None:
            return
        entry[ring_key] = [[round(float(p[0]), 2), round(float(p[1]), 2)] for p in ring_ccw(list(fixed.exterior.coords)[:-1])]
        if holes_key is not None:
            hs = [[[round(float(p[0]), 2), round(float(p[1]), 2)] for p in ring_cw(list(h.coords)[:-1])] for h in fixed.interiors]
            if hs:
                entry[holes_key] = hs
            else:
                entry.pop(holes_key, None)
        if "centroid" in entry:
            entry["centroid"] = [round(float(fixed.centroid.x), 2), round(float(fixed.centroid.y), 2)]
        if recalc_area:
            entry["area_m2"] = round(float(fixed.area), 2)

    for b in payload.get("buildings", []):
        repair(b, "footprint", "holes", recalc_area=True)
    for bl in payload.get("blocks", []):
        repair(bl, "polygon", "holes", recalc_area=True)
    for w in payload.get("water", []):
        if w.get("polygon"):
            repair(w, "polygon", "holes")
    for it in payload.get("intersections", []):
        if it.get("polygon"):
            repair(it, "polygon", None)
    for lm in payload.get("landmarks", []):
        if lm.get("footprint"):
            repair(lm, "footprint", None)


def assemble_bundle(
    collections: IRCollections,
    grid: GridIndex,
    cells: list[GridCellIndex],
    *,
    notes: list[str] | None = None,
) -> tuple[dict[str, Any], CityIRBundle]:
    ctx = region_context()
    region = ctx["region"]
    core_bbox = ctx["core_bbox_wgs84"]
    horizon_bbox = ctx["horizon_bbox_wgs84"]
    cminx, cminz, cmaxx, cmaxz = ctx["core_local"]
    hminx, hminz, hmaxx, hmaxz = ctx["horizon_local"]

    all_models = (
        list(collections.roads)
        + list(collections.intersections)
        + list(collections.water)
        + list(collections.blocks)
        + list(collections.buildings)
        + list(collections.landmarks)
        + list(collections.prop_batches)
    )
    grid_spec = GridSpec(
        step_m=grid.step,
        anchor="horizon_min_corner",
        cols=grid.cols,
        rows=grid.rows,
        origin_local=(grid.origin_x, grid.max_z),  # south-west grid corner (x east, z south)
        bounds_local=BBoxLocal(
            min_x=grid.origin_x,
            min_z=grid.origin_z,
            max_x=grid.max_x,
            max_z=grid.max_z,
        ),
    )
    stats = CityIRStats(
        grid_cells=len(cells),
        roads=len(collections.roads),
        intersections=len(collections.intersections),
        water=len(collections.water),
        blocks=len(collections.blocks),
        buildings=len(collections.buildings),
        landmarks=len(collections.landmarks),
        prop_batches=len(collections.prop_batches),
        total_building_area_m2=round(sum(b.area_m2 for b in collections.buildings), 2),
    )
    generated_at = datetime.now().astimezone().isoformat(timespec="seconds")
    header = CityIRHeader(
        ir_id="yutai-cityir-v1",
        city="鱼台县",
        generated_at=generated_at,
        generator="yutai-map-compiler/0.2.0",
        origin_wgs84=OriginWGS84(
            lon=float(region["origin_wgs84"]["lon"]),
            lat=float(region["origin_wgs84"]["lat"]),
            alt=float(region["origin_wgs84"].get("alt", 0.0)),
        ),
        projection=ProjectionInfo(
            lon_0=float(region["origin_wgs84"]["lon"]),
            lat_0=float(region["origin_wgs84"]["lat"]),
        ),
        core_bbox_wgs84=BBoxWGS84(min_lon=core_bbox[0], min_lat=core_bbox[1], max_lon=core_bbox[2], max_lat=core_bbox[3]),
        horizon_bbox_wgs84=BBoxWGS84(
            min_lon=horizon_bbox[0], min_lat=horizon_bbox[1], max_lon=horizon_bbox[2], max_lat=horizon_bbox[3]
        ),
        core_bounds_local=BBoxLocal(min_x=cminx, min_z=cminz, max_x=cmaxx, max_z=cmaxz),
        horizon_bounds_local=BBoxLocal(min_x=hminx, min_z=hminz, max_x=hmaxx, max_z=hmaxz),
        grid=grid_spec,
        elevation_levels=ElevationLevels(
            ground_m=0.0,
            curb_m=0.15,
            water_surface_m=-1.8,
            riverbed_m=-3.2,
        ),
        slice_corridor_id=str(region["slice_corridor"]["id"]),
        stats=stats,
        source_manifest="data/raw/manifest.json",
        content_checksum_xxh64=None,
        notes=notes or [],
    )

    # Dump all models to JSON-ready dicts with None fields stripped for compactness.
    def dump_list(items: list[Any]) -> list[dict[str, Any]]:
        return [it.model_dump(mode="json", exclude_none=True) for it in items]

    payload_models: dict[str, Any] = {
        "header": header.model_dump(mode="json", exclude_none=True),
        "grid_cells": [c.model_dump(mode="json", exclude_none=True) for c in cells],
        "roads": dump_list(collections.roads),
        "intersections": dump_list(collections.intersections),
        "water": dump_list(collections.water),
        "blocks": dump_list(collections.blocks),
        "buildings": dump_list(collections.buildings),
        "landmarks": dump_list(collections.landmarks),
        "prop_batches": dump_list(collections.prop_batches),
    }
    # Expand block polygons by 6 cm before quantisation so rounding never opens
    # sliver gaps between ground blocks and road corridors ("无缝铺底").
    for bl in payload_models["blocks"]:
        try:
            poly = Polygon(bl["polygon"], bl.get("holes") or [])
            if poly.is_valid and not poly.is_empty:
                exp = poly.buffer(0.15, join_style=2, quad_segs=1)
                if exp.geom_type == "Polygon" and not exp.is_empty:
                    from .common import ring_ccw as _ccw, ring_cw as _cw

                    bl["polygon"] = [[float(p[0]), float(p[1])] for p in _ccw(list(exp.exterior.coords)[:-1])]
                    hs = [[[float(p[0]), float(p[1])] for p in _cw(list(h.coords)[:-1])] for h in exp.interiors]
                    if hs:
                        bl["holes"] = hs
                    else:
                        bl.pop("holes", None)
        except Exception:
            continue

    # Quantise coordinates to 0.01 m.
    payload = quantize_obj(payload_models, 2)
    _sanitize_payload_geometry(payload)
    # Compute deterministic checksum of canonical payload (without checksum field).
    canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    checksum = hash64_hex(canonical)
    payload["header"]["content_checksum_xxh64"] = checksum

    bundle = CityIRBundle.model_validate(payload)
    return payload, bundle


def write_ir_gz(payload: dict[str, Any], path) -> int:
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as fh:
        with gzip.GzipFile(fileobj=fh, mode="wb", compresslevel=9, mtime=0) as gz:
            gz.write(raw)
    return path.stat().st_size


def build_horizon_payload(overture: Any, core_box: Polygon, *, generated_at: str | None = None) -> dict[str, Any]:
    """Simplified Overture footprints outside the core box (for horizonRing silhouettes)."""
    ctx = region_context()
    cminx, cminz, cmaxx, cmaxz = ctx["core_local"]
    hminx, hminz, hmaxx, hmaxz = ctx["horizon_local"]
    core_local_box = box(cminx, cminz, cmaxx, cmaxz)
    footprints: list[dict[str, Any]] = []
    for b in overture.buildings:
        poly = b.local_poly
        if poly.intersects(core_local_box):
            continue
        cx, cz = poly.centroid.x, poly.centroid.y
        if not (hminx <= cx <= hmaxx and hminz <= cz <= hmaxz):
            continue
        try:
            simple = poly.simplify(1.1, preserve_topology=True)
            if simple.is_empty or simple.geom_type != "Polygon":
                simple = poly
            ring = list(simple.exterior.coords)[:-1]
            if len(ring) > 16:
                step = len(ring) / 16.0
                ring = [ring[int(i * step)] for i in range(16)]
            pts = [[round(float(c[0]), 1), round(float(c[1]), 1)] for c in ring]
            if len(pts) < 3:
                continue
        except Exception:
            continue
        if b.height is not None and b.height > 0:
            h = float(b.height)
        elif b.num_floors is not None and b.num_floors > 0:
            h = float(b.num_floors) * 3.0
        else:
            area = poly.area
            if area >= 420:
                h = 13.5
            elif area >= 220:
                h = 10.5
            elif area >= 100:
                h = 8.0
            else:
                h = 5.0
        footprints.append({"id": f"ov_{b.id[:10]}", "footprint": pts, "height": round(h, 1)})
    footprints.sort(key=lambda f: (f["footprint"][0][1], f["footprint"][0][0], f["id"]))
    return {
        "schema": "yutai-horizon-v1",
        "generated_at": generated_at or datetime.now().astimezone().isoformat(timespec="seconds"),
        "count": len(footprints),
        "core_bounds_local": {"min_x": round(cminx, 2), "min_z": round(cminz, 2), "max_x": round(cmaxx, 2), "max_z": round(cmaxz, 2)},
        "horizon_bounds_local": {"min_x": round(hminx, 2), "min_z": round(hminz, 2), "max_x": round(hmaxx, 2), "max_z": round(hmaxz, 2)},
        "note": "Footprints are local planar [x_east, z_south] metres; pass `footprints` to buildHorizonSilhouettes().",
        "footprints": footprints,
    }
