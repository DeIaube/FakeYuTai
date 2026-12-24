"""Landmark anchor records from ``data/reference/landmark_specs.json``."""

from __future__ import annotations

import math
from typing import Any

from shapely.geometry import LineString, Point, Polygon

from .common import project_point, ring_ccw
from .schema import LandmarkCategory, LandmarkRecord, Wgs84Point

CARVE_RADIUS_BY_CATEGORY = {
    "civic_square": 42.0,
    "bridge": 20.0,
    "government": 34.0,
    "cultural_center": 34.0,
    "commercial": 44.0,
    "park": 32.0,
    "school": 30.0,
    "hospital": 30.0,
    "transport": 28.0,
    "other": 24.0,
}

CATEGORY_VALUES = {c.value for c in LandmarkCategory}


def build_landmarks(
    specs: dict[str, Any],
    roads: list[Any],
    core_box: Polygon,
) -> tuple[list[LandmarkRecord], dict[str, float]]:
    records: list[LandmarkRecord] = []
    carve_radii: dict[str, float] = {}
    for idx, lm in enumerate(specs.get("landmarks", [])):
        anchor = lm["anchor_wgs84"]
        lon = float(anchor["lon"])
        lat = float(anchor["lat"])
        x, z = project_point(lon, lat)
        cat = str(lm.get("category") or "other")
        if cat not in CATEGORY_VALUES:
            cat = "other"
        radius = CARVE_RADIUS_BY_CATEGORY.get(cat, 28.0)
        carve_radii[str(lm["id"])] = radius

        height = float(lm.get("suggested_height_m", 0.0) or 0.0)
        if height <= 0:
            height = 1.5 if cat == "bridge" else 8.0

        yaw = 0.0
        if cat == "bridge":
            # Align the bridge model with the crossing road tangent.
            best_d = 60.0
            for r in roads:
                line = LineString(r.centerline)
                pt = Point(x, z)
                d = line.distance(pt)
                if d < best_d:
                    best_d = d
                    proj = line.project(pt)
                    eps = 6.0
                    p0 = line.interpolate(max(0.0, proj - eps))
                    p1 = line.interpolate(min(line.length, proj + eps))
                    dx, dz = p1.x - p0.x, p1.y - p0.y
                    yaw = math.atan2(dx, dz)
        # Reserve footprint: regular 12-gon around the anchor.
        n = 12
        fp = [
            (x + math.cos(i / n * math.tau) * radius * 0.72, z + math.sin(i / n * math.tau) * radius * 0.72)
            for i in range(n)
        ]
        footprint = ring_ccw(fp)
        records.append(
            LandmarkRecord(
                id=str(lm["id"]),
                name=str(lm.get("name") or lm["id"]),
                name_en=lm.get("name_en"),
                category=LandmarkCategory(cat),
                wgs84=Wgs84Point(lon=lon, lat=lat),
                position=(x, z),
                footprint=footprint,
                height_m=height,
                spec_ref=f"landmarks[{idx}]",
                geometry_module=str(lm.get("geometry_module") or f"landmark.{lm['id']}"),
                priority=int(lm.get("priority", 5)),
                tags=[str(t) for t in lm.get("tags", [])],
                owner_cell_id="",
                cell_ids=[],
                yaw_rad=yaw,
                carve_radius_m=radius,
            )
        )
    records.sort(key=lambda r: (r.priority, r.id))
    return records, carve_radii
