#!/usr/bin/env python3
"""Wave-3 447-tile defect cohort mapping & post-harmonize quality-gate calibration.

Worker W9 (Streetview & Geo-Calibration Division, Wave 1 -> Wave 3).

Context
-------
Wave 2's 8 facade atlases (447 tiles) scored 6.8/10 in QA-8 because ~50-65 weak /
blur / non-facade / sky / foliage / 64px-clamped tiles slipped past the pre-
harmonize ``passes_quality`` gates, and QA-5 flagged market-tent crops
(``bld_01578 e0``, ``bld_01571 e1``), the soft hero tile (``bld_01591 e3``) and
a reported pure-black edge band (``bld_01587 e0``).

This script (read-only on every repo artefact except the three lock files):

1. Decodes all 447 packed tiles from ``public/assets/facades/facade-atlas-0..7.webp``
   using the pixel rects in ``public/assets/facades/facade-manifest.json``.
2. Maps every tile index named in QA-8 §1.3 / §2.3 (non-facade, blur, sky/
   foliage/dark, aspect-clamped) plus QA-5 named walls to its exact
   ``(fid, edgeIndex, stationId, captureDate, corridor, isStreetFront,
   widthM, heightM, pxWidth, pxHeight)`` tuple.
3. Computes post-harmonize native-pixel metrics on all 447 tiles using QA-8's
   exact formulas (``sky``, ``foliage``, ``dark``, ``nsharp`` Laplacian std),
   black-border column/row fractions, bottom-half vehicle/asphalt smooth-grey/
   white-glare heuristic, canopy/tarp saturated-band + vertical/horizontal
   gradient-ratio heuristic, acutance and aspect-clamp error.
4. Validates a calibrated post-harmonize gate set against every flagged cohort,
   the QA-8 positive storefront rows, non-street-front strict bar, and scans the
   remaining unflagged tiles for subtle defects.
5. Writes:
   * ``tools/streetview-pipeline/facade_denylist.json`` (banned walls, banned
     wall-station pairs, validated recommended gates);
   * ``/tmp/yutai-sv-cache/wave3_defect_cohort.json`` (full metrics / mapping /
     checks / conflicts).

Usage
-----
    .venv/bin/python tools/streetview-pipeline/audit_wave3_tile_defects.py
    .venv/bin/python tools/streetview-pipeline/audit_wave3_tile_defects.py --report /tmp/...json
"""

from __future__ import annotations

import argparse
import json
import math
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]

MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
DEFAULT_REPORT_PATH = Path("/tmp/yutai-sv-cache/wave3_defect_cohort.json")
DEFAULT_DENYLIST_PATH = HERE / "facade_denylist.json"

# --------------------------------------------------------------------------- #
# QA-8 / QA-5 cohorts (tile indices = 0-based order of manifest["entries"])
# --------------------------------------------------------------------------- #

NON_FACADE_TILE_INDICES = [
    97, 99, 102, 110, 123, 148, 149, 162, 166, 167, 204, 217, 219, 224, 228,
    242, 301, 303, 308, 345, 349, 355, 358, 373, 392, 393, 439,
]

BLUR_TILE_INDICES = [
    2, 37, 46, 59, 73, 83, 91, 95, 98, 101, 104, 106, 130, 133, 143, 145, 147,
    161, 172, 185, 188, 191, 195, 199, 210, 215, 216, 245, 251, 253, 274, 280,
    286, 289, 292, 323, 337, 350, 351, 367, 368, 378, 386, 390, 403, 410, 413,
    415, 427, 431, 359,
]

SKY_FOLIAGE_DARK_TILE_INDICES = [
    4, 7, 8, 17, 20, 26, 34, 45, 47, 50, 52, 53, 60, 61, 62, 109, 154, 200,
    207, 240, 247, 248, 284, 298, 306, 335, 445,
]

ASPECT_CLAMPED_TILE_INDICES = [55, 56, 57, 58, 59, 60, 61, 62, 444, 445, 446]

QA5_NAMED_WALLS: list[tuple[str, int, str]] = [
    ("bld_01578", 0, "QA-5 N-3 market-tent / folding-canopy stall accepted as facade"),
    ("bld_01571", 1, "QA-5 N-3 market-tent / folding-canopy stall accepted as facade"),
    ("bld_01587", 0, "QA-5 N-3 / pure-black left band + sliced phone numbers (QA-5 claim)"),
    ("bld_01591", 3, "QA-5 N-4 / QA-8 P1-1 soft hero tile on 0.691 station (shot 17)"),
]

# "Good crisp storefront rows cited positively by QA-8" (expanded ranges).
QA8_POSITIVE_TILE_INDICES = (
    [268, 88, 353, 255, 256, 273]
    + list(range(275, 280))
    + list(range(399, 403))
    + list(range(417, 422))
    + list(range(434, 441))
)

# --------------------------------------------------------------------------- #
# Calibrated post-harmonize gates
# --------------------------------------------------------------------------- #

GATE_GLOBAL = {
    "min_nsharp": 18.5,
    "max_sky_frac": 0.30,
    "max_foliage_frac": 0.34,
    "max_dark_frac": 0.33,
    "max_black_border_frac": 0.04,
    "min_px": 112,
    "max_aspect_error": 0.10,
    "min_score": 0.66,
    "max_bottom_vehicle_asphalt_score": 0.65,
    "forbid_tarp_canopy_flag": True,
}

GATE_NON_STREET_FRONT = {
    "min_score": 0.76,
    "min_nsharp": 24.0,
    "max_sky_frac": 0.20,
    "max_foliage_frac": 0.24,
    "max_dark_frac": 0.28,
    "min_width_m": 7.5,
    "min_height_m": 6.0,
}

TARP_HEURISTIC = {
    "min_vertical_over_horizontal_ratio": 2.90,
    "min_sat_hi_frac": 0.45,
    "max_acutance": 0.55,
}

VEHICLE_HEURISTIC = {
    "bottom_half_start": "(h - 2) // 2 on the interior (h-2, w-2) grid",
    "low_sat_threshold": 0.18,
    "smooth_grad_threshold": 6.0,
    "white_glare_gray_threshold": 170.0,
    "white_glare_sat_threshold": 0.22,
    "white_glare_weight": 0.5,
    "max_bottom_vehicle_asphalt_score": GATE_GLOBAL["max_bottom_vehicle_asphalt_score"],
}

# --------------------------------------------------------------------------- #
# Curated wall / station denylists (resolved against manifest metadata)
# --------------------------------------------------------------------------- #

