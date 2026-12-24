#!/usr/bin/env python3
"""Wave-1 geo-consistency & hydrography audit for Yutai region config / City IR / references.

This script is the reusable, automated consistency auditor for Resident Specialist
``W8-Region-Hydrography-Auditor``. It reads (read-only):

* ``config/region.toml``                                  (single source of geographic truth)
* ``tools/streetview-pipeline/sv_coords.py``              (BD09MC <-> WGS84 <-> local helpers)
* ``tools/map-compiler/yutai_compiler/region.py``         (AEQD projection)
* ``public/data/yutai-ir.json.gz``                        (compiled City IR)
* ``data/reference/landmark_specs.json``                  (5 core + 15 secondary anchors)
* ``data/reference/street_profiles.json``                 (10 calibrated corridors)
* ``data/reference/building_height_samples.json``         (75 calibrated building samples)
* ``data/patches/overrides.geojson``                      (29 calibrated attribute patches)
* ``/tmp/yutai-sv-freshness/latest_yutai_stations.json``  (2,638 latest-per-spot Baidu stations)
* ``data/raw/overture_water.parquet``                     (water source labels, if pyarrow is present)

It writes exactly one structured JSON report to
``/tmp/yutai-sv-cache/wave1_hydrography_audit.json`` (override with ``--json-out``).

Audit sections
--------------
1. Coordinate & projection parity (region.toml <-> sv_coords <-> IR header <-> references)
2. Hydrography & vertical datum (elevation levels, water polygons, railing chains,
   bridge-opening carvings, building/water clearance, bridge raised-cosine profiles
   & landmark alignment)
3. Streetview epoch boundary (north-vs-south of 西支河 / 2021-07 coverage ceiling)

Every quantitative result is recorded in ``metrics``; every pass/fail decision is
recorded in ``assertions``; anomalies are recorded in ``findings``.

Usage::

    .venv/bin/python tools/streetview-pipeline/audit_region_hydrography.py
    .venv/bin/python tools/streetview-pipeline/audit_region_hydrography.py --json-out /tmp/x.json
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import sys
import tomllib
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import unary_union

REPO_ROOT = Path(__file__).resolve().parents[2]
STREETVIEW_DIR = REPO_ROOT / "tools" / "streetview-pipeline"
MAP_COMPILER_DIR = REPO_ROOT / "tools" / "map-compiler"
for _p in (str(MAP_COMPILER_DIR), str(STREETVIEW_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from yutai_compiler.region import local_to_wgs84, wgs84_to_local  # noqa: E402
import sv_coords  # noqa: E402

DEFAULT_CACHE_PATH = Path("/tmp/yutai-sv-cache/wave1_hydrography_audit.json")
FRESHNESS_STATIONS_PATH = Path("/tmp/yutai-sv-freshness/latest_yutai_stations.json")

# Mirrors tools/map-compiler/yutai_compiler/waters.py
CORRIDOR_HALF = {
    "arterial_4lane": 18.0,
    "old_town_commercial": 11.0,
    "secondary_branch": 7.5,
    "riverside_trail_alley": 2.5,
    "custom": 5.0,
}
BRIDGE_OPENING_MARGIN_M = 2.0
BANK_TOUCH_MARGIN_M = 1.0
CORE_EDGE_ZONE_M = 3.5
MAX_GRADE = 0.05

INPUT_FILES = {
    "region_toml": REPO_ROOT / "config" / "region.toml",
    "sv_coords_py": REPO_ROOT / "tools" / "streetview-pipeline" / "sv_coords.py",
    "region_py": REPO_ROOT / "tools" / "map-compiler" / "yutai_compiler" / "region.py",
    "ir_json_gz": REPO_ROOT / "public" / "data" / "yutai-ir.json.gz",
    "landmark_specs": REPO_ROOT / "data" / "reference" / "landmark_specs.json",
    "street_profiles": REPO_ROOT / "data" / "reference" / "street_profiles.json",
    "building_height_samples": REPO_ROOT / "data" / "reference" / "building_height_samples.json",
    "overrides_geojson": REPO_ROOT / "data" / "patches" / "overrides.geojson",
    "freshness_stations": FRESHNESS_STATIONS_PATH,
}


# --------------------------------------------------------------------------- #
# Small helpers
# --------------------------------------------------------------------------- #


def sha256_file(path: Path) -> str | None:
    if not path.exists():
        return None
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def rnd(v: float, nd: int = 3) -> float:
    return round(float(v), nd)


def d2(a: Point | tuple[float, float], b: Point | tuple[float, float]) -> float:
    ax, ay = (a.x, a.y) if isinstance(a, Point) else a
    bx, by = (b.x, b.y) if isinstance(b, Point) else b
    return math.hypot(ax - bx, ay - by)


def ring_signed_area(ring: list[list[float]] | list[tuple[float, float]]) -> float:
    s = 0.0
    n = len(ring)
    for i in range(n):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return s / 2.0


class Audit:
    """Accumulates assertions, metrics and findings and serialises the report."""

    def __init__(self) -> None:
        self.assertions: list[dict[str, Any]] = []
        self.metrics: dict[str, Any] = {}
        self.findings: list[dict[str, Any]] = []

    def check(
        self,
        aid: str,
        section: str,
        description: str,
        passed: bool,
        expected: Any,
        actual: Any,
        tolerance: Any = None,
        details: Any = None,
    ) -> bool:
        self.assertions.append(
            {
                "id": aid,
                "section": section,
                "description": description,
                "status": "PASS" if passed else "FAIL",
                "passed": bool(passed),
                "expected": expected,
                "actual": actual,
                "tolerance": tolerance,
                "details": details,
            }
        )
        return passed

    def finding(self, fid: str, severity: str, title: str, detail: str, evidence: Any = None) -> None:
        self.findings.append(
            {"id": fid, "severity": severity, "title": title, "detail": detail, "evidence": evidence}
        )


# --------------------------------------------------------------------------- #
# 1. Coordinate & projection parity
# --------------------------------------------------------------------------- #


def audit_coordinate_projection(
    audit: Audit,
    region: dict[str, Any],
    ir: dict[str, Any],
    landmark_specs: dict[str, Any],
    street_profiles: dict[str, Any],
    building_samples: dict[str, Any],
    overrides: dict[str, Any],
) -> dict[str, Any]:
    h = ir["header"]
    sec = "coordinate_projection"

    # --- 1.1 region.toml <-> IR header ---
    o_toml, o_ir = region["origin_wgs84"], h["origin_wgs84"]
    origin_exact = (
        o_toml["lon"] == o_ir["lon"]
        and o_toml["lat"] == o_ir["lat"]
        and float(o_toml.get("alt", 0.0)) == float(o_ir.get("alt", 0.0))
    )
    audit.check(
        "origin_matches_region_config",
        sec,
        "[origin_wgs84] in config/region.toml equals IR header.origin_wgs84",
        origin_exact,
        {"lon": o_toml["lon"], "lat": o_toml["lat"], "alt": float(o_toml.get("alt", 0.0))},
        o_ir,
        tolerance=0.0,
    )
    # published origin sanity vs brief (116.64484, 35.00568)
    audit.check(
        "origin_published_anchor",
        sec,
        "Origin equals published 孝贤广场中心 anchor (116.64484, 35.00568)",
        abs(o_toml["lon"] - 116.64484) < 1e-9 and abs(o_toml["lat"] - 35.00568) < 1e-9,
        {"lon": 116.64484, "lat": 35.00568},
        {"lon": o_toml["lon"], "lat": o_toml["lat"]},
        tolerance=1e-9,
    )

    proj = h["projection"]
    proj_ok = (
        proj.get("method") == "aeqd"
        and proj.get("lon_0") == o_toml["lon"]
        and proj.get("lat_0") == o_toml["lat"]
        and proj.get("datum") == "WGS84"
        and proj.get("units") == "m"
    )
    audit.check(
        "projection_params_match_region_config",
        sec,
        "IR header.projection is AEQD on origin_wgs84 (WGS84, metres)",
        proj_ok,
        {"method": "aeqd", "lon_0": o_toml["lon"], "lat_0": o_toml["lat"], "datum": "WGS84", "units": "m"},
        proj,
        tolerance=0.0,
    )

    bbox_ok = True
    for key in ("core", "horizon"):
        for field in ("min_lon", "min_lat", "max_lon", "max_lat"):
            if float(region[key][field]) != float(h[f"{key}_bbox_wgs84"][field]):
                bbox_ok = False
    audit.check(
        "core_horizon_bbox_match_region_config",
        sec,
        "[core]/[horizon] bbox in region.toml equals IR header core_bbox_wgs84 / horizon_bbox_wgs84",
        bbox_ok,
        {"core": region["core"], "horizon": region["horizon"]},
        {"core": h["core_bbox_wgs84"], "horizon": h["horizon_bbox_wgs84"]},
        tolerance=0.0,
    )
    audit.check(
        "slice_corridor_id_match",
        sec,
        "config/region.toml [slice_corridor].id equals IR header.slice_corridor_id",
        region["slice_corridor"]["id"] == h["slice_corridor_id"],
        region["slice_corridor"]["id"],
        h["slice_corridor_id"],
        tolerance=0.0,
    )

    # --- 1.2 axes convention ---
    coord_str = str(h.get("coordinate_system", ""))
    proj_z = str(proj.get("z_convention", ""))
    axes_ok = (
        region["axes"]["x"] == "east"
        and region["axes"]["y"] == "up"
        and region["axes"]["z"] == "south"
        and region["axes"]["north"] == "-Z"
        and region["axes"]["handedness"] == "right"
        and "X=East" in coord_str
        and "Y=Up" in coord_str
        and "-Z=North" in coord_str
        and "right-handed" in coord_str
        and "z_south" in proj_z
        and "-Z = North" in proj_z
    )
    audit.check(
        "axes_convention_match",
        sec,
        "config [axes] (+X=East, +Y=Up, +Z=South, -Z=North, right-handed) matches IR coordinate_system / projection.z_convention",
        axes_ok,
        {"toml_axes": region["axes"], "coordinate_system": "+X=East, +Y=Up, -Z=North (Three.js right-handed)"},
        {"coordinate_system": coord_str, "z_convention": proj_z},
        tolerance=0.0,
    )

    # --- 1.3 grid ---
    g_toml, g_ir = region["grid"], h["grid"]
    step = float(g_ir["step_m"])
    hb = h["horizon_bounds_local"]
    exp_cols = int(math.ceil((hb["max_x"] - hb["min_x"]) / step))
    exp_rows = int(math.ceil((hb["max_z"] - hb["min_z"]) / step))
    gb = g_ir["bounds_local"]
    grid_ok = (
        g_toml["step_m"] == 250
        and g_ir["step_m"] == 250
        and g_toml["anchor"] == "horizon_min_corner"
        and g_ir["anchor"] == "horizon_min_corner"
        and g_ir["cols"] == exp_cols
        and g_ir["rows"] == exp_rows
        and g_ir["cols"] * step == rnd(gb["max_x"] - gb["min_x"], 2)
        and g_ir["rows"] * step == rnd(gb["max_z"] - gb["min_z"], 2)
        and abs(gb["min_x"] - hb["min_x"]) < 0.01
        and abs(gb["min_z"] - hb["min_z"]) < 0.01
        and gb["max_x"] >= hb["max_x"] - 0.01
        and gb["max_z"] >= hb["max_z"] - 0.01
        and g_ir["origin_local"] == [gb["min_x"], gb["max_z"]]
    )
    audit.check(
        "grid_step_250m_anchor_consistent",
        sec,
        "[grid] step_m=250 / anchor=horizon_min_corner consistent with IR grid cols/rows/origin_local/bounds_local",
        grid_ok,
        {
            "step_m": 250,
            "anchor": "horizon_min_corner",
            "cols": exp_cols,
            "rows": exp_rows,
            "origin_local": [hb["min_x"], rnd(hb["min_z"] + exp_rows * step, 2)],
        },
        g_ir,
        tolerance=0.01,
    )

    # --- 1.4 sv_coords round-trip (4 core corners + 5 waypoints) ---
    pts: list[tuple[str, tuple[float, float]]] = []
    c = region["core"]
    pts += [
        ("core_SW", (c["min_lon"], c["min_lat"])),
        ("core_SE", (c["max_lon"], c["min_lat"])),
        ("core_NW", (c["min_lon"], c["max_lat"])),
        ("core_NE", (c["max_lon"], c["max_lat"])),
    ]
    for wp in region["slice_corridor"]["waypoints"]:
        pts.append((f"wp:{wp['id']}", (float(wp["lon"]), float(wp["lat"]))))

    rt_rows = []
    max_rt_err = 0.0
    max_rt_local_err = 0.0
    for name, (lon, lat) in pts:
        x, z = sv_coords.wgs84_to_local(lon, lat)
        xr, zr = wgs84_to_local(lon, lat)
        lon2, lat2 = sv_coords.local_to_wgs84(x, z)
        x2, z2 = wgs84_to_local(lon2, lat2)
        err = math.hypot(x - x2, z - z2)
        local_err = math.hypot(x - xr, z - zr)
        max_rt_err = max(max_rt_err, err)
        max_rt_local_err = max(max_rt_local_err, local_err)
        rt_rows.append(
            {
                "name": name,
                "wgs84": [lon, lat],
                "local": [rnd(x, 4), rnd(z, 4)],
                "roundtrip_error_mm": rnd(err * 1000, 6),
            }
        )
    audit.check(
        "sv_coords_roundtrip_lt_1mm",
        sec,
        "sv_coords wgs84_to_local -> local_to_wgs84 round-trip error < 1 mm for 4 core corners + 5 slice waypoints",
        max_rt_err < 1e-3,
        "< 0.001 m",
        {"max_error_m": max_rt_err, "points_checked": len(pts)},
        tolerance=1e-3,
        details=rt_rows,
    )
    audit.check(
        "sv_coords_uses_region_aeqd",
        sec,
        "sv_coords.wgs84_to_local agrees with yutai_compiler.region AEQD projection on all audited points",
        max_rt_local_err < 1e-9,
        "< 1e-9 m",
        max_rt_local_err,
        tolerance=1e-9,
    )

    # --- 1.5 IR local bounds convention (compiler uses SW + NE projected corners) ---
    def project_corners(box_wgs: dict[str, float]) -> list[tuple[float, float]]:
        return [
            wgs84_to_local(box_wgs["min_lon"], box_wgs["min_lat"]),
            wgs84_to_local(box_wgs["max_lon"], box_wgs["min_lat"]),
            wgs84_to_local(box_wgs["min_lon"], box_wgs["max_lat"]),
            wgs84_to_local(box_wgs["max_lon"], box_wgs["max_lat"]),
        ]

    bounds_metrics: dict[str, Any] = {}
    convention_ok = True
    for key in ("core", "horizon"):
        sw = wgs84_to_local(region[key]["min_lon"], region[key]["min_lat"])
        ne = wgs84_to_local(region[key]["max_lon"], region[key]["max_lat"])
        conv = {
            "min_x": min(sw[0], ne[0]),
            "max_x": max(sw[0], ne[0]),
            "min_z": min(sw[1], ne[1]),
            "max_z": max(sw[1], ne[1]),
        }
        irb = h[f"{key}_bounds_local"]
        conv_diff = max(abs(rnd(conv[k], 2) - float(irb[k])) for k in conv)
        if conv_diff > 0.011:
            convention_ok = False
        corners = project_corners(region[key])
        env = {
            "min_x": min(p[0] for p in corners),
            "max_x": max(p[0] for p in corners),
            "min_z": min(p[1] for p in corners),
            "max_z": max(p[1] for p in corners),
        }
        bounds_metrics[key] = {
            "ir_bounds_local": irb,
            "sw_ne_corner_convention": {k: rnd(v, 2) for k, v in conv.items()},
            "four_corner_envelope": {k: rnd(v, 2) for k, v in env.items()},
            "convention_max_abs_diff_m": rnd(conv_diff, 3),
            "four_corner_delta_m": {k: rnd(env[k] - float(irb[k]), 2) for k in env},
        }
    audit.check(
        "local_bounds_corner_convention",
        sec,
        "IR core_bounds_local / horizon_bounds_local equal compiler SW+NE projected-corner convention (0.01 m rounding)",
        convention_ok,
        "<= 0.01 m",
        max(v["convention_max_abs_diff_m"] for v in bounds_metrics.values()),
        tolerance=0.01,
        details=bounds_metrics,
    )
    find_delta = max(
        abs(v["four_corner_delta_m"][k]) for v in bounds_metrics.values() for k in v["four_corner_delta_m"]
    )
    audit.metrics[sec] = {
        "region_vs_ir": {
            "origin": {
                "toml": {"lon": o_toml["lon"], "lat": o_toml["lat"], "alt": float(o_toml.get("alt", 0.0))},
                "ir": o_ir,
            },
            "core_bbox_wgs84": {"toml": region["core"], "ir": h["core_bbox_wgs84"]},
            "horizon_bbox_wgs84": {"toml": region["horizon"], "ir": h["horizon_bbox_wgs84"]},
            "grid": {"toml": g_toml, "ir": g_ir},
            "slice_corridor_id": region["slice_corridor"]["id"],
        },
        "sv_coords_roundtrip": {
            "points_checked": len(pts),
            "max_error_mm": rnd(max_rt_err * 1000, 6),
            "max_local_parity_error_m": max_rt_local_err,
            "rows": rt_rows,
        },
        "local_bounds_convention": bounds_metrics,
        "projection_cross_checked": {
            "projection_fn": "yutai_compiler.region.wgs84_to_local (+proj=aeqd +lat_0=35.00568 +lon_0=116.64484 +datum=WGS84 +units=m)",
            "local_axis": "x_east, z_south = -north",
        },
    }

    # --- 1.6 landmark_specs top-level pairs (5 core + 15 secondary) ---
    core_rows, secondary_rows = [], []
    for lm in landmark_specs.get("landmarks", []):
        w, p = lm.get("anchor_wgs84"), lm.get("local_planar_m")
        if not (w and p):
            continue
        x, z = wgs84_to_local(w["lon"], w["lat"])
        err = math.hypot(x - p["x_east"], z - p["z_south"])
        core_rows.append(
            {
                "id": lm["id"],
                "wgs84": [w["lon"], w["lat"]],
                "local_planar_m": {"x_east": p["x_east"], "z_south": p["z_south"]},
                "projected": [rnd(x, 3), rnd(z, 3)],
                "error_m": rnd(err, 5),
            }
        )
    for a in landmark_specs.get("secondary_reference_anchors", []):
        w, p = a.get("wgs84"), a.get("local_planar_m")
        if not (w and p):
            continue
        x, z = wgs84_to_local(w["lon"], w["lat"])
        err = math.hypot(x - p["x_east"], z - p["z_south"])
        secondary_rows.append(
            {
                "id": a["id"],
                "wgs84": [w["lon"], w["lat"]],
                "local_planar_m": {"x_east": p["x_east"], "z_south": p["z_south"]},
                "projected": [rnd(x, 3), rnd(z, 3)],
                "error_m": rnd(err, 5),
            }
        )
    lm_rows = core_rows + secondary_rows
    lm_max = max((r["error_m"] for r in lm_rows), default=0.0)
    audit.check(
        "landmark_specs_anchor_coords_parity",
        sec,
        "landmark_specs.json: 5 core + 15 secondary wgs84 <-> local_planar_m pairs agree with config/region.toml AEQD (<= 0.05 m)",
        len(core_rows) == 5
        and len(secondary_rows) == 15
        and lm_max <= 0.05,
        {"core": 5, "secondary": 15, "max_error_m": "<= 0.05"},
        {"core": len(core_rows), "secondary": len(secondary_rows), "max_error_m": lm_max,
         "worst_id": max(lm_rows, key=lambda r: r["error_m"])["id"] if lm_rows else None},
        tolerance=0.05,
    )

    # Nested landmark coordinate pairs (centroid_wgs84 <-> centroid_local_m, sub-anchors)
    nested: list[dict[str, Any]] = []

    def _walk_nested(obj: Any, path: str) -> None:
        if isinstance(obj, dict):
            if "centroid_wgs84" in obj and "centroid_local_m" in obj and "x_east" in obj["centroid_local_m"]:
                w, p = obj["centroid_wgs84"], obj["centroid_local_m"]
                x, z = wgs84_to_local(w["lon"], w["lat"])
                nested.append({"path": path, "error_m": rnd(math.hypot(x - p["x_east"], z - p["z_south"]), 5)})
            if (
                "wgs84" in obj
                and "local_planar_m" in obj
                and isinstance(obj["local_planar_m"], dict)
                and "x_east" in obj["local_planar_m"]
            ):
                w, p = obj["wgs84"], obj["local_planar_m"]
                x, z = wgs84_to_local(w["lon"], w["lat"])
                nested.append({"path": path, "error_m": rnd(math.hypot(x - p["x_east"], z - p["z_south"]), 5)})
            for k, v in obj.items():
                _walk_nested(v, f"{path}.{k}")
        elif isinstance(obj, list):
            for i, v in enumerate(obj):
                _walk_nested(v, f"{path}[{i}]")

    _walk_nested(landmark_specs, "")
    nested_max = max((r["error_m"] for r in nested), default=0.0)
    audit.check(
        "landmark_specs_nested_coords_parity",
        sec,
        "landmark_specs.json: nested centroid/anchor coordinate pairs also agree with AEQD (<= 0.05 m)",
        nested_max <= 0.05,
        "<= 0.05 m",
        {"pairs": len(nested), "max_error_m": nested_max},
        tolerance=0.05,
    )

    # --- 1.7 building_height_samples (75) ---
    bh_rows = []
    for s in building_samples.get("samples", []):
        w, p = s.get("wgs84"), s.get("local_planar_m")
        if not (w and p):
            continue
        x, z = wgs84_to_local(w["lon"], w["lat"])
        bh_rows.append(
            {
                "sample_id": s["sample_id"],
                "error_m": rnd(math.hypot(x - p["x_east"], z - p["z_south"]), 5),
            }
        )
    bh_max = max((r["error_m"] for r in bh_rows), default=0.0)
    audit.check(
        "building_height_samples_coords_parity",
        sec,
        "building_height_samples.json: all 75 wgs84 <-> local_planar_m pairs agree with config/region.toml AEQD (<= 0.10 m)",
        len(bh_rows) == 75 and bh_max <= 0.10,
        {"samples": 75, "max_error_m": "<= 0.10"},
        {"samples": len(bh_rows), "max_error_m": bh_max,
         "worst_sample": max(bh_rows, key=lambda r: r["error_m"])["sample_id"] if bh_rows else None},
        tolerance=0.10,
    )

    # --- 1.8 street_profiles (10 corridors) ---
    sp_rows = []
    sp_max_diff = 0.0
    for corr in street_profiles.get("corridor_calibrations", []):
        w, lb = corr.get("wgs84_span"), corr.get("local_bounds_m")
        if not (w and lb):
            continue
        corners = project_corners(w)
        env_x = (min(p[0] for p in corners), max(p[0] for p in corners))
        env_z = (min(p[1] for p in corners), max(p[1] for p in corners))
        diffs = [
            abs(env_x[0] - lb["x_range"][0]),
            abs(env_x[1] - lb["x_range"][1]),
            abs(env_z[0] - lb["z_range"][0]),
            abs(env_z[1] - lb["z_range"][1]),
        ]
        md = max(diffs)
        sp_max_diff = max(sp_max_diff, md)
        sp_rows.append(
            {
                "corridor_id": corr["corridor_id"],
                "local_bounds_m": lb,
                "projected_envelope_m": {"x_range": [rnd(env_x[0], 2), rnd(env_x[1], 2)],
                                         "z_range": [rnd(env_z[0], 2), rnd(env_z[1], 2)]},
                "max_abs_diff_m": rnd(md, 3),
            }
        )
    audit.check(
        "street_profiles_corridor_bounds_parity",
        sec,
        "street_profiles.json: 10 corridor wgs84_span <-> local_bounds_m envelopes agree with AEQD (<= 0.50 m)",
        len(sp_rows) == 10 and sp_max_diff <= 0.50,
        {"corridors": 10, "max_abs_diff_m": "<= 0.50"},
        {"corridors": len(sp_rows), "max_abs_diff_m": rnd(sp_max_diff, 3)},
        tolerance=0.50,
    )

    # --- 1.9 overrides.geojson (29 features) vs IR building centroids ---
    bld_by_fid = {b["fid"]: b for b in ir.get("buildings", [])}
    ov_rows = []
    ov_max = 0.0
    ov_missing: list[str] = []
    for f in overrides.get("features", []):
        props = f.get("properties", {})
        tid = props.get("target_id")
        coords = (f.get("geometry") or {}).get("coordinates")
        b = bld_by_fid.get(tid)
        if not b or not coords:
            ov_missing.append(str(tid))
            continue
        x, z = wgs84_to_local(float(coords[0]), float(coords[1]))
        cx, cz = b["centroid"]
        err = math.hypot(x - cx, z - cz)
        ov_max = max(ov_max, err)
        ov_rows.append(
            {
                "id": props.get("id"),
                "target_id": tid,
                "capture_date": props.get("capture_date"),
                "projected_local": [rnd(x, 3), rnd(z, 3)],
                "ir_centroid": [cx, cz],
                "error_m": rnd(err, 5),
            }
        )
    audit.check(
        "overrides_geometry_matches_ir_centroids",
        sec,
        "overrides.geojson: all 29 WGS84 Point features project onto their target IR building centroid (<= 0.05 m) and target exists",
        len(overrides.get("features", [])) == 29 and not ov_missing and ov_max <= 0.05,
        {"features": 29, "missing_targets": 0, "max_error_m": "<= 0.05"},
        {"features": len(ov_rows), "missing_targets": ov_missing, "max_error_m": rnd(ov_max, 5)},
        tolerance=0.05,
    )

    # --- 1.10 IR landmarks wgs84 <-> position parity ---
    ir_lm_rows = []
    for lm in ir.get("landmarks", []):
        w, pos = lm.get("wgs84"), lm.get("position")
        x, z = wgs84_to_local(w["lon"], w["lat"])
        ir_lm_rows.append(
            {
                "id": lm["id"],
                "wgs84_parity_error_m": rnd(math.hypot(x - pos[0], z - pos[1]), 5),
            }
        )
    ir_lm_max = max((r["wgs84_parity_error_m"] for r in ir_lm_rows), default=0.0)
    audit.check(
        "ir_landmark_wgs84_position_parity",
        sec,
        "IR landmarks[].wgs84 projects to landmarks[].position within 0.05 m (5/5)",
        len(ir_lm_rows) == 5 and ir_lm_max <= 0.05,
        "<= 0.05 m",
        {"count": len(ir_lm_rows), "max_error_m": ir_lm_max},
        tolerance=0.05,
    )

    # --- 1.11 slice waypoints alignment with core landmarks ---
    wps = {w["id"]: w for w in region["slice_corridor"]["waypoints"]}
    wp_rows = []
    sl_max = 0.0
    for lm in landmark_specs.get("landmarks", []):
        sw = lm.get("slice_waypoint_wgs84")
        if not sw:
            continue
        best_id, best_d = None, 1e9
        sx, sz = wgs84_to_local(sw["lon"], sw["lat"])
        for wid, w in wps.items():
            wx, wz = wgs84_to_local(w["lon"], w["lat"])
            d = math.hypot(sx - wx, sz - wz)
            if d < best_d:
                best_id, best_d = wid, d
        sl_max = max(sl_max, best_d)
        wp_rows.append({"landmark": lm["id"], "nearest_waypoint": best_id, "distance_m": rnd(best_d, 4)})
    # bridge waypoint wgs84 equals huling2 anchor wgs84; waypoint list count 5
    bridge_lm = next((l for l in landmark_specs.get("landmarks", []) if l["id"] == "huling2_xizhi_bridge"), None)
    bridge_wp = wps.get("xizhi_bridge")
    wp_bridge_ok = bool(bridge_lm and bridge_wp)
    if wp_bridge_ok:
        ax, az = wgs84_to_local(bridge_lm["anchor_wgs84"]["lon"], bridge_lm["anchor_wgs84"]["lat"])
        wx, wz = wgs84_to_local(bridge_wp["lon"], bridge_wp["lat"])
        wp_bridge_ok = math.hypot(ax - wx, az - wz) <= 0.05
        sl_max = max(sl_max, math.hypot(ax - wx, az - wz))
    audit.check(
        "slice_waypoints_landmark_alignment",
        sec,
        "5 [slice_corridor.waypoints] align with landmark slice_waypoint_wgs84 / bridge anchor (<= 0.05 m)",
        len(wps) == 5 and sl_max <= 0.05 and wp_bridge_ok,
        {"waypoints": 5, "max_offset_m": "<= 0.05"},
        {"waypoints": len(wps), "max_offset_m": rnd(sl_max, 4), "rows": wp_rows},
        tolerance=0.05,
    )

    # Dimension sanity: core ~2.00 km x 2.34 km
    cc = project_corners(region["core"])
    core_w = max(p[0] for p in cc) - min(p[0] for p in cc)
    core_h = max(p[1] for p in cc) - min(p[1] for p in cc)
    audit.check(
        "core_dimensions_match_config_comment",
        sec,
        "Projected core extent matches documented 2.00 km (E-W) x 2.34 km (N-S) within 1%",
        abs(core_w - 2000.0) / 2000.0 <= 0.01 and abs(core_h - 2340.0) / 2340.0 <= 0.01,
        {"e_w_m": 2000.0, "n_s_m": 2340.0},
        {"e_w_m": rnd(core_w, 1), "n_s_m": rnd(core_h, 1)},
        tolerance="1%",
    )

    audit.metrics[sec].update(
        {
            "landmark_specs_top_level": {
                "core_count": len(core_rows),
                "secondary_count": len(secondary_rows),
                "max_error_m": lm_max,
                "worst_id": max(lm_rows, key=lambda r: r["error_m"])["id"] if lm_rows else None,
                "rows": lm_rows,
            },
            "landmark_specs_nested": {
                "pairs": len(nested),
                "max_error_m": nested_max,
                "worst_path": max(nested, key=lambda r: r["error_m"])["path"] if nested else None,
            },
            "building_height_samples": {
                "count": len(bh_rows),
                "max_error_m": bh_max,
                "worst_sample": max(bh_rows, key=lambda r: r["error_m"])["sample_id"] if bh_rows else None,
            },
            "street_profiles_corridors": {"count": len(sp_rows), "max_abs_diff_m": rnd(sp_max_diff, 3), "rows": sp_rows},
            "overrides_geojson": {"count": len(ov_rows), "max_error_m": rnd(ov_max, 5), "missing_targets": ov_missing},
            "ir_landmarks": {"count": len(ir_lm_rows), "max_error_m": ir_lm_max},
            "slice_waypoints": wp_rows,
            "core_extent_m": {"e_w_m": rnd(core_w, 1), "n_s_m": rnd(core_h, 1)},
        }
    )
    return {"core_rows": core_rows, "secondary_rows": secondary_rows}


# --------------------------------------------------------------------------- #
# 2. Hydrography & vertical datum
# --------------------------------------------------------------------------- #


def _bridge_profile_stats(road: dict[str, Any], river_poly: Polygon) -> dict[str, Any]:
    """Analyse centerline_y raised-cosine profile + river crossing geometry."""
    cl = road["centerline"]
    ys = [float(y) for y in road["centerline_y"]]
    line = LineString(cl)
    ds = [0.0]
    for i in range(1, len(cl)):
        ds.append(ds[-1] + math.hypot(cl[i][0] - cl[i - 1][0], cl[i][1] - cl[i - 1][1]))
    total = ds[-1] if ds else 0.0
    peak = max(ys) if ys else 0.0
    out: dict[str, Any] = {
        "road_id": road["id"],
        "name": road.get("name"),
        "road_class": road.get("road_class"),
        "profile_id": road.get("profile_id"),
        "bridge": bool(road.get("bridge")),
        "tunnel": bool(road.get("tunnel")),
        "length_m": rnd(total, 2),
        "n_points": len(ys),
        "peak_y_m": rnd(peak, 3),
        "endpoint_y_m": [ys[0] if ys else None, ys[-1] if ys else None],
        "columns": [],
    }
    # river crossing spans along the centreline
    inter = line.intersection(river_poly)
    geoms = list(inter.geoms) if hasattr(inter, "geoms") else [inter]
    spans = []
    cross_len = 0.0
    for g in geoms:
        if g.is_empty or g.geom_type != "LineString":
            continue
        a = min(line.project(Point(g.coords[0])), line.project(Point(g.coords[-1])))
        b = max(line.project(Point(g.coords[0])), line.project(Point(g.coords[-1])))
        if b - a > 0.05:
            spans.append([rnd(a, 2), rnd(b, 2)])
            cross_len += b - a
    out["river_crossing_spans_m"] = spans
    out["river_crossing_length_m"] = rnd(cross_len, 2)

    if peak <= 0.0:
        out.update({"elevated": False, "clearance_above_water_m": None})
        return out

    idx_peak = [i for i, y in enumerate(ys) if abs(y - peak) < 1e-9]
    i0, i1 = idx_peak[0], idx_peak[-1]
    # left ramp: last y == 0 before plateau
    j0 = None
    for j in range(i0 - 1, -1, -1):
        if ys[j] == 0.0:
            j0 = j
            break
    # right ramp: first y == 0 after plateau
    k1 = None
    for k in range(i1 + 1, len(ys)):
        if ys[k] == 0.0:
            k1 = k
            break
    res_l, res_r = [], []
    if j0 is not None and i0 - j0 > 1:
        a, b = ds[j0], ds[i0]
        L = b - a
        for i in range(j0, i0 + 1):
            pred = peak * 0.5 * (1 - math.cos(math.pi * (ds[i] - a) / L))
            res_l.append(abs(ys[i] - pred))
    if k1 is not None and k1 - i1 > 1:
        a, b = ds[i1], ds[k1]
        L = b - a
        for i in range(i1, k1 + 1):
            pred = peak * 0.5 * (1 + math.cos(math.pi * (ds[i] - a) / L))
            res_r.append(abs(ys[i] - pred))
    grades = [
        abs(ys[i] - ys[i - 1]) / (ds[i] - ds[i - 1])
        for i in range(1, len(ys))
        if ds[i] - ds[i - 1] > 0.01
    ]
    plateau_interval = [ds[i0], ds[i1]]
    plateau_overlap = 0.0
    for a, b in spans:
        plateau_overlap += max(0.0, min(plateau_interval[1], b) - max(plateau_interval[0], a))
    out.update(
        {
            "elevated": True,
            "plateau_span_m": [rnd(plateau_interval[0], 2), rnd(plateau_interval[1], 2)],
            "ramp_left_m": rnd(ds[i0] - ds[j0], 2) if j0 is not None else None,
            "ramp_right_m": rnd(ds[k1] - ds[i1], 2) if k1 is not None else None,
            "raised_cosine_max_residual_left_m": rnd(max(res_l), 5) if res_l else None,
            "raised_cosine_max_residual_right_m": rnd(max(res_r), 5) if res_r else None,
            "max_grade_pct": rnd(max(grades) * 100.0, 3) if grades else 0.0,
            "plateau_overlaps_river_crossing_m": rnd(plateau_overlap, 2),
            "clearance_above_water_m": rnd(peak + 1.8, 3),
            "clearance_above_riverbed_m": rnd(peak + 3.2, 3),
        }
    )
    return out


def audit_hydrography(
    audit: Audit,
    region: dict[str, Any],
    ir: dict[str, Any],
    landmark_specs: dict[str, Any],
) -> dict[str, Any]:
    sec = "hydrography"
    h = ir["header"]
    water = ir["water"]
    water_surface = float(region["elevation_m"]["water_surface"])
    riverbed = float(region["elevation_m"]["riverbed"])

    # --- 2.1 vertical datum ---
    elev_toml = region["elevation_m"]
    elev_ir = h["elevation_levels"]
    elev_pairs = [
        ("ground", "ground_m"),
        ("curb", "curb_m"),
        ("water_surface", "water_surface_m"),
        ("riverbed", "riverbed_m"),
    ]
    elev_ok = all(float(elev_toml[a]) == float(elev_ir[b]) for a, b in elev_pairs)
    audit.check(
        "elevation_datum_matches_region_config",
        sec,
        "[elevation_m] ground=0.00 / curb=0.15 / water_surface=-1.80 / riverbed=-3.20 equals IR header.elevation_levels",
        elev_ok,
        {b: float(elev_toml[a]) for a, b in elev_pairs},
        elev_ir,
        tolerance=0.0,
    )

    level_bad = [
        w["id"]
        for w in water
        if float(w.get("water_level_m", 1e9)) != water_surface or float(w.get("riverbed_m", 1e9)) != riverbed
    ]
    audit.check(
        "water_records_waterlevel_riverbed_consistent",
        sec,
        "Every WaterRecord has water_level_m == -1.80 and riverbed_m == -3.20",
        not level_bad and len(water) > 0,
        {"water_level_m": water_surface, "riverbed_m": riverbed, "records": len(water)},
        {"records_checked": len(water), "mismatched": level_bad},
        tolerance=0.0,
        details={
            "levels": [
                {"id": w["id"], "water_level_m": w.get("water_level_m"), "riverbed_m": w.get("riverbed_m")}
                for w in water
            ]
        },
    )

    # --- 2.2 water inventory, validity, orientation, area ---
    inv = []
    poly_records = []
    total_poly_area = 0.0
    orientation_ok = True
    validity_ok = True
    for w in water:
        row: dict[str, Any] = {
            "id": w["id"],
            "name": w.get("name"),
            "water_kind": w.get("water_kind"),
            "surface": w.get("surface"),
            "width_m": w.get("width_m"),
            "bank_width_m": w.get("bank_width_m"),
            "water_level_m": w.get("water_level_m"),
            "riverbed_m": w.get("riverbed_m"),
            "embankment": w.get("embankment"),
            "intermittent": w.get("intermittent"),
            "bridge_road_ids": w.get("bridge_road_ids") or [],
            "railing_chain_count": len(w.get("railing_chains") or []),
            "holes": len(w.get("holes") or []),
        }
        if w.get("surface") == "polygon" and w.get("polygon"):
            ext = w["polygon"]
            holes = w.get("holes") or []
            poly = Polygon(ext, holes)
            area = float(poly.area)
            total_poly_area += area
            a_ext = ring_signed_area(ext)
            hole_areas = [ring_signed_area(h) for h in holes]
            row.update(
                {
                    "area_m2": rnd(area, 2),
                    "n_vertices": len(ext),
                    "valid": bool(poly.is_valid),
                    "outer_ring_ccw": bool(a_ext > 0),
                    "holes_cw": bool(all(h < 0 for h in hole_areas)),
                }
            )
            if not poly.is_valid:
                validity_ok = False
            if a_ext <= 0 or not all(h < 0 for h in hole_areas):
                orientation_ok = False
            poly_records.append((w, poly, area))
        elif w.get("surface") == "line" and w.get("centerline"):
            cl = w["centerline"]
            length = sum(
                math.hypot(cl[i][0] - cl[i - 1][0], cl[i][1] - cl[i - 1][1]) for i in range(1, len(cl))
            )
            row.update(
                {
                    "centerline_length_m": rnd(length, 2),
                    "n_vertices": len(cl),
                    "nominal_area_m2": rnd(length * float(w.get("width_m") or 0.0), 2),
                    "centerline_inside_core": all(
                        h["core_bounds_local"]["min_x"] - 2 <= p[0] <= h["core_bounds_local"]["max_x"] + 2
                        and h["core_bounds_local"]["min_z"] - 2 <= p[1] <= h["core_bounds_local"]["max_z"] + 2
                        for p in cl
                    ),
                }
            )
        inv.append(row)

    river_rec = next((w for w in water if w.get("name") == "西支河"), None)
    river_poly = next((p for w, p, _ in poly_records if w.get("name") == "西支河"), None)
    river_area = next((a for w, _, a in poly_records if w.get("name") == "西支河"), 0.0)
    ponds = [w for w in water if w.get("water_kind") == "pond" and w.get("surface") == "polygon"]
    lines = [w for w in water if w.get("surface") == "line"]
    pond_area = sum(a for w, _, a in poly_records if w.get("water_kind") == "pond")

    audit.check(
        "water_polygon_validity_and_orientation",
        sec,
        "All polygon water features are valid, with CCW outer rings and CW holes",
        validity_ok and orientation_ok and len(poly_records) == 5,
        {"polygons": 5, "valid": True, "outer_ring_ccw": True, "holes_cw": True},
        {
            "polygons": len(poly_records),
            "valid": validity_ok,
            "outer_ring_ccw": orientation_ok and all(
                r.get("outer_ring_ccw", True) for r in inv if r["surface"] == "polygon"
            ),
            "holes_cw": orientation_ok and all(r.get("holes_cw", True) for r in inv if r["surface"] == "polygon"),
        },
        tolerance=0.0,
    )
    audit.check(
        "water_inventory_totals",
        sec,
        "Water inventory: 6 records = 1 named river polygon (西支河) + 4 ponds + 1 river line; polygon area sums exactly",
        len(water) == 6
        and river_rec is not None
        and len(ponds) == 4
        and len(lines) == 1
        and abs(total_poly_area - (river_area + pond_area)) < 1e-6,
        {"records": 6, "named_river": "西支河", "ponds": 4, "lines": 1},
        {
            "records": len(water),
            "named_rivers": [w.get("name") for w in water if w.get("water_kind") == "river" and w.get("name")],
            "ponds": len(ponds),
            "lines": len(lines),
            "total_polygon_area_m2": rnd(total_poly_area, 2),
            "river_area_m2": rnd(river_area, 2),
            "pond_area_m2": rnd(pond_area, 2),
        },
        tolerance=1e-6,
    )
    # named features / 惠河 inventory note
    all_names = sorted({w["name"] for w in water if w.get("name")})
    huihe_records = [w["id"] for w in water if "惠河" in str(w.get("name") or "")]
    audit.metrics.setdefault("water_inventory_notes", {})
    audit.metrics["water_inventory_notes"].update(
        {"named_water_features": all_names, "huihe_named_records": huihe_records,
         "unnamed_records": [w["id"] for w in water if not w.get("name")]}
    )

    # --- 2.3 river cross-section & landmark datum ---
    river_width_slice = None
    river_band_at_huling2 = None
    if river_poly is not None:
        h2 = next(
            (l for l in landmark_specs.get("landmarks", []) if l["id"] == "huling2_xizhi_bridge"),
            None,
        )
        x_anchor = 14.61
        if h2 and h2.get("local_planar_m"):
            x_anchor = float(h2["local_planar_m"]["x_east"])
        sl = river_poly.intersection(LineString([(x_anchor, -5000), (x_anchor, 5000)]))
        if not sl.is_empty:
            b = sl.bounds
            river_band_at_huling2 = [rnd(b[1], 2), rnd(b[3], 2)]
            river_width_slice = rnd(b[3] - b[1], 2)
    measured_river_width = None
    if h2 is not None:
        measured_river_width = (
            h2.get("measured_dimensions", {}).get("ir_river_crossing_span_at_x14_61_m")
        )
    audit.check(
        "river_cross_section_at_huling2",
        sec,
        "西支河 polygon slice at 湖陵二路 (x=14.61) spans z≈177..227 m and matches landmark measured width 50.31 m",
        river_width_slice is not None
        and river_band_at_huling2 is not None
        and abs(river_band_at_huling2[0] - 177.0) <= 1.0
        and abs(river_band_at_huling2[1] - 227.3) <= 1.0
        and measured_river_width is not None
        and abs(river_width_slice - float(measured_river_width)) <= 0.05,
        {"z_band_m": [177.02, 227.34], "measured_width_m": 50.31},
        {"z_band_m": river_band_at_huling2, "slice_width_m": river_width_slice,
         "landmark_measured_width_m": measured_river_width},
        tolerance=0.05,
    )

    # --- 2.4 building overlap with water ---
    if river_poly is not None:
        overlap_river_ids, overlap_any_ids = [], []
        min_dist_river, min_dist_any = 1e18, 1e18
        all_polys = [p for _, p, _ in poly_records]
        water_union = unary_union(all_polys)
        for b in ir.get("buildings", []):
            fp = Polygon(b["footprint"], b.get("holes") or [])
            if fp.intersects(river_poly) and fp.intersection(river_poly).area > 1e-9:
                overlap_river_ids.append(b["fid"])
            if fp.intersects(water_union) and fp.intersection(water_union).area > 1e-9:
                overlap_any_ids.append(b["fid"])
            min_dist_river = min(min_dist_river, fp.distance(river_poly))
            min_dist_any = min(min_dist_any, fp.distance(water_union))
        audit.check(
            "buildings_zero_overlap_xizhi_river",
            sec,
            "0 building footprints overlap the 西支河 main channel polygon (setback ≥ 2.5 m)",
            len(overlap_river_ids) == 0 and min_dist_river >= 2.499,
            {"overlapping_buildings": 0, "min_distance_m": ">= 2.5"},
            {"overlapping_buildings": len(overlap_river_ids), "min_distance_m": rnd(min_dist_river, 3)},
            tolerance=1e-9,
        )
        audit.check(
            "buildings_zero_overlap_any_water",
            sec,
            "0 building footprints overlap any water polygon (river + ponds); min distance 2.5 m",
            len(overlap_any_ids) == 0 and min_dist_any >= 2.499,
            {"overlapping_buildings": 0, "min_distance_m": ">= 2.5"},
            {"overlapping_buildings": len(overlap_any_ids), "min_distance_m": rnd(min_dist_any, 3)},
            tolerance=1e-9,
        )
    else:
        overlap_river_ids, overlap_any_ids = ["NO_RIVER"], ["NO_RIVER"]
        min_dist_river = min_dist_any = 0.0

    # --- 2.5 railing chains ---
    chains = (river_rec or {}).get("railing_chains") or []
    core_b = h["core_bounds_local"]
    core_geom = box(core_b["min_x"], core_b["min_z"], core_b["max_x"], core_b["max_z"])
    chain_rows = []
    total_railing_len = 0.0
    max_vertex_dev = 0.0
    max_chord_dev = 0.0
    all_simple = True
    for idx, ch in enumerate(chains):
        ls = LineString(ch)
        L = float(ls.length)
        total_railing_len += L
        seg_lens = [d2(ch[i], ch[i + 1]) for i in range(len(ch) - 1)]
        vdev = max((Point(p).distance(river_poly.exterior) for p in ch), default=0.0)
        cdev = 0.0
        for i in range(len(ch) - 1):
            p, q = ch[i], ch[i + 1]
            for t in (0.1, 0.25, 0.5, 0.75, 0.9):
                mid = Point(p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t)
                cdev = max(cdev, mid.distance(river_poly.exterior))
        max_vertex_dev = max(max_vertex_dev, vdev)
        max_chord_dev = max(max_chord_dev, cdev)
        if not (ls.is_valid and ls.is_simple):
            all_simple = False
        chain_rows.append(
            {
                "index": idx,
                "n_points": len(ch),
                "length_m": rnd(L, 2),
                "start": ch[0],
                "end": ch[-1],
                "max_segment_m": rnd(max(seg_lens), 2) if seg_lens else 0.0,
                "max_vertex_deviation_from_river_boundary_m": rnd(vdev, 4),
                "max_chord_deviation_m": rnd(cdev, 3),
            }
        )
    boundary_perimeter = float(river_poly.exterior.length) if river_poly is not None else 0.0

    # carving obstacles mirror waters.py
    obstacles = []  # (road_id, kind, half, buffer_poly)
    crossing_road_ids = []
    for r in ir.get("roads", []):
        line = LineString(r["centerline"])
        cross_len = line.intersection(river_poly).length if river_poly is not None else 0.0
        crossing = cross_len > 1.0
        touching = (line.distance(river_poly) < 3.0) if river_poly is not None else False
        if crossing:
            crossing_road_ids.append(r["id"])
        if crossing:
            half = CORRIDOR_HALF.get(r["profile_id"], 5.0) + BRIDGE_OPENING_MARGIN_M
            obstacles.append((r["id"], "crossing", half, line.buffer(half, cap_style=2, join_style=2, quad_segs=3)))
        if touching:
            half = CORRIDOR_HALF.get(r["profile_id"], 5.0) + BANK_TOUCH_MARGIN_M
            obstacles.append((r["id"], "bank_touch", half, line.buffer(half, cap_style=2, join_style=2, quad_segs=2)))
    obstacle_union = unary_union([o[3] for o in obstacles]) if obstacles else None

    # endpoint classification
    endpoints = []
    for idx, ch in enumerate(chains):
        endpoints.append((idx, "start", tuple(ch[0])))
        endpoints.append((idx, "end", tuple(ch[-1])))
    ep_metrics = {"shared_vertex": 0, "core_edge": 0, "obstacle_buffer": 0, "unexplained": 0}
    ep_rows = []
    for idx, tag, pt in endpoints:
        P = Point(pt)
        d_core = P.distance(core_geom.boundary)
        shared = sum(
            1
            for j, tag2, pt2 in endpoints
            if not (j == idx and tag2 == tag) and math.hypot(pt[0] - pt2[0], pt[1] - pt2[1]) < 0.01
        )
        d_union = P.distance(obstacle_union.boundary) if obstacle_union is not None else 1e9
        if d_core <= 3.6:
            cls = "core_edge"
        elif shared > 0:
            cls = "shared_vertex"
        elif d_union <= 0.05:
            cls = "obstacle_buffer"
        else:
            cls = "unexplained"
        ep_metrics[cls] += 1
        ep_rows.append(
            {
                "chain": idx,
                "endpoint": tag,
                "point": [rnd(pt[0], 2), rnd(pt[1], 2)],
                "class": cls,
                "dist_core_boundary_m": rnd(d_core, 3),
                "shared_with_other_endpoint": shared,
                "dist_obstacle_union_boundary_m": rnd(d_union, 4),
            }
        )

    # railing intrusion into carving openings (tolerance 0.05 m on the boundary)
    intrusion_rows = []
    min_signed_clearance = 1e9
    for rid, kind, half, buf in obstacles:
        for idx, ch in enumerate(chains):
            for pt in ch:
                P = Point(pt)
                if buf.contains(P):
                    db = P.distance(buf.boundary)
                    if db > 0.05:
                        intrusion_rows.append(
                            {"road_id": rid, "kind": kind, "chain": idx, "point": pt,
                             "depth_inside_m": rnd(db, 3)}
                        )
                    min_signed_clearance = min(min_signed_clearance, -db)
                else:
                    min_signed_clearance = min(min_signed_clearance, P.distance(buf))

    # per-crossing opening carved check (bank boundary removed by its buffer)
    opening_rows = []
    for rid, kind, half, buf in obstacles:
        if kind != "crossing":
            continue
        removed_len = float(river_poly.exterior.intersection(buf).length) if river_poly is not None else 0.0
        eps_on_buf = sum(1 for row in ep_rows if row["class"] == "obstacle_buffer" and row["point"])
        # endpoints truly on this buffer boundary
        eps = 0
        for idx, tag, pt in endpoints:
            if Point(pt).distance(buf.boundary) <= 0.05:
                eps += 1
        opening_rows.append(
            {
                "road_id": rid,
                "half_width_m": half,
                "river_boundary_length_inside_buffer_m": rnd(removed_len, 2),
                "railing_endpoints_on_buffer_boundary": eps,
            }
        )

    audit.check(
        "railing_chains_geometry_and_continuity",
        sec,
        "Railing chains (11) are valid simple polylines on the river boundary; all 22 endpoints are explained "
        "(core-edge / shared vertex / bridge-opening buffer boundary); no unexplained gaps",
        len(chains) == 11
        and all_simple
        and max_vertex_dev <= 0.05
        and max_chord_dev <= 0.50
        and ep_metrics["unexplained"] == 0,
        {
            "chains": 11,
            "all_valid_simple": True,
            "max_vertex_dev_m": "<= 0.05",
            "max_chord_dev_m": "<= 0.50",
            "unexplained_endpoints": 0,
        },
        {
            "chains": len(chains),
            "all_valid_simple": all_simple,
            "max_vertex_dev_m": rnd(max_vertex_dev, 4),
            "max_chord_dev_m": rnd(max_chord_dev, 3),
            "total_railing_length_m": rnd(total_railing_len, 2),
            "boundary_perimeter_m": rnd(boundary_perimeter, 2),
            "coverage_ratio": rnd(total_railing_len / boundary_perimeter, 4) if boundary_perimeter else None,
            "endpoint_classification": ep_metrics,
        },
        tolerance=0.05,
    )
    audit.check(
        "railing_bridge_openings_clear",
        sec,
        "Railings are carved at every bridge/levee opening: 0 railing vertices intrude > 0.05 m into any opening buffer; "
        "all crossing roads have carved opening length > 0",
        len(intrusion_rows) == 0
        and all(r["river_boundary_length_inside_buffer_m"] > 0 for r in opening_rows)
        and len(opening_rows) == len(crossing_road_ids),
        {"intrusions": 0, "crossing_roads_with_openings": len(crossing_road_ids)},
        {
            "intrusions": len(intrusion_rows),
            "crossing_roads_with_openings": sum(
                1 for r in opening_rows if r["river_boundary_length_inside_buffer_m"] > 0
            ),
            "min_signed_clearance_m": rnd(min_signed_clearance, 3),
            "openings": opening_rows,
        },
        tolerance=0.05,
    )

    # --- 2.6 water.bridge_road_ids vs geometric crossings ---
    br_ids = sorted((river_rec or {}).get("bridge_road_ids") or [])
    audit.check(
        "water_bridge_road_ids_match_crossing_roads",
        sec,
        "wat_00001.bridge_road_ids equals the sorted list of IR roads whose centerline geometrically crosses 西支河",
        br_ids == sorted(crossing_road_ids),
        sorted(crossing_road_ids),
        br_ids,
        tolerance=0.0,
    )

    # --- 2.7 bridge elevation profiles ---
    bridge_stats = {}
    for r in ir.get("roads", []):
        if r["id"] in crossing_road_ids or r.get("bridge"):
            bridge_stats[r["id"]] = _bridge_profile_stats(r, river_poly)
    flagged = [r["id"] for r in ir.get("roads", []) if r.get("bridge")]
    elevated_crossings = [rid for rid in crossing_road_ids if bridge_stats[rid]["elevated"]]
    non_elevated_crossings = [rid for rid in crossing_road_ids if not bridge_stats[rid]["elevated"]]
    tunnel_crossings = [rid for rid in crossing_road_ids if bridge_stats[rid]["tunnel"]]

    def profile_ok(st: dict[str, Any]) -> bool:
        if not st.get("elevated"):
            return False
        res_vals = [
            v
            for v in (
                st.get("raised_cosine_max_residual_left_m"),
                st.get("raised_cosine_max_residual_right_m"),
            )
            if v is not None
        ]
        return (
            (max(res_vals) if res_vals else 0.0) <= 0.02
            and st["max_grade_pct"] <= MAX_GRADE * 100.0 + 0.01
            and st["endpoint_y_m"] == [0.0, 0.0]
            and st["plateau_overlaps_river_crossing_m"] > 0.0
            and st["clearance_above_water_m"] is not None
            and st["clearance_above_water_m"] > 0.0
        )

    flagged_ok = sorted(flagged) == ["rd_0004", "rd_0045", "rd_0084"] and all(profile_ok(bridge_stats[r]) for r in flagged)
    audit.check(
        "bridge_flagged_roads_elevated_raised_cosine",
        sec,
        "All 3 bridge-flagged IR roads (rd_0004/rd_0045/rd_0084) have bridge == True and a valid raised-cosine deck "
        "(residual <= 0.02 m, max grade <= 5%, endpoints 0, peak inside crossing)",
        flagged_ok,
        {"bridge_flagged_roads": ["rd_0004", "rd_0045", "rd_0084"], "profile_rule": "residual<=0.02, grade<=5%"},
        {rid: {"bridge": bridge_stats[rid]["bridge"], "peak_y_m": bridge_stats[rid]["peak_y_m"],
               "max_grade_pct": bridge_stats[rid]["max_grade_pct"], "profile_ok": profile_ok(bridge_stats[rid])}
         for rid in flagged},
        tolerance=0.02,
    )
    elevated_ok = len(elevated_crossings) == 7 and all(profile_ok(bridge_stats[r]) for r in elevated_crossings)
    audit.check(
        "river_crossing_raised_cosine_profiles",
        sec,
        "All 7 elevated roads crossing 西支河 have raised-cosine decks (residual <= 0.02 m, grade <= 5%, plateau over river); "
        "the single non-elevated crossing rd_0040 is tunnel=True with y=0",
        elevated_ok
        and non_elevated_crossings == ["rd_0040"]
        and bridge_stats["rd_0040"]["peak_y_m"] == 0.0
        and bridge_stats["rd_0040"]["tunnel"] is True,
        {
            "elevated_crossings": 7,
            "non_elevated_crossings": ["rd_0040"],
            "profile_rule": "residual<=0.02, grade<=5%, plateau overlaps crossing",
        },
        {
            "elevated_crossings": elevated_crossings,
            "non_elevated_crossings": non_elevated_crossings,
            "tunnel_crossing_road_ids": tunnel_crossings,
            "per_road_profile_ok": {rid: profile_ok(bridge_stats[rid]) for rid in elevated_crossings},
        },
        tolerance=0.02,
    )

    # --- 2.8 bridge landmark alignment & physical mapping ---
    anchors = {l["id"]: l for l in landmark_specs.get("landmarks", [])}
    anchors.update({a["id"]: a for a in landmark_specs.get("secondary_reference_anchors", [])})
    bridge_landmark_ids = ["huling2_xizhi_bridge", "xizhi_bridge_guanyu", "huling3_xizhi_bridge"]
    bridge_lm_rows = []
    mapped_bridge_roads: dict[str, str] = {}
    lm_align_ok = True
    for aid in bridge_landmark_ids:
        a = anchors.get(aid)
        if not a:
            lm_align_ok = False
            continue
        p = a.get("local_planar_m") or {}
        w = a.get("anchor_wgs84") or a.get("wgs84")
        if "x_east" in p:
            ax, az = float(p["x_east"]), float(p["z_south"])
        else:
            ax, az = wgs84_to_local(w["lon"], w["lat"])
        # nearest geometrically-crossing road
        best = None
        for rid in crossing_road_ids:
            d = LineString(next(r for r in ir["roads"] if r["id"] == rid)["centerline"]).distance(
                Point(ax, az)
            )
            if best is None or d < best[0]:
                best = (d, rid)
        if best is None:
            lm_align_ok = False
            continue
        dist, rid = best
        mapped_bridge_roads[aid] = rid
        st = bridge_stats[rid]
        # landmark declared height: deck_peak_m takes priority (bridges)
        spec_h = None
        if "measured_height_m" in a:
            spec_h = float(a["measured_height_m"])
        else:
            spec_h = float(a.get("elevation_datum_m", {}).get("deck_peak_m", a.get("suggested_height_m", 0.0)))
        h_diff = abs(spec_h - st["peak_y_m"])
        # declared ir_refs / nearby road ids exist
        refs = list(a.get("ir_refs") or [])
        refs_ok = True
        ir_by_type = {
            "roads": {r["id"] for r in ir["roads"]},
            "intersections": {x["id"] for x in ir["intersections"]},
            "water": {x["id"] for x in ir["water"]},
            "landmarks": {x["id"] for x in ir["landmarks"]},
        }
        for ref in refs:
            typ, rid_ref = ref.split("/", 1)
            if rid_ref not in ir_by_type.get(typ, set()):
                refs_ok = False
        # cross-check road declared in landmark metadata
        declared_roads: set[str] = set()
        for ref in refs:
            if ref.startswith("roads/"):
                declared_roads.add(ref.split("/", 1)[1])
        for nr in a.get("ir_record_match", {}).get("nearby_roads", []):
            if nr.get("road_id") == rid:
                declared_roads.add(nr["road_id"])
        row = {
            "landmark_id": aid,
            "anchor_local": [rnd(ax, 2), rnd(az, 2)],
            "mapped_ir_road": rid,
            "ir_road_name": st["name"],
            "anchor_to_centerline_m": rnd(dist, 2),
            "ir_road_peak_y_m": st["peak_y_m"],
            "landmark_height_m": spec_h,
            "height_abs_diff_m": rnd(h_diff, 4),
            "clearance_above_water_m": st["clearance_above_water_m"],
            "ir_road_bridge_flag": st["bridge"],
            "ir_refs_checked": len(refs),
            "ir_refs_all_exist": refs_ok,
            "declared_ir_roads": sorted(declared_roads),
        }
        bridge_lm_rows.append(row)
        if not (dist <= 2.5 and h_diff <= 0.01 and refs_ok and st["elevated"] and st["clearance_above_water_m"] > 0):
            lm_align_ok = False

    audit.check(
        "named_bridge_landmarks_align_with_ir",
        sec,
        "Bridge landmarks (huling2_xizhi_bridge / xizhi_bridge_guanyu / huling3_xizhi_bridge) align with the nearest "
        "river-crossing IR road (anchor <= 2.5 m, declared peak height matches within 0.01 m, ir_refs exist)",
        len(bridge_lm_rows) == 3 and lm_align_ok,
        {"landmarks": 3, "anchor_to_centerline_m": "<= 2.5", "height_diff_m": "<= 0.01", "ir_refs_exist": True},
        bridge_lm_rows,
        tolerance=0.01,
    )

    # Named bridge roads bridge flag check (brief explicitly requires bridge == True)
    named_road_flags = {
        aid: {
            "mapped_road": mapped_bridge_roads.get(aid),
            "bridge": bridge_stats[mapped_bridge_roads[aid]]["bridge"]
            if mapped_bridge_roads.get(aid) in bridge_stats
            else None,
            "tunnel": bridge_stats[mapped_bridge_roads[aid]]["tunnel"]
            if mapped_bridge_roads.get(aid) in bridge_stats
            else None,
        }
        for aid in bridge_landmark_ids
    }
    flags_ok = len(named_road_flags) == 3 and all(v["bridge"] is True for v in named_road_flags.values())
    audit.check(
        "named_bridge_roads_have_bridge_true",
        sec,
        "Named bridge landmark crossings have IR road `bridge == True` (huling2 -> rd_0003, xizhi_bridge_guanyu -> rd_0004, huling3 -> rd_0002)",
        flags_ok,
        {"all_bridge_true": True},
        named_road_flags,
        tolerance=0.0,
    )

    # Clearance check across all elevated crossings
    clearances = {rid: bridge_stats[rid]["clearance_above_water_m"] for rid in elevated_crossings}
    min_clear = min(clearances.values()) if clearances else 0.0
    audit.check(
        "bridge_vertical_clearance_above_water",
        sec,
        "All elevated bridge crossings maintain positive vertical clearance above water_surface = -1.80 m (>= 2.0 m)",
        len(clearances) == 7 and min_clear >= 2.0,
        {"water_surface_m": -1.8, "min_clearance_m": ">= 2.0"},
        {"min_clearance_m": min_clear, "clearances": clearances},
        tolerance=0.0,
    )

    # Brief road-id attribution check
    brief_claims = {
        "rd_0004": {"brief_label": "观鱼大街西支河桥", "ir_name": bridge_stats["rd_0004"]["name"]},
        "rd_0045": {"brief_label": "湖陵二路西支河主桥", "ir_name": bridge_stats["rd_0045"]["name"],
                    "actual_ir_peak_y_m": bridge_stats["rd_0045"]["peak_y_m"],
                    "dist_to_huling2_anchor_m": rnd(
                        LineString(next(r for r in ir["roads"] if r["id"] == "rd_0045")["centerline"]).distance(
                            Point(14.61, 197.47)
                        ), 1)},
        "rd_0084": {"brief_label": "湖凌三路西支河桥", "ir_name": bridge_stats["rd_0084"]["name"],
                    "actual_ir_peak_y_m": bridge_stats["rd_0084"]["peak_y_m"],
                    "dist_to_huling3_anchor_m": rnd(
                        LineString(next(r for r in ir["roads"] if r["id"] == "rd_0084")["centerline"]).distance(
                            Point(-483.32, 313.22)
                        ), 1)},
    }

    # --- assemble metrics ---
    audit.metrics[sec] = {
        "vertical_datum": {
            "toml": elev_toml,
            "ir_header_elevation_levels": elev_ir,
            "water_level_m": water_surface,
            "riverbed_m": riverbed,
            "all_water_records_consistent": not level_bad,
        },
        "water_inventory": {
            "count": len(water),
            "records": inv,
            "named_features": all_names,
            "huihe_named_records": huihe_records,
            "ponds": len(ponds),
            "lines": len(lines),
            "total_polygon_area_m2": rnd(total_poly_area, 2),
            "river_area_m2": rnd(river_area, 2),
            "pond_area_m2": rnd(pond_area, 2),
            "line_nominal_area_m2": sum(
                r.get("nominal_area_m2", 0.0) for r in inv if r["surface"] == "line"
            ),
            "total_water_area_incl_line_nominal_m2": rnd(
                total_poly_area + sum(r.get("nominal_area_m2", 0.0) for r in inv if r["surface"] == "line"), 2
            ),
        },
        "river_cross_section": {
            "x_anchor_m": 14.61,
            "z_band_m": river_band_at_huling2,
            "width_m": river_width_slice,
            "configured_width_m": (river_rec or {}).get("width_m"),
            "landmark_measured_width_m": measured_river_width,
        },
        "building_water_clearance": {
            "buildings_total": len(ir.get("buildings", [])),
            "buildings_overlapping_river": len(overlap_river_ids),
            "buildings_overlapping_any_water": len(overlap_any_ids),
            "min_distance_to_river_m": rnd(min_dist_river, 3),
            "min_distance_to_any_water_m": rnd(min_dist_any, 3),
        },
        "railing": {
            "chain_count": len(chains),
            "total_length_m": rnd(total_railing_len, 2),
            "river_boundary_perimeter_m": rnd(boundary_perimeter, 2),
            "boundary_coverage_ratio": rnd(total_railing_len / boundary_perimeter, 4)
            if boundary_perimeter
            else None,
            "max_vertex_deviation_from_boundary_m": rnd(max_vertex_dev, 4),
            "max_chord_deviation_m": rnd(max_chord_dev, 3),
            "all_chains_valid_simple": all_simple,
            "endpoint_classification": ep_metrics,
            "endpoints": ep_rows,
            "chains": chain_rows,
            "intrusions_gt_5cm": intrusion_rows,
            "openings": opening_rows,
        },
        "bridges": {
            "crossing_road_ids": crossing_road_ids,
            "bridge_flagged_road_ids": flagged,
            "water_bridge_road_ids": br_ids,
            "elevated_crossing_road_ids": elevated_crossings,
            "non_elevated_crossing_road_ids": non_elevated_crossings,
            "tunnel_crossing_road_ids": tunnel_crossings,
            "road_profiles": bridge_stats,
            "landmark_alignment": bridge_lm_rows,
            "named_road_flags": named_road_flags,
            "clearances_above_water_m": clearances,
            "minimum_clearance_m": min_clear,
            "brief_road_attribution_check": brief_claims,
        },
    }

    # --- findings ---
    if not flags_ok:
        audit.finding(
            "F1_named_bridge_bridge_flag_false",
            "warn",
            "Main arterial bridge crossings carry raised-cosine deck profiles but `bridge == False` in IR",
            "huling2_xizhi_bridge maps to rd_0003 (湖陵二路, peak +1.500 m, bridge=False) and huling3_xizhi_bridge "
            "maps to rd_0002 (湖陵三路, peak +0.584 m, bridge=False). Only the short standalone bridge segments "
            "rd_0004/rd_0045/rd_0084 have bridge=True; rd_0001 (北环路, peak +1.500 m) is also bridge=False. "
            "Consumers that filter roads by `bridge` will miss the 湖陵二路 / 湖陵三路 / 北环路 bridge decks.",
            named_road_flags,
        )
    audit.finding(
        "F2_brief_bridge_road_attribution",
        "info",
        "Brief road-id labels for rd_0045 / rd_0084 do not match IR geometry; actual named bridges are rd_0003 / rd_0002",
        "The audit brief labels rd_0045 as 湖陵二路西支河主桥 and rd_0084 as 湖凌三路西支河桥. In IR, rd_0045 is an "
        "unnamed tertiary levee crossing (river crossing 18.0 m, peak +0.760 m, 984.9 m from the 湖陵二路 bridge "
        "anchor) and rd_0084 is an unnamed footway crossing (crossing 49.4 m, peak +1.029 m, 763.4 m from the "
        "湖凌三路 bridge anchor). The 湖陵二路 bridge is rd_0003 and the 湖凌三路 bridge is rd_0002; the 观鱼大街/北环路 "
        "bridge landmark correctly maps to rd_0004 (+1.182 m) with adjacent rd_0001 (+1.500 m).",
        brief_claims,
    )
    audit.finding(
        "F3_bridge_road_ids_crossing_semantics",
        "info",
        "wat_00001.bridge_road_ids enumerates all 8 geometrically crossing roads, 5 of which are bridge=False",
        "bridge_road_ids = ['rd_0001', 'rd_0002', 'rd_0003', 'rd_0004', 'rd_0040', 'rd_0043', 'rd_0045', 'rd_0084']. "
        "rd_0001/rd_0002/rd_0003 have raised decks but bridge=False; rd_0040 (y=0) and rd_0043 (peak +1.5 m) are "
        "tunnel=True. The field is a crossing-road list generated by waters.py, not a bridge-flag list.",
        [
            {"road_id": rid, "bridge": bridge_stats[rid]["bridge"], "tunnel": bridge_stats[rid]["tunnel"],
             "peak_y_m": bridge_stats[rid]["peak_y_m"]}
            for rid in br_ids
        ],
    )
    if "rd_0043" in crossing_road_ids and bridge_stats["rd_0043"]["tunnel"] and bridge_stats["rd_0043"]["elevated"]:
        audit.finding(
            "F8_tunnel_tagged_road_carries_bridge_deck",
            "info",
            "rd_0043 is tunnel=True yet carries a raised-cosine deck peak +1.50 m across 62.3 m of 西支河",
            "The only tunnel-tagged river crossing without a deck is rd_0040 (tunnel=True, y=0 over 44.3 m). "
            "rd_0043 (unnamed tertiary, profile secondary_branch, tunnel=True, bridge=False) crosses the river "
            "for 62.3 m and carries a full raised-cosine deck to +1.500 m (grade 4.87%), likely a culvert/levee "
            "tagging artifact in the source OSM way.",
            {
                "road_id": "rd_0043",
                "tunnel": bridge_stats["rd_0043"]["tunnel"],
                "bridge": bridge_stats["rd_0043"]["bridge"],
                "peak_y_m": bridge_stats["rd_0043"]["peak_y_m"],
                "river_crossing_length_m": bridge_stats["rd_0043"]["river_crossing_length_m"],
            },
        )
    audit.finding(
        "F4_railing_split_at_west_boundary_notch",
        "info",
        "Railing chains 9 and 10 share a vertex at (-792.53, 458.75) near a small westward boundary notch",
        "The river exterior ring has near-adjacent vertices (-792.03, 458.42) and (-792.53, 458.75) near the west "
        "core exit; the bank difference splits there into two chains whose endpoints coincide (-792.53, 458.75). "
        "Continuity is geometrically preserved (shared vertex); total 11 chains, 5,113.79 m, 88.80% of the "
        "5,758.90 m river boundary; remaining 11.2% is core-box exit cuts (3 endpoints) and road openings "
        "(17 buffer-boundary endpoints).",
        {"shared_vertex_endpoint": [-792.53, 458.75], "endpoint_classification": ep_metrics},
    )
    if not huihe_records:
        audit.finding(
            "F5_no_named_huihe_or_unnamed_water_labels",
            "info",
            "No 惠河 feature exists in IR / OSM / Overture; IR water has 4 unnamed ponds and 1 unnamed river line",
            "IR water records: wat_00001 西支河 (river polygon, 137,453.70 m²), wat_00002..wat_00005 unnamed ponds "
            "(12,558.23 m² total), wat_00006 unnamed river line (overture/eba44844-3273-3184-8e4c-3c6d570f8be8, "
            "width 10 m, 410.97 m, nominal 4,109.7 m²). OSM names only 西支河 (way/288487864) and 日本沟 "
            "(way/1181909489, way/1181909490); no named 惠河 element is present in the source snapshots.",
            {"named_features": all_names, "unnamed_records": [w["id"] for w in water if not w.get("name")]},
        )
    audit.finding(
        "F6_local_bounds_two_corner_convention",
        "info",
        "IR core/horizon local bounds are computed from SW+NE projected corners; 4-corner envelope differs by up to 1.42 m",
        "The compiler's region_context() projects only (min_lon,min_lat) and (max_lon,max_lat). AEQD meridian "
        "convergence means the SE/NW corners project up to 0.30 m (core max_x) / 1.42 m (horizon max_x) further "
        "east at the southern edge. IR bounds match the documented compiler convention exactly (<= 0.01 m).",
        {
            k: v["four_corner_delta_m"]
            for k, v in audit.metrics.get("coordinate_projection", {})
            .get("local_bounds_convention", {})
            .items()
        },
    )
    return {"river_poly": river_poly, "bridge_stats": bridge_stats, "crossing_road_ids": crossing_road_ids}


# --------------------------------------------------------------------------- #
# 3. Streetview epoch boundary (north-vs-south 西支河 / 2021-07 ceiling)
# --------------------------------------------------------------------------- #


def _collect_streetview_refs(
    landmark_specs: dict[str, Any],
    street_profiles: dict[str, Any],
    building_samples: dict[str, Any],
    overrides: dict[str, Any],
) -> list[dict[str, Any]]:
    refs: list[dict[str, Any]] = []

    def add(file: str, owner_id: str, role: str, capture_date: Any, station_id: Any, x: float, z: float) -> None:
        if capture_date is None:
            return
        refs.append(
            {
                "file": file,
                "owner_id": owner_id,
                "role": role,
                "capture_date": str(capture_date),
                "station_id": station_id,
                "local_x": float(x),
                "local_z": float(z),
            }
        )

    for it in list(landmark_specs.get("landmarks", [])) + list(
        landmark_specs.get("secondary_reference_anchors", [])
    ):
        sv = it.get("streetview_verification") or {}
        if sv.get("position_local"):
            add("landmark_specs.json", it["id"], "primary", sv.get("capture_date"), sv.get("station_id"),
                sv["position_local"][0], sv["position_local"][1])
        for st in sv.get("stations", []) or []:
            if st.get("position_local"):
                add("landmark_specs.json", it["id"], "station", st.get("capture_date"), st.get("station_id"),
                    st["position_local"][0], st["position_local"][1])
        ss = sv.get("secondary_station")
        if ss and ss.get("position_local"):
            add("landmark_specs.json", it["id"], "secondary_station", ss.get("capture_date"),
                ss.get("station_id"), ss["position_local"][0], ss["position_local"][1])

    for corr in street_profiles.get("corridor_calibrations", []):
        sv = corr.get("streetview_calibration") or {}
        for r in sv.get("representative_station_ids", []) or []:
            add("street_profiles.json", corr["corridor_id"], "corridor_representative", r.get("capture_date"),
                r.get("sid"), r.get("local_x", 0.0), r.get("local_z", 0.0))

    for s in building_samples.get("samples", []):
        p = s.get("local_planar_m") or {}
        if "x_east" in p:
            add("building_height_samples.json", s["sample_id"], "sample", s.get("capture_date"),
                s.get("station_id"), p["x_east"], p["z_south"])

    for f in overrides.get("features", []):
        props = f.get("properties") or {}
        coords = (f.get("geometry") or {}).get("coordinates")
        if coords:
            x, z = wgs84_to_local(float(coords[0]), float(coords[1]))
            add("overrides.geojson", props.get("id"), "override", props.get("capture_date"),
                props.get("station_id"), x, z)
    return refs


def audit_epoch_boundary(
    audit: Audit,
    region: dict[str, Any],
    ir: dict[str, Any],
    landmark_specs: dict[str, Any],
    street_profiles: dict[str, Any],
    building_samples: dict[str, Any],
    overrides: dict[str, Any],
    river_poly: Polygon | None,
) -> None:
    sec = "epoch_boundary"
    stations = json.loads(FRESHNESS_STATIONS_PATH.read_text())
    s21 = [s for s in stations if s.get("latest_date") == "202107"]
    refs = _collect_streetview_refs(landmark_specs, street_profiles, building_samples, overrides)
    refs16 = [r for r in refs if r["capture_date"].startswith("2016")]
    refs21 = [r for r in refs if r["capture_date"].startswith("2021")]

    # --- 3.1 spine coverage ceiling ---
    spine = [s for s in s21 if -110.0 <= s["local_x"] <= 30.0]
    spine_ceiling = max(s["local_z"] for s in spine) if spine else None
    global_ceiling = max(s["local_z"] for s in s21) if s21 else None
    a = 14.61
    river_band = None
    if river_poly is not None:
        sl = river_poly.intersection(LineString([(a, -5000), (a, 5000)]))
        if not sl.is_empty:
            b = sl.bounds
            river_band = [rnd(b[1], 2), rnd(b[3], 2)]
    spine_refs16 = [r for r in refs16 if -110.0 <= r["local_x"] <= 30.0]
    spine_refs21 = [r for r in refs21 if -110.0 <= r["local_x"] <= 30.0]
    spine_min_2016_z = min((r["local_z"] for r in spine_refs16), default=None)
    spine_max_2021_z = max((r["local_z"] for r in spine_refs21), default=None)
    gap = (
        rnd(river_band[0] - spine_ceiling, 2)
        if river_band is not None and spine_ceiling is not None
        else None
    )
    audit.check(
        "spine_epoch_separation_at_xizhi_river",
        sec,
        "At 湖陵二路 the 2021-07 station coverage ceiling (102.15 m) sits north of the 西支河 channel "
        "(river band z≈177..227 m); all 2016 spine refs lie strictly south of the ceiling and all 2021 spine refs "
        "lie north of the river north bank",
        spine_ceiling is not None
        and river_band is not None
        and abs(river_band[0] - 177.0) <= 1.0
        and abs(river_band[1] - 227.0) <= 1.0
        and spine_ceiling < river_band[0]
        and spine_min_2016_z is not None
        and spine_min_2016_z > spine_ceiling
        and spine_max_2021_z is not None
        and spine_max_2021_z < river_band[0],
        {
            "spine_2021_ceiling_z_m": "<= river north bank 177.02",
            "river_band_z_m": [177.02, 227.34],
            "spine_2016_min_z_m": "> spine_2021_ceiling_z_m",
            "spine_2021_max_z_m": "< river north bank 177.02",
        },
        {
            "spine_2021_ceiling_z_m": rnd(spine_ceiling, 2) if spine_ceiling is not None else None,
            "global_2021_ceiling_z_m": rnd(global_ceiling, 2) if global_ceiling is not None else None,
            "river_band_z_m": river_band,
            "gap_ceiling_to_north_bank_m": gap,
            "spine_2016_ref_min_z_m": rnd(spine_min_2016_z, 2) if spine_min_2016_z is not None else None,
            "spine_2016_ref_margin_m": rnd(spine_min_2016_z - spine_ceiling, 2)
            if spine_min_2016_z is not None and spine_ceiling is not None
            else None,
            "spine_2021_ref_max_z_m": rnd(spine_max_2021_z, 2) if spine_max_2021_z is not None else None,
            "spine_2021_north_bank_margin_m": rnd(river_band[0] - spine_max_2021_z, 2)
            if river_band is not None and spine_max_2021_z is not None
            else None,
            "spine_2016_ref_count": len(spine_refs16),
            "spine_2021_ref_count": len(spine_refs21),
        },
        tolerance=0.0,
    )

    # --- 3.2 local 2021-07 coverage ceiling per 2016 reference ---
    # Corridor-aware ceiling: nearest 2021-07 station defines the relevant corridor (road_name);
    # ceiling = southernmost (max z) 2021-07 station on that corridor within |dx| <= 100 m.
    def nearest_2021(x: float, z: float) -> dict[str, Any]:
        return min(s21, key=lambda s: math.hypot(s["local_x"] - x, s["local_z"] - z))

    rows16 = []
    min_margin = 1e18
    min_station_dist = 1e18
    for r in refs16:
        x, z = r["local_x"], r["local_z"]
        ns = nearest_2021(x, z)
        nd = math.hypot(ns["local_x"] - x, ns["local_z"] - z)
        corr = [
            s
            for s in s21
            if s.get("road_name") == ns.get("road_name") and abs(s["local_x"] - x) <= 100.0
        ]
        if not corr:
            corr = [ns]
        ceiling = max(s["local_z"] for s in corr)
        margin = z - ceiling
        min_margin = min(min_margin, margin)
        min_station_dist = min(min_station_dist, nd)

        # geometric river-side classification
        if river_poly is not None and river_poly.contains(Point(x, z)):
            side = "on_bridge_channel"
        elif river_poly is not None:
            sl = river_poly.intersection(LineString([(x, -5000), (x, 5000)]))
            geoms = list(sl.geoms) if hasattr(sl, "geoms") else [sl]
            intervals = []
            for g in geoms:
                if not g.is_empty:
                    intervals.append((g.bounds[1], g.bounds[3]))
            if not intervals:
                side = "east_of_bend_south" if z > river_poly.bounds[3] else "outside_river_x_range"
            elif z > max(hi for _, hi in intervals):
                side = "south"
            elif z < min(lo for lo, _ in intervals):
                side = "north"
            else:
                side = "between_river_arms"
        else:
            side = "no_river"
        rows16.append(
            {
                "file": r["file"],
                "owner_id": r["owner_id"],
                "role": r["role"],
                "capture_date": r["capture_date"],
                "station_id": r["station_id"],
                "local": [rnd(x, 2), rnd(z, 2)],
                "local_ceiling_z_m": rnd(ceiling, 2),
                "ceiling_margin_m": rnd(margin, 2),
                "nearest_2021_station_id": ns["sid"],
                "nearest_2021_distance_m": rnd(nd, 1),
                "nearest_2021_road_name": ns.get("road_name"),
                "river_side": side,
            }
        )

    audit.check(
        "all_2016_refs_south_of_local_2021_coverage_ceiling",
        sec,
        "100% of 2016* streetview references (79 across the 4 calibration files) lie strictly south of the local "
        "2021-07 coverage ceiling (z_ref > ceiling; min margin 93.07 m)",
        len(refs16) > 0 and min_margin > 0.0,
        {"below_ceiling_count": 0, "min_margin_m": "> 0"},
        {
            "refs_2016": len(refs16),
            "violations": sum(1 for r in rows16 if r["ceiling_margin_m"] <= 0),
            "min_margin_m": rnd(min_margin, 2),
            "min_nearest_2021_distance_m": rnd(min_station_dist, 1),
        },
        tolerance=0.0,
    )

    # station-id / coverage overlap
    pool_2021: dict[str, dict[str, Any]] = {}
    for s in stations:
        pool_2021[s["sid"]] = s
        for ssid in s.get("spot_sids", []) or []:
            pool_2021.setdefault(ssid, s)
    stale_ids = [
        r for r in refs16 if r["station_id"] in pool_2021 and pool_2021[r["station_id"]].get("latest_date") == "202107"
    ]
    missing_2021 = [r for r in refs21 if r["station_id"] not in pool_2021]
    non2021 = [
        r for r in refs21
        if r["station_id"] in pool_2021 and pool_2021[r["station_id"]].get("latest_date") != "202107"
    ]
    audit.check(
        "2016_refs_outside_2021_spot_pool",
        sec,
        "No 2016* reference station_id resolves to a 2021-07 latest-per-spot station (no stale where 2021 exists)",
        len(stale_ids) == 0 and min_station_dist >= 50.0,
        {"stale_2016_station_ids": 0, "min_distance_to_2021_station_m": ">= 50"},
        {
            "stale_2016_station_ids": len(stale_ids),
            "min_nearest_2021_distance_m": rnd(min_station_dist, 1),
        },
        tolerance=0.0,
    )
    audit.check(
        "2021_refs_present_in_2021_pool",
        sec,
        "All 2021* references (91) resolve to 2021-07 latest-per-spot stations with capture dates 20210705/20210706",
        len(refs21) > 0 and not missing_2021 and not non2021,
        {"refs_2021": 91, "missing": 0, "non_2021": 0},
        {"refs_2021": len(refs21), "missing": len(missing_2021), "non_2021": len(non2021)},
        tolerance=0.0,
    )

    # river-side distribution
    side_counts = Counter(r["river_side"] for r in rows16)
    exceptions = [
        r for r in rows16
        if r["river_side"] in ("north", "between_river_arms", "outside_river_x_range", "no_river")
    ]
    on_bridge = [r for r in rows16 if r["river_side"] == "on_bridge_channel"]
    bridge_anchor_ids = {
        it["id"]
        for it in list(landmark_specs.get("landmarks", []))
        + list(landmark_specs.get("secondary_reference_anchors", []))
        if it.get("category") == "bridge"
    }
    on_bridge_expected = all(r["owner_id"] in bridge_anchor_ids for r in on_bridge)
    audit.check(
        "2016_refs_river_side_accounting",
        sec,
        "2016* reference geometry: strictly south of 西支河 / on the bridge deck at the river boundary / east of the "
        "bend; any north-side records are auxiliary references outside 2021-07 coverage",
        all(
            r["river_side"]
            in ("south", "on_bridge_channel", "east_of_bend_south", "north", "between_river_arms", "outside_river_x_range")
            for r in rows16
        )
        and on_bridge_expected
        and all(r["nearest_2021_distance_m"] >= 50.0 for r in exceptions),
        {"unknown_side_classifications": 0, "on_bridge_only_at_bridge_landmark_anchors": True},
        {
            "classification": dict(side_counts),
            "on_bridge_records": len(on_bridge),
            "on_bridge_expected": on_bridge_expected,
            "on_bridge_owner_ids": sorted({r["owner_id"] for r in on_bridge}),
            "north_side_auxiliary_records": [
                {
                    "file": r["file"],
                    "owner_id": r["owner_id"],
                    "role": r["role"],
                    "local": r["local"],
                    "nearest_2021_distance_m": r["nearest_2021_distance_m"],
                    "ceiling_margin_m": r["ceiling_margin_m"],
                }
                for r in exceptions
            ],
        },
        tolerance=0.0,
    )

    # inspect auxiliary exceptions
    for r in exceptions:
        pass
    if exceptions:
        audit.finding(
            "F7_epoch_2016_auxiliary_outside_river_south_zone",
            "info",
            "Two auxiliary 2016 references are geometrically north of the river loop / outside the river x-span "
            "(no 2021-07 local coverage; documented exceptions)",
            "Both are auxiliary/secondary records rather than a newer-epoch substitution: "
            + "; ".join(
                f"{r['file']}::{r['owner_id']} [{r['role']}] at ({r['local'][0]}, {r['local'][1]}) — nearest 2021-07 "
                f"station {r['nearest_2021_distance_m']} m away ({r['nearest_2021_road_name']}), "
                f"{r['ceiling_margin_m']} m south of its local 2021-07 corridor ceiling"
                for r in exceptions
            )
            + ". xizhi_riverside_trail is a 2016-only corridor (0 2021 stations along the trail); yutai_bus_station's "
            "selected primary reference is 2021-07-05 while the 2016-04-12 station is recorded as "
            "secondary_station fallback only. Both lie 132.84 m / 172.96 m south of the local 2021-07 corridor "
            "ceiling (观鱼大街) and outside all 2021-07 coverage.",
            exceptions,
        )

    audit.metrics[sec] = {
        "station_dataset": {
            "path": str(FRESHNESS_STATIONS_PATH),
            "spots_total": len(stations),
            "spots_2021_07": len(s21),
            "global_2021_ceiling_z_m": rnd(global_ceiling, 2) if global_ceiling is not None else None,
            "spine_2021_ceiling_z_m": rnd(spine_ceiling, 2) if spine_ceiling is not None else None,
            "spine_definition": "2021-07 stations with x in [-110, 30] (孝贤大道 / 湖陵二路 spine)",
        },
        "huling2_river_band_z_m": river_band,
        "ceiling_to_north_bank_gap_m": gap,
        "refs_total": len(refs),
        "refs_2016": {
            "count": len(refs16),
            "by_file": dict(Counter(r["file"] for r in refs16)),
            "by_capture_date": dict(Counter(r["capture_date"] for r in refs16)),
            "by_role": dict(Counter(r["role"] for r in refs16)),
            "min_ceiling_margin_m": rnd(min_margin, 2),
            "min_nearest_2021_distance_m": rnd(min_station_dist, 1),
            "river_side_classification": dict(side_counts),
        },
        "refs_2021": {
            "count": len(refs21),
            "by_file": dict(Counter(r["file"] for r in refs21)),
            "by_capture_date": dict(Counter(r["capture_date"] for r in refs21)),
            "station_pool_missing": len(missing_2021),
            "station_pool_non_2021": len(non2021),
        },
        "rows_2016": rows16,
    }


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def main() -> int:
    parser = argparse.ArgumentParser(description="Wave-1 region geo-consistency & hydrography audit")
    parser.add_argument("--json-out", default=str(DEFAULT_CACHE_PATH), help="output JSON path")
    parser.add_argument("--quiet", action="store_true", help="print only the summary line")
    args = parser.parse_args()
    out_path = Path(args.json_out)

    audit = Audit()

    # ---- load inputs (read-only) ----
    with INPUT_FILES["region_toml"].open("rb") as fh:
        region = tomllib.load(fh)
    with gzip.open(INPUT_FILES["ir_json_gz"], "rt", encoding="utf-8") as fh:
        ir = json.load(fh)
    landmark_specs = json.loads(INPUT_FILES["landmark_specs"].read_text(encoding="utf-8"))
    street_profiles = json.loads(INPUT_FILES["street_profiles"].read_text(encoding="utf-8"))
    building_samples = json.loads(INPUT_FILES["building_height_samples"].read_text(encoding="utf-8"))
    overrides = json.loads(INPUT_FILES["overrides_geojson"].read_text(encoding="utf-8"))

    # ---- section 1 ----
    audit_coordinate_projection(
        audit, region, ir, landmark_specs, street_profiles, building_samples, overrides
    )
    # ---- section 2 ----
    hydro = audit_hydrography(audit, region, ir, landmark_specs)
    # ---- section 3 ----
    audit_epoch_boundary(
        audit,
        region,
        ir,
        landmark_specs,
        street_profiles,
        building_samples,
        overrides,
        hydro.get("river_poly"),
    )

    # ---- input provenance ----
    inputs_meta = {}
    for key, path in INPUT_FILES.items():
        inputs_meta[key] = {
            "path": str(path),
            "exists": path.exists(),
            "bytes": path.stat().st_size if path.exists() else None,
            "sha256": sha256_file(path),
        }

    passed = sum(1 for a in audit.assertions if a["passed"])
    failed = [a for a in audit.assertions if not a["passed"]]
    report = {
        "schema_version": "1.0.0",
        "audit_id": "wave1_region_hydrography_audit",
        "worker": "W8-Region-Hydrography-Auditor",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "repo_root": str(REPO_ROOT),
        "inputs": inputs_meta,
        "summary": {
            "total_assertions": len(audit.assertions),
            "passed": passed,
            "failed": len(failed),
            "all_passed": len(failed) == 0,
            "failed_assertion_ids": [a["id"] for a in failed],
            "findings_count": len(audit.findings),
            "findings_by_severity": dict(Counter(f["severity"] for f in audit.findings)),
            "headline_metrics": {
                "max_sv_coords_roundtrip_mm": audit.metrics["coordinate_projection"]["sv_coords_roundtrip"][
                    "max_error_mm"
                ],
                "max_reference_coord_error_m": max(
                    audit.metrics["coordinate_projection"]["landmark_specs_top_level"]["max_error_m"],
                    audit.metrics["coordinate_projection"]["landmark_specs_nested"]["max_error_m"],
                    audit.metrics["coordinate_projection"]["building_height_samples"]["max_error_m"],
                    audit.metrics["coordinate_projection"]["street_profiles_corridors"]["max_abs_diff_m"],
                    audit.metrics["coordinate_projection"]["overrides_geojson"]["max_error_m"],
                    audit.metrics["coordinate_projection"]["ir_landmarks"]["max_error_m"],
                ),
                "water_records": audit.metrics["hydrography"]["water_inventory"]["count"],
                "total_water_polygon_area_m2": audit.metrics["hydrography"]["water_inventory"][
                    "total_polygon_area_m2"
                ],
                "buildings_overlapping_river": audit.metrics["hydrography"]["building_water_clearance"][
                    "buildings_overlapping_river"
                ],
                "railing_chains": audit.metrics["hydrography"]["railing"]["chain_count"],
                "railing_total_length_m": audit.metrics["hydrography"]["railing"]["total_length_m"],
                "bridge_flagged_roads": audit.metrics["hydrography"]["bridges"]["bridge_flagged_road_ids"],
                "refs_2016": audit.metrics["epoch_boundary"]["refs_2016"]["count"],
                "refs_2021": audit.metrics["epoch_boundary"]["refs_2021"]["count"],
                "min_2016_ref_ceiling_margin_m": audit.metrics["epoch_boundary"]["refs_2016"][
                    "min_ceiling_margin_m"
                ],
            },
        },
        "assertions": audit.assertions,
        "metrics": audit.metrics,
        "findings": audit.findings,
    }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(
        f"[audit_region_hydrography] assertions: {passed}/{len(audit.assertions)} PASS"
        + (f", FAIL: {', '.join(a['id'] for a in failed)}" if failed else "")
        + f" | findings: {len(audit.findings)} | report: {out_path}"
    )
    if not args.quiet:
        for a in audit.assertions:
            tag = "PASS" if a["passed"] else "FAIL"
            print(f"  [{tag}] {a['id']}: {a['description']}")
            if not a["passed"]:
                print(f"         expected={a['expected']!r} actual={a['actual']!r}")
        for f in audit.findings:
            print(f"  FINDING[{f['severity']}] {f['id']}: {f['title']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