BANNED_WALL_SPECS: list[tuple[str, int, str]] = [
    # ---- inherently non-facade / tent-occluded / shed / hoarding walls ----
    ("bld_01578", 0, "market-tent / folding-canopy stall photo accepted as facade (QA-5 N-3; 512x97, score 0.694) — procedural fallback"),
    ("bld_01571", 1, "market-tent / folding-canopy stall photo accepted as facade (QA-5 N-3; 237x128, score 0.822) — procedural fallback"),
    ("bld_00528", 5, "garage ceiling / arcade soffit fills crop — no building facade visible (QA-8 tile 123)"),
    ("bld_00245", 3, "hoarding billboard + street tree only — scene-only non-facade (QA-8 tile 148)"),
    ("bld_00484", 3, "roof edge + sky/black band — no facade (QA-8 tile 303)"),
    ("bld_01618", 3, "1-storey 3.0 m boundary/hoarding with street scene & tiny shopfronts (QA-8 tile 349; score 0.91 blind spot)"),
    ("bld_00063", 3, "park path + pedestrians — non-facade boundary edge (QA-8 tile 355)"),
    ("bld_00092", 10, "blurry riverbank fence + 48% foliage — non-facade fence edge (QA-8 tile 358)"),
    ("bld_00559", 3, "white shed + fence — non-facade shed/fence edge (QA-8 tile 392)"),
    ("bld_00559", 2, "plaque close-up on green gate — non-facade gate detail (QA-8 tile 393)"),
    ("bld_01095", 0, "corrugated-roof stall/shed fills crop — non-facade (QA-8 tile 219)"),
    # ---- extreme-sliver aspect-clamped 64 px strips (should always be procedural) ----
    ("bld_00181", 2, "extreme-sliver aspect-clamped 64x384 strip (tile 55)"),
    ("bld_00195", 5, "extreme-sliver aspect-clamped 64x384 strip (tile 56; 17.5% aspect error)"),
    ("bld_00195", 4, "extreme-sliver aspect-clamped 64x384 strip (tile 57; 40.8% aspect error)"),
    ("bld_00208", 0, "extreme-sliver aspect-clamped 64x384 strip (tile 58)"),
    ("bld_00188", 1, "extreme-sliver aspect-clamped 64x384 strip (tile 59; 24.6% aspect error)"),
    ("bld_01368", 17, "extreme-sliver aspect-clamped 64x384 strip (tile 60; 79.0% aspect error)"),
    ("bld_01368", 10, "extreme-sliver aspect-clamped 64x384 strip (tile 61; 79.0% aspect error; black row band 3.9%)"),
    ("bld_01368", 9, "extreme-sliver aspect-clamped 64x384 strip (tile 62; 79.0% aspect error)"),
    ("bld_00509", 2, "extreme-sliver aspect-clamped 512x64 strip (tile 444; 24.8% aspect error)"),
    ("bld_00063", 2, "extreme-sliver aspect-clamped 512x64 strip (tile 445; 45.3% foliage)"),
    ("bld_01620", 1, "extreme-sliver aspect-clamped 512x64 strip (tile 446; 32.2% aspect error)"),
    ("bld_00166", 0, "68px-wide sliver + black-border row band (row_gray_mean<18 frac=0.081; tile 54)"),
]

BANNED_WALL_STATION_SPECS: list[tuple[str, int, str]] = [
    ("bld_01591", 3, "QA-5 N-4 / QA-8 P1-1: soft/smeared 0.691-station crop on hero shot 17; prefer next-newest clean corridor station or procedural"),
    ("bld_01587", 0, "QA-5 reported pure-black left band / sliced phone numbers (not reproducible numerically in current atlas6 tile 326: black-border 0.000, nsharp 45.4); shares tent station with bld_01578 e0 — ban this station view, prefer another station/procedural"),
    ("bld_00518", 7, "street sign / bus-stop billboard + 39.7% foliage (QA-8 tile 97)"),
    ("bld_00576", 2, "street sign / bus-stop billboard occluder (QA-8 tile 99)"),
    ("bld_00575", 0, "traffic-light pole + trees scene (QA-8 tile 102)"),
    ("bld_00515", 0, "construction truss / canopy occluder (QA-8 tile 110)"),
    ("bld_00535", 0, "pedestrian signal + trees occluder (QA-8 tile 149)"),
    ("bld_01898", 1, "dark BANK of CHINA sign close-up, 33.5% dark (QA-8 tile 162)"),
    ("bld_00529", 2, "blue U-turn traffic sign + trees occluder (QA-8 tile 166)"),
    ("bld_01669", 2, "tower + traffic lights, no storefront (QA-8 tile 167)"),
    ("bld_00602", 3, "canopy truss occluder (QA-8 tile 204)"),
    ("bld_00322", 2, "kiosk shelter occluder (QA-8 tile 217)"),
    ("bld_01096", 1, "alley + person + van edge occluder (QA-8 tile 224)"),
    ("bld_01491", 1, "metal cabinet/shutter occluder (QA-8 tile 228)"),
    ("bld_01592", 1, "close-up tree trunk only (QA-8 tile 242)"),
    ("bld_00499", 3, "bus pavilion + person occluder (QA-8 tile 301)"),
    ("bld_00494", 2, "blue corner blur (QA-8 tile 308)"),
    ("bld_00675", 0, "white SUV + van fill tile (QA-8 tile 345)"),
    ("bld_00512", 6, "sidewalk pole + trees occluder (QA-8 tile 373)"),
    ("bld_00092", 6, "cars on road only (QA-8 tile 439)"),
    ("bld_00003", 3, "white SUV fills tile (QA-8 blur cohort tile 368)"),
    ("bld_00286", 3, "blurred canopy/car, nsharp 11.9 (QA-8 blur cohort tile 216)"),
]


# --------------------------------------------------------------------------- #
# Tile decoding + post-harmonize metrics
# --------------------------------------------------------------------------- #


def _load_manifest(path: Path = MANIFEST_PATH) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _load_atlases(manifest: dict[str, Any], atlas_dir: Path = ATLAS_DIR) -> list[np.ndarray]:
    atlases: list[np.ndarray] = []
    for rel in manifest.get("atlases") or []:
        p = atlas_dir / Path(rel).name
        img = Image.open(p).convert("RGB")
        atlases.append(np.asarray(img, dtype=np.float32))
    return atlases


def analyze_tile(img: np.ndarray) -> dict[str, Any]:
    """Post-harmonize tile metrics (same pixel formulas as QA-8 / analyze_facade)."""
    r = img[..., 0]
    g = img[..., 1]
    b = img[..., 2]
    h, w = r.shape
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)

    sky = (gray > 170.0) & (sat < 0.24) & (b >= r * 0.97)
    foliage = (g > r * 1.03) & (g > b * 1.05) & (gray < 155.0) & (gray > 20.0)
    green = (g >= r * 0.97) & (g > b * 1.03) & ((g - np.minimum(r, b)) > 8.0)
    dark = gray < 55.0
    dark36 = gray < 36.0
    lap = (
        4.0 * gray[1:-1, 1:-1]
        - gray[:-2, 1:-1]
        - gray[2:, 1:-1]
        - gray[1:-1, :-2]
        - gray[1:-1, 2:]
    )
    nsharp = float(lap.std())
    contrast = float(gray.std())

    # Black-border column/row fraction (col_gray_mean / row_gray_mean < 18).
    col_mean = gray.mean(axis=0)
    row_mean = gray.mean(axis=1)
    black_border_col_frac = float((col_mean < 18.0).mean())
    black_border_row_frac = float((row_mean < 18.0).mean())
    black_border_frac = max(black_border_col_frac, black_border_row_frac)

    # Vertical architectural gradient vs horizontal streak ratio.
    gx_mean = float(np.abs(np.diff(gray, axis=1)).mean())
    gy_mean = float(np.abs(np.diff(gray, axis=0)).mean())
    vh_ratio = gy_mean / max(gx_mean, 1e-6)

    # Bottom-half vehicle/asphalt smooth-grey/white-glare heuristic.
    # Interior grid (h-2, w-2) so gray / sat / grad are aligned.
    inner = gray[1:-1, 1:-1]
    sat_inner = sat[1:-1, 1:-1]
    gx_i = 0.5 * (gray[1:-1, 2:] - gray[1:-1, :-2])
    gy_i = 0.5 * (gray[2:, 1:-1] - gray[:-2, 1:-1])
    grad = np.hypot(gx_i, gy_i)
    start = (h - 2) // 2
    bottom_low_sat_smooth = float(
        ((sat_inner[start:] < VEHICLE_HEURISTIC["low_sat_threshold"]) & (grad[start:] < VEHICLE_HEURISTIC["smooth_grad_threshold"])).mean()
    )
    bottom_white_glare = float(
        ((inner[start:] > VEHICLE_HEURISTIC["white_glare_gray_threshold"]) & (sat_inner[start:] < VEHICLE_HEURISTIC["white_glare_sat_threshold"])).mean()
    )
    bottom_vehicle_asphalt_score = bottom_low_sat_smooth + VEHICLE_HEURISTIC["white_glare_weight"] * bottom_white_glare

    # Canopy/tarp saturated-band heuristic.
    sat_hi_frac = float((sat > 0.32).mean())
    acutance = nsharp / max(contrast, 1e-6)
    tarp_canopy_flag = bool(
        vh_ratio > TARP_HEURISTIC["min_vertical_over_horizontal_ratio"]
        and sat_hi_frac > TARP_HEURISTIC["min_sat_hi_frac"]
        and acutance < TARP_HEURISTIC["max_acutance"]
    )

    return {
        "sky": round(float(sky.mean()), 4),
        "foliage": round(float(foliage.mean()), 4),
        "green": round(float(green.mean()), 4),
        "dark": round(float(dark.mean()), 4),
        "dark36": round(float(dark36.mean()), 4),
        "nsharp": round(nsharp, 3),
        "contrast": round(contrast, 3),
        "lum_mean": round(float(gray.mean() / 255.0), 4),
        "black_border_col_frac": round(black_border_col_frac, 4),
        "black_border_row_frac": round(black_border_row_frac, 4),
        "black_border_frac": round(black_border_frac, 4),
        "gx_mean": round(gx_mean, 3),
        "gy_mean": round(gy_mean, 3),
        "vertical_over_horizontal_ratio": round(vh_ratio, 3),
        "bottom_low_sat_smooth_frac": round(bottom_low_sat_smooth, 4),
        "bottom_white_glare_frac": round(bottom_white_glare, 4),
        "bottom_vehicle_asphalt_score": round(bottom_vehicle_asphalt_score, 4),
        "sat_hi_frac": round(sat_hi_frac, 4),
        "acutance": round(acutance, 4),
        "tarp_canopy_flag": tarp_canopy_flag,
    }


def evaluate_gates(tile: dict[str, Any]) -> list[str]:
    """Return rejection reasons for a tile (empty list == PASS)."""
    m = tile["metrics"]
    e = tile["entry"]
    reasons: list[str] = []
    if m["nsharp"] < GATE_GLOBAL["min_nsharp"]:
        reasons.append(f"nsharp<{GATE_GLOBAL['min_nsharp']}")
    if m["sky"] > GATE_GLOBAL["max_sky_frac"]:
        reasons.append(f"sky>{GATE_GLOBAL['max_sky_frac']}")
    if m["foliage"] > GATE_GLOBAL["max_foliage_frac"]:
        reasons.append(f"foliage>{GATE_GLOBAL['max_foliage_frac']}")
    if m["dark"] > GATE_GLOBAL["max_dark_frac"]:
        reasons.append(f"dark>{GATE_GLOBAL['max_dark_frac']}")
    if m["black_border_frac"] > GATE_GLOBAL["max_black_border_frac"]:
        reasons.append(f"black_border>{GATE_GLOBAL['max_black_border_frac']}")
    if tile["min_px"] < GATE_GLOBAL["min_px"]:
        reasons.append(f"min_px<{GATE_GLOBAL['min_px']}")
    if tile["aspect_error"] > GATE_GLOBAL["max_aspect_error"]:
        reasons.append(f"aspect>{GATE_GLOBAL['max_aspect_error']}")
    if float(e.get("score", 0.0)) < GATE_GLOBAL["min_score"]:
        reasons.append(f"score<{GATE_GLOBAL['min_score']}")
    if m["bottom_vehicle_asphalt_score"] > GATE_GLOBAL["max_bottom_vehicle_asphalt_score"]:
        reasons.append(f"vehicle_asphalt>{GATE_GLOBAL['max_bottom_vehicle_asphalt_score']}")
    if GATE_GLOBAL["forbid_tarp_canopy_flag"] and m["tarp_canopy_flag"]:
        reasons.append("tarp_canopy")
    if not bool(e.get("isStreetFront")):
        ns = GATE_NON_STREET_FRONT
        if float(e.get("score", 0.0)) < ns["min_score"]:
            reasons.append(f"ns_score<{ns['min_score']}")
        if m["nsharp"] < ns["min_nsharp"]:
            reasons.append(f"ns_nsharp<{ns['min_nsharp']}")
        if m["sky"] > ns["max_sky_frac"]:
            reasons.append(f"ns_sky>{ns['max_sky_frac']}")
        if m["foliage"] > ns["max_foliage_frac"]:
            reasons.append(f"ns_foliage>{ns['max_foliage_frac']}")
        if m["dark"] > ns["max_dark_frac"]:
            reasons.append(f"ns_dark>{ns['max_dark_frac']}")
        if float(e.get("widthM", 0.0)) < ns["min_width_m"]:
            reasons.append(f"ns_width<{ns['min_width_m']}")
        if float(e.get("heightM", 0.0)) < ns["min_height_m"]:
            reasons.append(f"ns_height<{ns['min_height_m']}")
    return reasons


# --------------------------------------------------------------------------- #
# Build tile tables
# --------------------------------------------------------------------------- #


def build_tiles(manifest: dict[str, Any], atlases: list[np.ndarray]) -> list[dict[str, Any]]:
    entries = manifest.get("entries") or []
    tiles: list[dict[str, Any]] = []
    for idx, e in enumerate(entries):
        x0, y0, x1, y1 = [int(v) for v in e["pixels"]]
        atlas = atlases[int(e["atlasIndex"])]
        crop = atlas[y0:y1, x0:x1]
        px_w, px_h = x1 - x0, y1 - y0
        metrics = analyze_tile(crop)
        ppm_x = px_w / float(e["widthM"])
        ppm_y = px_h / float(e["heightM"])
        aspect_error = max(ppm_x, ppm_y) / max(min(ppm_x, ppm_y), 1e-9) - 1.0
        tile = {
            "index": idx,
            "entry": e,
            "metrics": metrics,
            "pxWidth": px_w,
            "pxHeight": px_h,
            "min_px": min(px_w, px_h),
            "px_per_m_x": round(ppm_x, 3),
            "px_per_m_y": round(ppm_y, 3),
            "aspect_error": round(aspect_error, 4),
        }
        tile["reasons"] = evaluate_gates(tile)
        tile["gate_pass"] = not tile["reasons"]
        tiles.append(tile)
    return tiles


def _find_tile_by_fid_edge(tiles: list[dict[str, Any]], fid: str, edge: int) -> dict[str, Any] | None:
    for t in tiles:
        e = t["entry"]
        if e.get("fid") == fid and int(e.get("edgeIndex", -1)) == edge:
            return t
    return None


def build_denylist(tiles: list[dict[str, Any]]) -> dict[str, Any]:
    banned_walls: list[dict[str, Any]] = []
    banned_wall_stations: list[dict[str, Any]] = []
    missing: list[str] = []

    for fid, edge, reason in BANNED_WALL_SPECS:
        t = _find_tile_by_fid_edge(tiles, fid, edge)
        if t is None:
            missing.append(f"banned_wall {fid} e{edge}")
            continue
        e = t["entry"]
        banned_walls.append(
            {
                "fid": fid,
                "edgeIndex": edge,
                "tileIndex": t["index"],
                "reason": reason,
                "evidence": {
                    "atlasIndex": e.get("atlasIndex"),
                    "px": [t["pxWidth"], t["pxHeight"]],
                    "widthM": e.get("widthM"),
                    "heightM": e.get("heightM"),
                    "score": e.get("score"),
                    "gateReasons": t["reasons"],
                },
            }
        )
    for fid, edge, reason in BANNED_WALL_STATION_SPECS:
        t = _find_tile_by_fid_edge(tiles, fid, edge)
        if t is None:
            missing.append(f"banned_wall_station {fid} e{edge}")
            continue
        e = t["entry"]
        banned_wall_stations.append(
            {
                "fid": fid,
                "edgeIndex": edge,
                "stationId": e["stationId"],
                "tileIndex": t["index"],
                "reason": reason,
                "evidence": {
                    "corridor": e.get("corridor"),
                    "captureDate": e.get("captureDate"),
                    "score": e.get("score"),
                    "px": [t["pxWidth"], t["pxHeight"]],
                    "gateReasons": t["reasons"],
                },
            }
        )
    return {
        "banned_walls": banned_walls,
        "banned_wall_stations": banned_wall_stations,
        "missing_specs": missing,
    }


def _gate_formulas() -> dict[str, str]:
    return {
        "evaluation_stage": "post-harmonize: decode the packed atlas tile (or harmonize_facade(uint8) output) and recompute all pixel metrics; `score` remains the pipeline candidate score stored in the manifest.",
        "gray": "gray = 0.299*r + 0.587*g + 0.114*b (float 0..255)",
        "saturation": "sat = (max(r,g,b) - min(r,g,b)) / (max(r,g,b) + 1e-3)",
        "sky": "mean((gray > 170) & (sat < 0.24) & (b >= r * 0.97))",
        "foliage": "mean((g > r * 1.03) & (g > b * 1.05) & (gray < 155) & (gray > 20))",
        "dark": "mean(gray < 55.0)",
        "nsharp": "std(4*L[i,j] - L[i-1,j] - L[i+1,j] - L[i,j-1] - L[i,j+1]) over interior pixels L=gray",
        "black_border_frac": "max(mean(gray.mean(axis=0) < 18.0), mean(gray.mean(axis=1) < 18.0))",
        "min_px": "min(pxWidth, pxHeight)",
        "aspect_error": "max(px_per_m_x, px_per_m_y) / min(px_per_m_x, px_per_m_y) - 1 where px_per_m_x = pxWidth / widthM, px_per_m_y = pxHeight / heightM",
        "vertical_over_horizontal_ratio": "mean(|diff(gray, axis=0)|) / mean(|diff(gray, axis=1)|) (gy / gx)",
        "acutance": "nsharp / max(std(gray), 1e-6)",
        "sat_hi_frac": "mean(sat > 0.32)",
        "tarp_canopy_flag": "bool((vertical_over_horizontal_ratio > 2.90) & (sat_hi_frac > 0.45) & (acutance < 0.55))",
        "bottom_vehicle_asphalt_score": (
            "interior = gray[1:-1,1:-1]; gx_i = 0.5*(gray[1:-1,2:]-gray[1:-1,:-2]); "
            "gy_i = 0.5*(gray[2:,1:-1]-gray[:-2,1:-1]); grad = hypot(gx_i, gy_i); "
            "start = (h-2)//2; "
            "ls = mean((sat[1:-1,1:-1][start:] < 0.18) & (grad[start:] < 6.0)); "
            "wg = mean((interior[start:] > 170.0) & (sat[1:-1,1:-1][start:] < 0.22)); "
            "score = ls + 0.5 * wg"
        ),
    }


def _validate(tiles: list[dict[str, Any]], denylist: dict[str, Any]) -> dict[str, Any]:
    by_idx = {t["index"]: t for t in tiles}
    flagged_sets = {
        "non_facade_qa8_1_3_2_3": NON_FACADE_TILE_INDICES,
        "blur_low_sharpness": BLUR_TILE_INDICES,
        "sky_foliage_dark": SKY_FOLIAGE_DARK_TILE_INDICES,
        "aspect_clamped": ASPECT_CLAMPED_TILE_INDICES,
        "positive_storefront_rows": QA8_POSITIVE_TILE_INDICES,
    }
    named_indices: dict[str, int] = {}
    for fid, edge, _reason in QA5_NAMED_WALLS:
        t = _find_tile_by_fid_edge(tiles, fid, edge)
        if t is not None:
            named_indices[f"{fid} e{edge}"] = t["index"]

    banned_wall_keys = {(w["fid"], int(w["edgeIndex"])) for w in denylist["banned_walls"]}
    banned_station_keys = {
        (w["fid"], int(w["edgeIndex"]), str(w["stationId"]))
        for w in denylist["banned_wall_stations"]
    }

    def denylist_reason(t: dict[str, Any]) -> list[str]:
        e = t["entry"]
        out = []
        if (e["fid"], int(e["edgeIndex"])) in banned_wall_keys:
            out.append("banned_wall")
        if (e["fid"], int(e["edgeIndex"]), str(e["stationId"])) in banned_station_keys:
            out.append("banned_wall_station")
        return out

    # Required absolute threshold enforcement (QA-8 thresholds).
    defs = [
        ("nsharp < 18.5", lambda t: t["metrics"]["nsharp"] < 18.5, "nsharp"),
        ("dark > 0.34", lambda t: t["metrics"]["dark"] > 0.34, "dark"),
        ("sky > 0.30", lambda t: t["metrics"]["sky"] > 0.30, "sky"),
        ("foliage > 0.34", lambda t: t["metrics"]["foliage"] > 0.34, "foliage"),
        ("black_border_frac > 0.04", lambda t: t["metrics"]["black_border_frac"] > 0.04, "black_border"),
        ("min_px < 112", lambda t: t["min_px"] < 112, "min_px"),
        ("aspect_error > 0.10", lambda t: t["aspect_error"] > 0.10, "aspect"),
    ]
    threshold_enforcement = []
    for label, pred, reason_prefix in defs:
        sel = [t for t in tiles if pred(t)]
        rejected = [t for t in sel if any(r.startswith(reason_prefix) for r in t["reasons"])]
        escaped = [t["index"] for t in sel if t["gate_pass"]]
        threshold_enforcement.append(
            {
                "condition": label,
                "matching_tiles": len(sel),
                "rejected_by_gate": len(rejected),
                "escaped": escaped,
                "pass": len(escaped) == 0,
                "tile_indices": [t["index"] for t in sel],
            }
        )

    cohort_results = []
    for name, indices in flagged_sets.items():
        inds = sorted(set(indices))
        rejected = [i for i in inds if not by_idx[i]["gate_pass"]]
        dl = [i for i in inds if denylist_reason(by_idx[i])]
        escaped = [i for i in inds if by_idx[i]["gate_pass"] and not denylist_reason(by_idx[i])]
        entry: dict[str, Any] = {
            "cohort": name,
            "total": len(inds),
            "rejected_by_gates": len(rejected),
            "denylisted": len(dl),
            "escaped": escaped,
        }
        if name == "positive_storefront_rows":
            entry["pass_count"] = sum(1 for i in inds if by_idx[i]["gate_pass"])
            entry["failures"] = [
                {
                    "tile_index": i,
                    "fid": by_idx[i]["entry"]["fid"],
                    "edgeIndex": by_idx[i]["entry"]["edgeIndex"],
                    "isStreetFront": by_idx[i]["entry"]["isStreetFront"],
                    "score": by_idx[i]["entry"]["score"],
                    "reasons": by_idx[i]["reasons"],
                    "denylist": denylist_reason(by_idx[i]),
                }
                for i in inds
                if not by_idx[i]["gate_pass"]
            ]
        cohort_results.append(entry)

    # QA-5 named walls actual status.
    named_status = []
    for label, idx in named_indices.items():
        t = by_idx[idx]
        named_status.append(
            {
                "label": label,
                "tile_index": idx,
                "fid": t["entry"]["fid"],
                "edgeIndex": t["entry"]["edgeIndex"],
                "stationId": t["entry"]["stationId"],
                "gate_pass": t["gate_pass"],
                "gate_reasons": t["reasons"],
                "denylist": denylist_reason(t),
            }
        )

    # Positive-list conflicts with explicit rules (all failures are conflicts).
    pos_fails = next(c for c in cohort_results if c["cohort"] == "positive_storefront_rows")["failures"]

    # Non-street-front strict bar stats.
    ns_total = sum(1 for t in tiles if not t["entry"]["isStreetFront"])
    ns_accepted = [t for t in tiles if not t["entry"]["isStreetFront"] and t["gate_pass"]]
    ns_rejected_reasons: Counter[str] = Counter()
    for t in tiles:
        if t["entry"]["isStreetFront"]:
            continue
        for r in t["reasons"]:
            if r.startswith("ns_"):
                ns_rejected_reasons[r] += 1
    ns_accepted_fail_bar: list[int] = []
    ns = GATE_NON_STREET_FRONT
    for t in ns_accepted:
        e = t["entry"]
        m = t["metrics"]
        if (
            e["score"] < ns["min_score"]
            or m["nsharp"] < ns["min_nsharp"]
            or m["sky"] > ns["max_sky_frac"]
            or m["foliage"] > ns["max_foliage_frac"]
            or m["dark"] > ns["max_dark_frac"]
            or e["widthM"] < ns["min_width_m"]
            or e["heightM"] < ns["min_height_m"]
        ):
            ns_accepted_fail_bar.append(t["index"])

    # Unflagged tiles rejected by gates (subtle defect scan).
    defect_flagged = set(NON_FACADE_TILE_INDICES) | set(BLUR_TILE_INDICES) | set(SKY_FOLIAGE_DARK_TILE_INDICES) | set(ASPECT_CLAMPED_TILE_INDICES)
    defect_flagged |= set(named_indices.values())
    scan_flagged = defect_flagged | set(QA8_POSITIVE_TILE_INDICES)
    unflagged_rejected = [
        t for t in tiles
        if t["index"] not in scan_flagged and not t["gate_pass"]
    ]
    unflagged_reason_counts: Counter[str] = Counter()
    unflagged_key_reasons: Counter[str] = Counter()
    for t in unflagged_rejected:
        for r in t["reasons"]:
            unflagged_reason_counts[r] += 1
            base = r.split("<")[0].split(">")[0]
            unflagged_key_reasons[base] += 1
    unflagged_subtle = [
        {
            "tile_index": t["index"],
            "fid": t["entry"]["fid"],
            "edgeIndex": t["entry"]["edgeIndex"],
            "isStreetFront": t["entry"]["isStreetFront"],
            "score": t["entry"]["score"],
            "reasons": t["reasons"],
            "metrics": {
                k: t["metrics"][k]
                for k in ("sky", "foliage", "dark", "nsharp", "black_border_frac", "bottom_vehicle_asphalt_score", "tarp_canopy_flag")
            },
        }
        for t in unflagged_rejected
        if any(
            r.split("<")[0].split(">")[0]
            in ("nsharp", "sky", "foliage", "dark", "black_border", "vehicle_asphalt", "tarp_canopy")
            for r in t["reasons"]
        )
    ]

    accepted = [t for t in tiles if t["gate_pass"] and not denylist_reason(t)]
    accepted_before_dl = [t for t in tiles if t["gate_pass"]]
    known_flagged_exposed = []
    for idx in sorted(defect_flagged):
        t = by_idx[idx]
        if t["gate_pass"] and not denylist_reason(t):
            known_flagged_exposed.append(idx)

    return {
        "threshold_enforcement": {
            "all_pass": all(x["pass"] for x in threshold_enforcement),
            "checks": threshold_enforcement,
        },
        "cohort_results": cohort_results,
        "named_qa5_status": named_status,
        "positive_conflicts": [
            {"tile_index": f["tile_index"], "fid": f["fid"], "edgeIndex": f["edgeIndex"], "isStreetFront": f["isStreetFront"], "score": f["score"], "reasons": f["reasons"]}
            for f in pos_fails
        ],
        "non_street_front_strict_bar": {
            "total_non_street_front": ns_total,
            "accepted_after_gates": len(ns_accepted),
            "rejected_after_gates": ns_total - len(ns_accepted),
            "accepted_violating_bar": ns_accepted_fail_bar,
            "bar_pass": not ns_accepted_fail_bar,
            "rejection_reason_counts": dict(ns_rejected_reasons),
            "thresholds": GATE_NON_STREET_FRONT,
            "accepted_tile_indices": [t["index"] for t in ns_accepted],
        },
        "unflagged_scan": {
            "unflagged_total": len(tiles) - len(scan_flagged),
            "unflagged_rejected_by_gates": len(unflagged_rejected),
            "unflagged_accepted_by_gates": len(tiles) - len(scan_flagged) - len(unflagged_rejected),
            "rejection_reason_counts": dict(unflagged_reason_counts),
            "subtle_defect_rejected": unflagged_subtle,
        },
        "accepted_summary": {
            "tiles_total": len(tiles),
            "accepted_before_denylist": len(accepted_before_dl),
            "accepted_after_gates_and_denylist": len(accepted),
            "street_front_total": sum(1 for t in tiles if t["entry"]["isStreetFront"]),
            "street_front_accepted": sum(1 for t in tiles if t["entry"]["isStreetFront"] and t["gate_pass"] and not denylist_reason(t)),
            "non_street_front_accepted": sum(1 for t in tiles if not t["entry"]["isStreetFront"] and t["gate_pass"] and not denylist_reason(t)),
            "known_flagged_exposed": known_flagged_exposed,
            "zero_p1_coverage_pass": len(known_flagged_exposed) == 0,
        },
    }


def _tile_tuple(e: dict[str, Any], px_w: int, px_h: int) -> dict[str, Any]:
    return {
        "fid": e.get("fid"),
        "edgeIndex": e.get("edgeIndex"),
        "stationId": e.get("stationId"),
        "captureDate": e.get("captureDate"),
        "corridor": e.get("corridor"),
        "isStreetFront": e.get("isStreetFront"),
        "widthM": e.get("widthM"),
        "heightM": e.get("heightM"),
        "pxWidth": px_w,
        "pxHeight": px_h,
    }


def run(report_path: Path = DEFAULT_REPORT_PATH, denylist_path: Path = DEFAULT_DENYLIST_PATH) -> dict[str, Any]:
    manifest = _load_manifest()
    atlases = _load_atlases(manifest)
    tiles = build_tiles(manifest, atlases)
    denylist = build_denylist(tiles)
    validation = _validate(tiles, denylist)
    by_idx = {t["index"]: t for t in tiles}

    # Cohort mapping for every tile index named in QA-8 §1.3 / §2.3 + QA-5.
    cohort_names = {
        "non_facade": NON_FACADE_TILE_INDICES,
        "blur_low_sharpness": BLUR_TILE_INDICES,
        "sky_foliage_dark": SKY_FOLIAGE_DARK_TILE_INDICES,
        "aspect_clamped": ASPECT_CLAMPED_TILE_INDICES,
        "positive_storefront_rows": QA8_POSITIVE_TILE_INDICES,
    }
    named_indices: dict[str, int] = {}
    for fid, edge, _reason in QA5_NAMED_WALLS:
        t = _find_tile_by_fid_edge(tiles, fid, edge)
        if t is not None:
            named_indices[f"{fid} e{edge}"] = t["index"]
    all_flagged_indices = set()
    for v in cohort_names.values():
        all_flagged_indices |= set(v)
    all_flagged_indices |= set(named_indices.values())

    banned_wall_keys = {(w["fid"], int(w["edgeIndex"])) for w in denylist["banned_walls"]}
    banned_station_keys = {
        (w["fid"], int(w["edgeIndex"]), str(w["stationId"]))
        for w in denylist["banned_wall_stations"]
    }

    flagged_tile_map: dict[str, Any] = {}
    for idx in sorted(all_flagged_indices):
        t = by_idx[idx]
        e = t["entry"]
        cohorts = [name for name, inds in cohort_names.items() if idx in inds]
        for label, ni in named_indices.items():
            if ni == idx and "qa5_named_wall" not in cohorts:
                cohorts.append("qa5_named_wall")
        tuple_fields = _tile_tuple(e, t["pxWidth"], t["pxHeight"])
        flagged_tile_map[str(idx)] = {
            "tile_index": idx,
            "tuple": tuple_fields,
            "cohorts": cohorts,
            "atlasIndex": e.get("atlasIndex"),
            "pixels": e.get("pixels"),
            "score": e.get("score"),
            "facingDeg": e.get("facingDeg"),
            "distanceM": e.get("distanceM"),
            "road": e.get("road"),
            "metrics": t["metrics"],
            "min_px": t["min_px"],
            "aspect_error": t["aspect_error"],
            "gate_pass": t["gate_pass"],
            "gate_reject_reasons": t["reasons"],
            "denylist": (
                ["banned_wall"] if (e["fid"], int(e["edgeIndex"])) in banned_wall_keys else []
            )
            + (
                ["banned_wall_station"]
                if (e["fid"], int(e["edgeIndex"]), str(e["stationId"])) in banned_station_keys
                else []
            ),
        }

    # Compact all-tile metric table.
    all_tile_rows = []
    for t in tiles:
        e = t["entry"]
        all_tile_rows.append(
            {
                "index": t["index"],
                "fid": e.get("fid"),
                "edgeIndex": e.get("edgeIndex"),
                "atlasIndex": e.get("atlasIndex"),
                "stationId": e.get("stationId"),
                "captureDate": e.get("captureDate"),
                "corridor": e.get("corridor"),
                "isStreetFront": e.get("isStreetFront"),
                "widthM": e.get("widthM"),
                "heightM": e.get("heightM"),
                "pxWidth": t["pxWidth"],
                "pxHeight": t["pxHeight"],
                "score": e.get("score"),
                "min_px": t["min_px"],
                "aspect_error": t["aspect_error"],
                "metrics": t["metrics"],
                "gate_pass": t["gate_pass"],
                "gate_reject_reasons": t["reasons"],
            }
        )

    # Spot-check computed metrics against QA-8's published numbers.
    spot_defs = [
        (47, "sky", 0.59, 0.01, "QA-8 §1.3 sky-heavy strip 47 (59% sky)"),
        (20, "sky", 0.57, 0.01, "QA-8 §1.3 tile 20 (57% sky)"),
        (413, "nsharp", 11.7, 0.15, "QA-8 §2.3 tile 413 lowest nsharp 11.7"),
        (392, "dark", 0.3467, 0.002, "QA-8 §1.1 max dark 0.3467 (tile 392)"),
        (109, "dark", 0.34, 0.005, "QA-8 §1.3 tile 109 dark 34%"),
        (298, "foliage", 0.56, 0.02, "QA-8 §1.3 tile 298 foliage 56%"),
    ]
    spot_checks = []
    for idx, metric, expected, tol, note in spot_defs:
        got = float(by_idx[idx]["metrics"][metric])
        spot_checks.append(
            {
                "tile_index": idx,
                "fid": by_idx[idx]["entry"]["fid"],
                "metric": metric,
                "computed": got,
                "qa8_reported": expected,
                "delta": round(got - expected, 4),
                "tolerance": tol,
                "match": abs(got - expected) <= tol,
                "note": note,
            }
        )

    # Manifest / decode summary.
    entries = manifest.get("entries") or []
    capture_dates = Counter(str(e.get("captureDate")) for e in entries)
    corridors = Counter(str(e.get("corridor")) for e in entries)
    atlas_counts = Counter(int(e.get("atlasIndex", -1)) for e in entries)
    decode_ok = len(atlases) == len(manifest.get("atlases") or []) == 8 and all(a.shape == (2048, 2048, 3) for a in atlases)
    rect_bounds_ok = all(
        0 <= int(e["pixels"][0]) < int(e["pixels"][2]) <= 2048 and 0 <= int(e["pixels"][1]) < int(e["pixels"][3]) <= 2048
        for e in entries
    )

    recommended_gates = {
        "schema_version": "1.0.0",
        "stage": "post-harmonize",
        "formulas": _gate_formulas(),
        "global_thresholds": GATE_GLOBAL,
        "non_street_front_strict_bar": GATE_NON_STREET_FRONT,
        "tarp_canopy_heuristic": TARP_HEURISTIC,
        "vehicle_asphalt_heuristic": VEHICLE_HEURISTIC,
        "score_source": "existing manifest/pipeline candidate score (compute_facade_score); pixel gates must be recomputed on harmonize_facade() output",
        "aspect_gate_formula": "reject if min(pxWidth,pxHeight) < 112 OR aspect_error > 0.10",
        "validation": {
            "tiles_evaluated": len(tiles),
            "threshold_enforcement_all_pass": validation["threshold_enforcement"]["all_pass"],
            "known_flagged_exposed": validation["accepted_summary"]["known_flagged_exposed"],
            "accepted_after_gates_and_denylist": validation["accepted_summary"]["accepted_after_gates_and_denylist"],
            "positive_rows_passed": next(
                c["pass_count"] for c in validation["cohort_results"] if c["cohort"] == "positive_storefront_rows"
            ),
            "positive_rows_total": len(set(QA8_POSITIVE_TILE_INDICES)),
        },
        "denylist_policy": {
            "banned_walls_key": "(fid, edgeIndex): wall is inherently non-facade / tent / shed / hoarding / extreme sliver -> always procedural",
            "banned_wall_stations_key": "(fid, edgeIndex, stationId): bad station view (occluder/soft/vehicles) -> skip this candidate station, try next clean corridor candidate or procedural",
            "denylist_notes": [
                "bld_01578 e0 (tile 434) and bld_01571 e1 (tile 375) are the two QA-5 market-tent walls; both banned in banned_walls.",
                "bld_01591 e3 (tile 359) is the QA-5 N-4 / QA-8 P1-1 soft hero tile on station 09016300011604121220597385H (score 0.691) -> banned_wall_stations.",
                "bld_01587 e0 (tile 326): QA-5 pure-black left-band claim is not reproducible in the current atlas6 crop [1836,1272,1964,1420] (black-border 0.000, min column mean gray 59.9, nsharp 45.4); it shares station 09016300011604121221040245H with tent bld_01578 e0, so the station-pair is denylisted; the actual pure-black-border tile found is tile 54 bld_00166 e0 (row_gray_mean<18 frac 0.081, 68x384) -> banned_walls.",
                "Extreme-sliver 64px-clamped walls (tiles 55-62, 444-446) and tile 54 are banned in banned_walls so procedural architecture renders instead of aspect-distorted photo strips.",
            ],
        },
    }

    denylist_doc = {
        "schema_version": "1.0.0",
        "generated_by": "W9-Compiler-IR-StreetFront-Auditor / audit_wave3_tile_defects.py",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source_manifest": str(MANIFEST_PATH.relative_to(REPO_ROOT)),
        "source_manifest_mtime": datetime.fromtimestamp(MANIFEST_PATH.stat().st_mtime, tz=timezone.utc).isoformat(),
        "description": "Wave-3 facade tile denylist + validated post-harmonize quality gates for W7 to wire into build_facade_atlases.py.",
        "counts": {
            "banned_walls": len(denylist["banned_walls"]),
            "banned_wall_stations": len(denylist["banned_wall_stations"]),
        },
        "banned_walls": [
            {k: w[k] for k in ("fid", "edgeIndex", "reason")} for w in denylist["banned_walls"]
        ],
        "banned_wall_stations": [
            {k: w[k] for k in ("fid", "edgeIndex", "stationId", "reason")}
            for w in denylist["banned_wall_stations"]
        ],
        "recommended_gates": recommended_gates,
        "false_positive_notes": {
            "positive_rows_rejected_by_explicit_rules": validation["positive_conflicts"],
            "note": "QA-8's positive list includes entries that conflict with the mandatory Wave-3 gate rules (min_px>=112, foliage<=0.34, non-street strict bar) and known QA-5/QA-8 defects (tiles 434 tent, 439 cars); this is reported rather than silently relaxed.",
        },
    }

    report = {
        "audit": "wave3_tile_defect_cohort",
        "auditor": "W9-Compiler-IR-StreetFront-Auditor",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "inputs": {
            "manifest": {
                "path": str(MANIFEST_PATH.relative_to(REPO_ROOT)),
                "mtime": datetime.fromtimestamp(MANIFEST_PATH.stat().st_mtime, tz=timezone.utc).isoformat(),
                "size_bytes": MANIFEST_PATH.stat().st_size,
                "entries": len(entries),
            },
            "atlases": {
                "path": str(ATLAS_DIR.relative_to(REPO_ROOT)),
                "count": len(atlases),
                "decode_ok": decode_ok,
                "tile_rect_bounds_ok": rect_bounds_ok,
            },
        },
        "manifest_summary": {
            "tiles_total": len(entries),
            "unique_fids": len({e.get("fid") for e in entries}),
            "unique_stations": len({e.get("stationId") for e in entries}),
            "atlas_counts": {str(k): v for k, v in sorted(atlas_counts.items())},
            "street_front_true": sum(1 for e in entries if e.get("isStreetFront")),
            "street_front_false": sum(1 for e in entries if not e.get("isStreetFront")),
            "capture_date_counts": dict(sorted(capture_dates.items())),
            "corridor_counts": dict(sorted(corridors.items())),
            "capture_2021_07_count": sum(v for k, v in capture_dates.items() if k.startswith("202107")),
        },
        "summary": {
            "tiles_decoded": len(tiles),
            "tiles_with_metrics": len(all_tile_rows),
            "flagged_tiles_mapped": len(flagged_tile_map),
            "flag_cohort_counts": {name: len(set(inds)) for name, inds in cohort_names.items()},
            "named_qa5_tiles": {k: v for k, v in named_indices.items()},
            "banned_walls": len(denylist["banned_walls"]),
            "banned_wall_stations": len(denylist["banned_wall_stations"]),
            "missing_denylist_specs": denylist["missing_specs"],
            "threshold_enforcement_all_pass": validation["threshold_enforcement"]["all_pass"],
            "known_flagged_exposed": validation["accepted_summary"]["known_flagged_exposed"],
            "zero_p1_coverage_pass": validation["accepted_summary"]["zero_p1_coverage_pass"],
            "accepted_after_gates_and_denylist": validation["accepted_summary"]["accepted_after_gates_and_denylist"],
            "accepted_street_front": validation["accepted_summary"]["street_front_accepted"],
            "accepted_non_street_front": validation["accepted_summary"]["non_street_front_accepted"],
            "positive_rows_passed": next(c["pass_count"] for c in validation["cohort_results"] if c["cohort"] == "positive_storefront_rows"),
            "positive_rows_total": len(set(QA8_POSITIVE_TILE_INDICES)),
        },
        "validation": validation,
        "qa8_metric_spot_checks": spot_checks,
        "denylist": denylist_doc,
        "denylist_evidence": {
            "banned_walls": denylist["banned_walls"],
            "banned_wall_stations": denylist["banned_wall_stations"],
            "missing_specs": denylist["missing_specs"],
        },
        "recommended_gates": recommended_gates,
        "flagged_tile_map": flagged_tile_map,
        "tiles": all_tile_rows,
    }

    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    denylist_path.write_text(json.dumps(denylist_doc, ensure_ascii=False, indent=2), encoding="utf-8")
    return report


def _print_summary(report: dict[str, Any]) -> None:
    s = report["summary"]
    print(
        f"[W9 wave3] decoded {s['tiles_decoded']} tiles from {report['inputs']['atlases']['count']} atlases; "
        f"mapped {s['flagged_tiles_mapped']} flagged tiles, "
        f"{s['banned_walls']} banned_walls, {s['banned_wall_stations']} banned_wall_stations"
    )
    v = report["validation"]
    print(f"[W9 wave3] required-threshold enforcement all_pass={s['threshold_enforcement_all_pass']}")
    for c in v["threshold_enforcement"]["checks"]:
        print(f"   {c['condition']}: {c['rejected_by_gate']}/{c['matching_tiles']} rejected, escaped={c['escaped']}")
    for c in v["cohort_results"]:
        if c["cohort"] == "positive_storefront_rows":
            print(f"   positive rows: {c['pass_count']}/{c['total']} PASS; failures={[f['tile_index'] for f in c['failures']]}")
        else:
            print(f"   {c['cohort']}: total={c['total']} gate_rejected={c['rejected_by_gates']} denylisted={c['denylisted']} escaped={c['escaped']}")
    ns = v["non_street_front_strict_bar"]
    print(f"[W9 wave3] non-street-front strict bar: accepted {ns['accepted_after_gates']}/{ns['total_non_street_front']} (violations={len(ns['accepted_violating_bar'])})")
    us = v["unflagged_scan"]
    print(f"[W9 wave3] unflagged scan: {us['unflagged_rejected_by_gates']} rejected by gates, {us['unflagged_accepted_by_gates']} accepted")
    a = v["accepted_summary"]
    print(f"[W9 wave3] accepted after gates+denylist: {a['accepted_after_gates_and_denylist']}/{a['tiles_total']} "
          f"(street-front {a['street_front_accepted']}/{a['street_front_total']}); known_flagged_exposed={a['known_flagged_exposed']}")
    if v["positive_conflicts"]:
        print(f"[W9 wave3] positive-list conflicts (explicit gate rules vs QA-8 citations): {len(v['positive_conflicts'])}")
        for f in v["positive_conflicts"]:
            print(f"   tile {f['tile_index']} {f['fid']} e{f['edgeIndex']} sf={f['isStreetFront']} score={f['score']}: {f['reasons']}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Wave-3 447-tile defect mapping & quality-gate calibration")
    parser.add_argument("--report", type=Path, default=DEFAULT_REPORT_PATH)
    parser.add_argument("--denylist", type=Path, default=DEFAULT_DENYLIST_PATH)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)
    report = run(report_path=args.report, denylist_path=args.denylist)
    if not args.quiet:
        _print_summary(report)
        print(f"[W9 wave3] report -> {args.report}")
        print(f"[W9 wave3] denylist -> {args.denylist}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
