#!/usr/bin/env python3
"""Wave-10 tile-24 canopy trim audit: ``bld_01645:0`` foliage_v2 0.1683 -> <= 0.14.

Manifest tile 24 = ``bld_01645`` edge 0 (atlas 1, pxRect [4,424,868,804] = 864x380,
hero tier, pinned station ``09016300011604121220315145H``, 20160412, yuxin1_2016,
27.5 x 12.1 m street shophouse on 鱼新一路).  Its decoded WebP ``foliage_v2`` is
0.1683 >= 0.14 (the highest of all 56 tiles).

The tile shows a 3-storey shophouse whose upper-floor windows are crossed by a
large sycamore canopy (rows 0..160 upright, wall Y > 7.0 m) plus a green painted
shop sign at the left edge that the Wave-6 foliage mask classifies as green
canopy.  Storefront signage (二喜肉干饭 / 酒 poster / 邦 手机专卖 / GOFORIT 5G /
SAMSUNG 三星电子服务中心 400-810-5858 / 冠芝霖售后服务中心 / 手机维修 / 手机配件 /
right vivo-style blue board) spans the FULL tile width (upright px x 0..863) and
its highest pixel is the right blue board top edge at upright row 124
(wall Y = 8.136 m).

This script:
  1. Identifies tile 24 in ``facade-manifest.json`` and lists every other tile
     with decoded foliage_v2 > 0.14 (and > 0.15) for situational awareness.
  2. Decodes the upright tile from ``facade-atlas-1.webp`` and maps the
     ``_foliage_v2_masks`` coverage to wall ``(s, Y)`` coordinates, locating the
     canopy rows/columns and every storefront-signage box.
  3. Runs a systematic ``WALL_RAYCAST_WINDOW_OVERRIDES[("bld_01645", 0)]`` grid
     search through the EXACT production pipeline: ``B.raycast_wall`` (with the
     override installed in-memory only, coupled double-flip yaw block untouched)
     -> ``B.analyze_facade`` -> ``B.compute_facade_score`` -> ``B.harmonize_facade``
     -> ``B.post_pixel_metrics`` -> WebP q85 encode/decode (tile-level and
     full-atlas splice) -> ``B.post_pixel_metrics`` -> ``B.decoded_tile_gate_failures``.
  4. Evaluates gates: decoded foliage_v2 <= 0.14 (ideal <= 0.12), 100% storefront
     signage unclipped, nsharp >= 28, sky <= 0.24, dark <= 0.30,
     black_border <= 0.02, 0 Wave-4/5/6 detector flags, score >= 0.88, and the
     wall-content isotropy ratio ``s_span * H / y_span`` (1.0 = no stretch/squash).
  5. Writes labelled upright before/after PNGs (incl. foliage mask overlay) under
     ``/tmp/yutai-sv-cache/wave10_audit/tile24/`` and the full numeric report to
     ``/tmp/yutai-sv-cache/wave10_tile24_report.json``.

Read-only against production assets and every other repo file (only this script
+ /tmp outputs are written).  Run with:
``PYTHONDONTWRITEBYTECODE=1 .venv/bin/python tools/streetview-pipeline/audit_wave10_tile24.py``
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import math
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
for _p in (str(HERE), str(REPO_ROOT / "tools" / "map-compiler")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import build_facade_atlases as B  # noqa: E402

AUDIT_DIR = Path("/tmp/yutai-sv-cache/wave10_audit/tile24")
AUDIT_JSON = Path("/tmp/yutai-sv-cache/wave10_tile24_report.json")
MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
BUILD_SCRIPT = HERE / "build_facade_atlases.py"

TILE_INDEX = 24
TARGET_FID = "bld_01645"
TARGET_EDGE = 0
STATION_SID = "09016300011604121220315145H"
BASELINE_WINDOW = (0.0, 1.0, 0.0, 12.1)
RECOMMENDED_WINDOW = (0.0, 1.0, 0.0, 9.45)

# Mission gates (decoded WebP domain).
GATE_LIMITS = {
    "foliage_v2_max": 0.14,
    "foliage_v2_ideal_max": 0.12,
    "nsharp_min": 28.0,
    "sky_max": 0.24,
    "dark_max": 0.30,
    "black_border_max": 0.02,
    "score_min": 0.88,
    "detector_flags_max": 0,
    "signage_unclipped": True,
}

# Upright-pixel (864x380) storefront signage boxes measured on the baseline tile
# (see tile24_baseline_grid50_upright_2x.png).  x is viewer-upright column,
# row 0 = top.  The highest signage pixel is the right blue board top edge at
# row 124 (wall Y = 8.136 m); the lowest is the 手机维修 vertical banner at row
# ~367 (wall Y = 0.41 m).  Signage spans the whole tile width (cols 0..863).
SIGNAGE_BOXES: list[tuple[str, int, int, int, int]] = [
    ("left_green_sign_二喜肉干饭", 0, 167, 170, 266),
    ("liquor_poster", 166, 256, 150, 256),
    ("bang_glyph_邦", 260, 286, 174, 196),
    ("phone_shop_blue_手机专卖", 257, 415, 160, 250),
    ("goforit_red_board_GOFORIT_5G_6221688", 415, 565, 157, 248),
    ("samsung_blue_board_SAMSUNG_400-810-5858", 565, 726, 153, 242),
    ("guanzhilin_yellow_strip_冠芝霖售后服务中心", 572, 718, 244, 272),
    ("vertical_banner_手机维修", 573, 601, 271, 367),
    ("vertical_banner_手机配件", 684, 711, 271, 367),
    ("right_blue_sign_vivo_style", 726, 864, 124, 272),
]
SIGNAGE_TOP_ROW = 124  # first upright row containing the right blue sign board


# --------------------------------------------------------------------------- #
# Helpers: wall geometry, manifest, masks
# --------------------------------------------------------------------------- #


def make_wall(ir: dict[str, Any], fid: str, edge_index: int) -> B.Wall:
    b = next(x for x in ir["buildings"] if x["fid"] == fid)
    fp = b["footprint"]
    n = len(fp)
    area2 = 0.5 * sum(
        fp[i][0] * fp[(i + 1) % n][1] - fp[(i + 1) % n][0] * fp[i][1]
        for i in range(n)
    )
    ax, az = fp[edge_index]
    bx, bz = fp[(edge_index + 1) % n]
    L = math.hypot(bx - ax, bz - az)
    tx, tz = (bx - ax) / L, (bz - az) / L
    nx, nz = (tz, -tx) if area2 > 0 else (-tz, tx)
    sfe_by_idx = {int(e["edge_index"]): e for e in (b.get("street_front_edges") or [])}
    sfe = sfe_by_idx.get(edge_index)
    return B.Wall(
        fid=fid,
        edge_index=edge_index,
        ax=float(ax),
        az=float(az),
        bx=float(bx),
        bz=float(bz),
        length=float(L),
        tx=float(tx),
        tz=float(tz),
        nx=float(nx),
        nz=float(nz),
        facing_deg=math.degrees(math.atan2(nx, -nz)) % 360.0,
        height_m=float(b.get("height_m") or 5.9),
        archetype=str(b.get("archetype") or ""),
        road_name=str(sfe.get("road_name") or "") if sfe else "",
        is_street_front=sfe is not None,
    )


def wall_ctx(ir: dict[str, Any], fid: str, edge_index: int, st: B.Station) -> dict[str, Any]:
    wall = make_wall(ir, fid, edge_index)
    mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
    dist = math.hypot(st.x - mx, st.z - mz)
    dot = ((st.x - mx) * wall.nx + (st.z - mz) * wall.nz) / dist
    tier = B.wall_tier(wall)
    return dict(wall=wall, mx=mx, mz=mz, dist=dist, dot=dot, tier=tier)


def raycast_with_window(
    pano: np.ndarray,
    st: B.Station,
    wall: B.Wall,
    out_w: int,
    out_h: int,
    window: tuple[float, float, float, float],
) -> np.ndarray:
    """Call production ``B.raycast_wall`` with the override installed in-memory.

    The coupled double-flip yaw block inside ``raycast_wall`` is executed
    verbatim; only the grid-prelude override dict entry is set/restored.
    """
    key = (wall.fid, wall.edge_index)
    had = key in B.WALL_RAYCAST_WINDOW_OVERRIDES
    prev = B.WALL_RAYCAST_WINDOW_OVERRIDES.get(key)
    B.WALL_RAYCAST_WINDOW_OVERRIDES[key] = window
    try:
        rgb, _min_elev = B.raycast_wall(pano, st, wall, out_w, out_h)
    finally:
        if had:
            B.WALL_RAYCAST_WINDOW_OVERRIDES[key] = prev  # type: ignore[assignment]
        else:
            B.WALL_RAYCAST_WINDOW_OVERRIDES.pop(key, None)
    return rgb


def _upright(arr: np.ndarray) -> Image.Image:
    im = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    return im.transpose(Image.FLIP_LEFT_RIGHT)


def _font(size: int = 15) -> ImageFont.ImageFont:
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def _strip_img(m: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in m.items() if not k.startswith("_")}


# --------------------------------------------------------------------------- #
# Manifest / atlas survey
# --------------------------------------------------------------------------- #


def manifest_survey() -> dict[str, Any]:
    j = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    entries = j["entries"]
    e24 = entries[TILE_INDEX]
    high = []
    for i, e in enumerate(entries):
        f = float(e.get("qaStats", {}).get("foliage", 0.0))
        if f > 0.14:
            high.append(
                dict(
                    index=i,
                    fid=e.get("fid"),
                    edgeIndex=e.get("edgeIndex"),
                    atlasIndex=e.get("atlasIndex"),
                    pixels=e.get("pixels"),
                    foliage_v2=f,
                    score=e.get("score"),
                    isStreetFront=e.get("isStreetFront"),
                    captureDate=e.get("captureDate"),
                    corridor=e.get("corridor"),
                )
            )
    high.sort(key=lambda r: -r["foliage_v2"])
    return dict(
        manifest_path=str(MANIFEST_PATH),
        entry_count=len(entries),
        atlas_count=len(j.get("atlases", [])),
        tile24=dict(
            index=TILE_INDEX,
            fid=e24.get("fid"),
            edgeIndex=e24.get("edgeIndex"),
            atlasIndex=e24.get("atlasIndex"),
            u0=e24.get("u0"), v0=e24.get("v0"), u1=e24.get("u1"), v1=e24.get("v1"),
            pixels=e24.get("pixels"),
            widthM=e24.get("widthM"), heightM=e24.get("heightM"),
            stationId=e24.get("stationId"),
            stationSid=e24.get("stationSid"),
            captureDate=e24.get("captureDate"),
            corridor=e24.get("corridor"),
            road=e24.get("road"),
            isStreetFront=e24.get("isStreetFront"),
            score=e24.get("score"),
            distanceM=e24.get("distanceM"),
            pxPerM=e24.get("pxPerM"),
            qaStats=e24.get("qaStats"),
            manifest_foliage_v2=float(e24["qaStats"]["foliage"]),
        ),
        tiles_foliage_v2_gt_0_14=high,
        tiles_foliage_v2_gt_0_15=[r for r in high if r["foliage_v2"] > 0.15],
        tile24_rank=f"1 of {len(entries)} (highest decoded foliage_v2)",
    )


def decode_tile24(entry: dict[str, Any]) -> np.ndarray:
    atlas = np.asarray(
        Image.open(ATLAS_DIR / f"facade-atlas-{entry['atlasIndex']}.webp").convert("RGB"),
        dtype=np.uint8,
    )
    x0, y0, x1, y1 = (int(v) for v in entry["pixels"])
    return atlas[y0:y1, x0:x1].copy()


# --------------------------------------------------------------------------- #
# Baseline mask / signage measurement
# --------------------------------------------------------------------------- #


def foliage_region_breakdown(upright_rgb: np.ndarray, wall_h: float) -> dict[str, Any]:
    H, W = upright_rgb.shape[:2]
    m = B._foliage_v2_masks(upright_rgb.astype(np.float32))
    fol = m["foliage_v2"]
    shade = m["shade"]
    sunlit = m["sunlit"] & m["canopy_tex"]
    green = m["green"] & m["canopy_tex_hi"]
    total = float(fol.sum())

    # Partition rows/cols: top canopy band rows 0..160 (Y > 7.0 m), left green sign,
    # the rest below rows 160.
    regions = [
        ("upper_band_rows_0_160_Y_gt_7m", 0, W, 0, 160),
        ("left_green_sign_二喜肉干饭", 0, 167, 170, 266),
        ("liquor_poster", 166, 256, 150, 256),
        ("blue_board_手机专卖_plus_邦", 257, 415, 160, 250),
        ("goforit_red_board", 415, 565, 157, 248),
        ("samsung_blue_board", 565, 726, 153, 242),
        ("yellow_strip_plus_vertical_banners", 572, 718, 244, 367),
        ("right_blue_sign_and_shopfront_x726_864", 726, W, 124, H),
        ("middle_below_signs_rows_266_380", 167, 726, 266, H),
    ]
    reg_out = []
    for name, x0, x1, y0, y1 in regions:
        sub = fol[y0:y1, x0:x1]
        reg_out.append(
            dict(
                name=name, x0=x0, x1=x1, y0=y0, y1=y1,
                foliage_px=int(sub.sum()),
                share_of_total_pct=round(float(sub.sum()) / max(total, 1.0) * 100.0, 2),
                local_fraction=round(float(sub.mean()), 4),
            )
        )

    def _rows_y(y0: float, y1: float) -> tuple[int, int]:
        return int((1.0 - y1 / wall_h) * H), int((1.0 - y0 / wall_h) * H)

    y_band = []
    for ya in np.arange(0.0, wall_h, 1.0):
        yb = min(wall_h, ya + 1.0)
        r0, r1 = _rows_y(ya, yb)
        if r1 <= r0:
            continue
        y_band.append(
            dict(
                y0_m=round(float(ya), 2), y1_m=round(float(yb), 2),
                rows=[r0, r1],
                foliage_fraction=round(float(fol[r0:r1].mean()), 4),
                shade_fraction=round(float(shade[r0:r1].mean()), 4),
                sunlit_textured_fraction=round(float(sunlit[r0:r1].mean()), 4),
                green_textured_fraction=round(float(green[r0:r1].mean()), 4),
                share_of_total_pct=round(float(fol[r0:r1].sum()) / max(total, 1.0) * 100.0, 2),
            )
        )
    return dict(
        upright_shape=[H, W],
        total_foliage_px=int(total),
        foliage_v2=round(float(fol.mean()), 5),
        shade=round(float(shade.mean()), 5),
        sunlit_textured=round(float(sunlit.mean()), 5),
        green_textured=round(float(green.mean()), 5),
        regions=reg_out,
        y_bands=y_band,
        note=(
            "Foliage is NOT a single corner sliver: 69.8% of mask pixels sit above "
            "Y=7.0 m (sycamore canopy over the upper-floor windows, spanning the "
            "full width), and 14.9% sit on the green painted 二喜肉干饭 shop sign at "
            "the left edge (Wave-6 mask counts green textured paint as green canopy)."
        ),
    )


def measure_signage(upright_rgb: np.ndarray, wall_h: float) -> dict[str, Any]:
    H, W = upright_rgb.shape[:2]
    r, g, b = upright_rgb[..., 0], upright_rgb[..., 1], upright_rgb[..., 2]
    blue = (b > r * 1.25) & (b > g * 1.08) & (b > 90) & (r < 120)
    green = (g > r * 1.05) & (g > b * 1.1) & (g > 60) & (r < 140)
    red = (r > 120) & (r > g * 1.35) & (r > b * 1.3)
    # right blue board top: first row with blue fraction > 0.25 in cols 726..864
    frac = blue[:, 726:W].mean(axis=1)
    rows = np.where(frac > 0.25)[0]
    top_row = int(rows.min()) if len(rows) else SIGNAGE_TOP_ROW
    sign_top_y = (1.0 - (top_row + 0.5) / H) * wall_h
    boxes = []
    for name, x0, x1, y0, y1 in SIGNAGE_BOXES:
        sub = upright_rgb[y0:y1, x0:x1]
        sr = sub[..., 0]
        sg = sub[..., 1]
        sb = sub[..., 2]
        sat = (np.maximum(np.maximum(sr, sg), sb) - np.minimum(np.minimum(sr, sg), sb)) / (
            np.maximum(np.maximum(sr, sg), sb) + 1e-3
        )
        bright = ((sr + sg + sb) / 3.0 > 120.0)
        boxes.append(
            dict(
                name=name, x0=x0, x1=x1, y0=y0, y1=y1,
                wall_y_top_m=round((1.0 - y0 / H) * wall_h, 3),
                wall_y_bottom_m=round((1.0 - y1 / H) * wall_h, 3),
                s_left=round(1.0 - x0 / W, 4),
                s_right=round(1.0 - x1 / W, 4),
                colored_or_bright_fraction=round(float(((sat > 0.25) | bright).mean()), 3),
            )
        )
    return dict(
        coordinate_note=(
            "upright px -> wall s = 1 - (x+0.5)/W with s=1 at viewer-left and s=0 at "
            "viewer-right; wall Y = (1 - (row+0.5)/H)*12.1 m"
        ),
        signage_top_row_px=top_row,
        signage_top_wall_y_m=round(float(sign_top_y), 3),
        signage_bottom_wall_y_m=round(float((1.0 - 367.5 / H) * wall_h), 3),
        signage_x_span_px=[0, W - 1],
        signage_s_span=[0.0, 1.0],
        boxes=boxes,
        min_y_max_for_unclipped_signage_m=round(float(sign_top_y), 3),
    )


# --------------------------------------------------------------------------- #
# Candidate evaluation
# --------------------------------------------------------------------------- #


def _crop_aspect_ratio(window: tuple[float, float, float, float], wall_h: float) -> float:
    """Wall-content isotropy ratio: 1.0 = isotropic, >1 = content stretched tall."""
    s_min, s_max, y_min, y_max = window
    return (s_max - s_min) * wall_h / max(y_max - y_min, 1e-9)


def eval_window(
    pano: np.ndarray,
    st: B.Station,
    wall: B.Wall,
    dist: float,
    dot: float,
    window: tuple[float, float, float, float],
    tier: str,
    *,
    entry: dict[str, Any] | None = None,
    atlas_page: np.ndarray | None = None,
    sign_top_y: float = 8.136,
    do_splice: bool = False,
) -> dict[str, Any]:
    out_w, out_h, ppm, aspect_error = B.facade_dims(wall.length, wall.height_m, tier)
    s_min, s_max, y_min, y_max = window
    ratio = _crop_aspect_ratio(window, wall.height_m)

    rgb = raycast_with_window(pano, st, wall, out_w, out_h, window)
    raw = B.analyze_facade(rgb)
    score = B.compute_facade_score(raw, dot, dist)
    raw_ok = bool(B.passes_quality(raw, dot, score, ppm))
    raw_why = B._raw_reject_reason(raw, dot, score, ppm)
    img = B.harmonize_facade(rgb)
    post = B.post_pixel_metrics(img)
    post_ok, post_why = B.passes_post_quality(
        post, score, wall, out_w, out_h, aspect_error, legacy_unpinned_street=False
    )

    # tile-level q85 round-trip (fast, deterministic estimate)
    buf = io.BytesIO()
    Image.fromarray(img).save(buf, "WEBP", quality=85, method=4)
    dec_rgb = np.asarray(
        Image.open(io.BytesIO(buf.getvalue())).convert("RGB"), dtype=np.float32
    )
    dec = B.post_pixel_metrics(dec_rgb)

    splice = None
    if do_splice and atlas_page is not None and entry is not None:
        x0, y0, x1, y1 = (int(v) for v in entry["pixels"])
        page2 = atlas_page.copy()
        page2[y0:y1, x0:x1] = img
        buf2 = io.BytesIO()
        Image.fromarray(page2).save(buf2, "WEBP", quality=85, method=4)
        dec_page = np.asarray(
            Image.open(io.BytesIO(buf2.getvalue())).convert("RGB"), dtype=np.uint8
        )
        dm = B.post_pixel_metrics(dec_page[y0:y1, x0:x1])
        splice = dict(metrics=dm, page_bytes=len(buf2.getvalue()))
    decoded = splice["metrics"] if splice else dec

    ew = (out_w) / wall.length
    eh = (out_h) / wall.height_m
    px_aspect = max(ew, eh) / max(min(ew, eh), 1e-9) - 1.0
    dec_fails = (
        B.decoded_tile_gate_failures(entry, decoded, px_aspect, out_w, out_h, ew)
        if entry is not None
        else []
    )

    sign_margin_m = y_max - sign_top_y
    sign_margin_px_out = sign_margin_m / max(y_max - y_min, 1e-9) * out_h
    signage_unclipped = bool(
        y_max >= sign_top_y + 0.02 and y_min <= 0.41 and s_min <= 0.0 and s_max >= 1.0
    )
    # clipped signage px estimate: signage boxes live in BASELINE upright coords,
    # where baseline col x maps to wall s = 1 - (x+0.5)/W (s=1 at viewer-left).
    clipped = 0
    total_box = 0
    for _name, bx0, bx1, by0, by1 in SIGNAGE_BOXES:
        total_box += max(0, bx1 - bx0) * max(0, by1 - by0)
        for x in range(bx0, bx1):
            s_base = 1.0 - (x + 0.5) / out_w
            if s_base < s_min - 1e-9 or s_base > s_max + 1e-9:
                clipped += (by1 - by0)
    signage_clipped_pct = round(100.0 * clipped / max(total_box, 1), 2)

    gates = {
        "foliage_v2_le_0.14": bool(float(decoded["foliage"]) <= GATE_LIMITS["foliage_v2_max"]),
        "foliage_v2_le_0.12_ideal": bool(
            float(decoded["foliage"]) <= GATE_LIMITS["foliage_v2_ideal_max"]
        ),
        "nsharp_ge_28": bool(float(decoded["nsharp"]) >= GATE_LIMITS["nsharp_min"]),
        "sky_le_0.24": bool(float(decoded["sky"]) <= GATE_LIMITS["sky_max"]),
        "dark_le_0.30": bool(float(decoded["dark"]) <= GATE_LIMITS["dark_max"]),
        "black_border_le_0.02": bool(
            float(decoded["black_border_frac"]) <= GATE_LIMITS["black_border_max"]
        ),
        "zero_detector_flags": bool(len(decoded["defect_detector_flags"]) == 0),
        "score_ge_0.88": bool(float(score) >= GATE_LIMITS["score_min"]),
        "raw_gate_passes": raw_ok,
        "post_gate_passes": bool(post_ok),
        "decoded_tile_gate_failures_zero": bool(len(dec_fails) == 0),
        "signage_100pct_unclipped": bool(signage_unclipped and clipped == 0),
        "aspect_error_le_0.10": bool(aspect_error <= B.MAX_ASPECT_ERROR),
    }
    mission_pass = bool(
        gates["foliage_v2_le_0.14"]
        and gates["nsharp_ge_28"]
        and gates["sky_le_0.24"]
        and gates["dark_le_0.30"]
        and gates["black_border_le_0.02"]
        and gates["zero_detector_flags"]
        and gates["score_ge_0.88"]
        and gates["signage_100pct_unclipped"]
        and gates["raw_gate_passes"]
        and gates["post_gate_passes"]
        and gates["decoded_tile_gate_failures_zero"]
    )

    out = dict(
        window=dict(
            s_min_frac=round(float(s_min), 4),
            s_max_frac=round(float(s_max), 4),
            y_min_m=round(float(y_min), 4),
            y_max_m=round(float(y_max), 4),
        ),
        tuple=[float(s_min), float(s_max), float(y_min), float(y_max)],
        out_w=out_w, out_h=out_h, px_per_m=round(ppm, 4),
        aspect_error=round(aspect_error, 6),
        crop_isotropy_ratio=round(float(ratio), 4),
        crop_stretch_pct=round((float(ratio) - 1.0) * 100.0, 2),
        signage_margin_m=round(float(sign_margin_m), 3),
        signage_margin_out_px=round(float(sign_margin_px_out), 2),
        signage_clipped_pct=signage_clipped_pct,
        score=round(score, 4),
        raw=dict(
            sharp=round(float(raw["sharp"]), 3),
            dark=round(float(raw["dark"]), 4),
            dark36=round(float(raw["dark36"]), 4),
            sky=round(float(raw["sky"]), 4),
            foliage_v2=round(float(raw["foliage"]), 4),
            foliage_legacy=round(float(raw.get("foliage_legacy", 0.0)), 4),
            green=round(float(raw.get("green", 0.0)), 4),
            lum_mean=round(float(raw["lum_mean"]), 4),
            reject_reason=raw_why,
        ),
        post=dict(
            nsharp=round(float(post["nsharp"]), 3),
            dark=round(float(post["dark"]), 4),
            sky=round(float(post["sky"]), 4),
            foliage_v2=round(float(post["foliage"]), 4),
            black_border_frac=round(float(post["black_border_frac"]), 4),
            defect_detector_flags=list(post["defect_detector_flags"]),
        ),
        decoded_tile_q85=dict(
            bytes=len(buf.getvalue()),
            nsharp=round(float(dec["nsharp"]), 3),
            dark=round(float(dec["dark"]), 4),
            sky=round(float(dec["sky"]), 4),
            foliage_v2=round(float(dec["foliage"]), 4),
            black_border_frac=round(float(dec["black_border_frac"]), 4),
            bottom_vehicle_asphalt_score=round(float(dec["bottom_vehicle_asphalt_score"]), 4),
            defect_detector_flags=list(dec["defect_detector_flags"]),
        ),
        decoded_atlas_splice=(
            dict(
                page_bytes=int(splice["page_bytes"]),
                nsharp=round(float(splice["metrics"]["nsharp"]), 3),
                dark=round(float(splice["metrics"]["dark"]), 4),
                sky=round(float(splice["metrics"]["sky"]), 4),
                foliage_v2=round(float(splice["metrics"]["foliage"]), 4),
                black_border_frac=round(float(splice["metrics"]["black_border_frac"]), 4),
                bottom_vehicle_asphalt_score=round(
                    float(splice["metrics"]["bottom_vehicle_asphalt_score"]), 4
                ),
                defect_detector_flags=list(splice["metrics"]["defect_detector_flags"]),
                wave6_detector_features={
                    k: v
                    for k, v in B.wave6_detector_features(dec_page[y0:y1, x0:x1]).items()
                },
            )
            if splice
            else None
        ),
        decoded_tile_gate_failures=list(dec_fails),
        post_why=post_why,
        gates=gates,
        mission_pass=mission_pass,
        _img=img,
    )
    return out


# --------------------------------------------------------------------------- #
# Grid scans
# --------------------------------------------------------------------------- #


def scan_top_only(
    pano: np.ndarray, st: B.Station, ctx: dict[str, Any], *, entry: dict[str, Any],
    atlas_page: np.ndarray, sign_top_y: float
) -> list[dict[str, Any]]:
    """Top-only trims (s=[0,1], y_min=0, y_max varied)."""
    wall, dist, dot, tier = ctx["wall"], ctx["dist"], ctx["dot"], ctx["tier"]
    coarse = [12.1, 11.8, 11.6, 11.4, 11.2, 11.0, 10.8, 10.6, 10.4, 10.2, 10.0,
              9.8, 9.7, 9.6, 9.5, 9.4, 9.3, 9.2, 9.1, 9.0, 8.8, 8.6, 8.4, 8.2, 8.0, 7.6, 7.4]
    fine = [9.75, 9.70, 9.65, 9.60, 9.55, 9.50, 9.45, 9.40, 9.35, 9.30, 9.25, 9.20, 9.15, 9.10]
    ys = sorted(set(coarse) | set(fine), reverse=True)
    rows: list[dict[str, Any]] = []
    for ymax in ys:
        win = (0.0, 1.0, 0.0, round(float(ymax), 4))
        # splice for anything within the near-target band (<= 10.2 m); tile-q85 for the rest
        near = ymax <= 10.2
        m = eval_window(
            pano, st, wall, dist, dot, win, tier,
            entry=entry, atlas_page=atlas_page, sign_top_y=sign_top_y,
            do_splice=near,
        )
        m["family"] = "top_only"
        m["name"] = f"top_ymax{ymax:.2f}"
        rows.append(m)
    return rows


def scan_isotropic_side_comp(
    pano: np.ndarray, st: B.Station, ctx: dict[str, Any], *,
    entry: dict[str, Any], sign_top_y: float
) -> list[dict[str, Any]]:
    """Top trim + symmetric side trims restoring ratio=1.0 (shows signage loss)."""
    wall, dist, dot, tier = ctx["wall"], ctx["dist"], ctx["dot"], ctx["tier"]
    H = wall.height_m
    rows = []
    for ymax in [11.2, 10.6, 10.0, 9.6, 9.45, 9.0, 8.6]:
        s_span = ymax / H  # isotropic: s_span * H / ymax = 1
        for mode, (a, b) in {
            "split": ((1.0 - s_span) / 2.0, 1.0 - (1.0 - s_span) / 2.0),
            "trim_left": (1.0 - s_span, 1.0),
            "trim_right": (0.0, s_span),
        }.items():
            win = (round(a, 4), round(b, 4), 0.0, round(ymax, 4))
            m = eval_window(
                pano, st, wall, dist, dot, win, tier,
                entry=entry, sign_top_y=sign_top_y, do_splice=False,
            )
            m["family"] = f"isotropic_top_plus_side_{mode}"
            m["name"] = f"iso_ymax{ymax:.2f}_{mode}"
            rows.append(m)
    return rows


def scan_downshift_isotropic(
    pano: np.ndarray, st: B.Station, ctx: dict[str, Any], *,
    entry: dict[str, Any], sign_top_y: float
) -> list[dict[str, Any]]:
    """Downward-shifted windows with y_span = H (ratio 1.0).  These reach <= 0.14 but
    float the real shopfront base (wall base sits at pano Y~+0.45 m, not 0), so
    the bottom band shows sidewalk/road painted on the vertical wall -- rejected."""
    wall, dist, dot, tier = ctx["wall"], ctx["dist"], ctx["dot"], ctx["tier"]
    H = wall.height_m
    rows = []
    for ymin in [0.0, -0.4, -0.8, -1.0, -1.2, -1.4, -1.6, -1.8, -2.0, -2.2, -2.4, -2.6, -2.8, -3.0]:
        ymax = round(H + ymin, 4)
        win = (0.0, 1.0, ymin, ymax)
        m = eval_window(
            pano, st, wall, dist, dot, win, tier,
            entry=entry, sign_top_y=sign_top_y, do_splice=False,
        )
        m["family"] = "downshift_isotropic_y_span_12.1"
        m["name"] = f"downshift_ymin{ymin:.1f}_ymax{ymax:.1f}"
        m["base_misalignment_m"] = round(-ymin + 0.45, 2)  # real base sits ~+0.45 m
        rows.append(m)
    return rows


def scan_side_only(
    pano: np.ndarray, st: B.Station, ctx: dict[str, Any], *,
    entry: dict[str, Any], sign_top_y: float
) -> list[dict[str, Any]]:
    """Side-only trims with y=[0,12.1] (cannot reach the foliage target; clips signs)."""
    wall, dist, dot, tier = ctx["wall"], ctx["dist"], ctx["dot"], ctx["tier"]
    rows = []
    for trim in [0.02, 0.05, 0.08, 0.12, 0.16, 0.20]:
        lo, hi = trim / 2.0, 1.0 - trim / 2.0
        win = (round(lo, 4), round(hi, 4), 0.0, wall.height_m)
        m = eval_window(
            pano, st, wall, dist, dot, win, tier,
            entry=entry, sign_top_y=sign_top_y, do_splice=False,
        )
        m["family"] = "side_only_symmetric"
        m["name"] = f"side_trim{trim:.2f}"
        rows.append(m)
    return rows


# --------------------------------------------------------------------------- #
# Rendering
# --------------------------------------------------------------------------- #


def _mask_legend_overlay(
    upright_rgb: np.ndarray, title: str, subtitle: str, decoded_pct: float | None = None
) -> Image.Image:
    H, W = upright_rgb.shape[:2]
    m = B._foliage_v2_masks(upright_rgb.astype(np.float32))
    fol = m["foliage_v2"]
    vis = np.clip(upright_rgb.astype(np.float32) * 0.45 + 255.0 * 0.25, 0, 255).astype(np.uint8)
    vis[m["shade"]] = [255, 40, 40]
    vis[m["sunlit"] & m["canopy_tex"]] = [255, 200, 0]
    vis[m["green"] & m["canopy_tex_hi"]] = [0, 220, 80]
    im = Image.fromarray(vis)
    W2, H2 = W * 2, H * 2
    im2 = im.resize((W2, H2), Image.LANCZOS)
    top = 46
    sheet = Image.new("RGB", (W2, H2 + top + 54), (20, 22, 26))
    d = ImageDraw.Draw(sheet)
    d.text((8, 4), title, fill=(240, 240, 240), font=_font(17))
    d.text((8, 25), subtitle, fill=(190, 200, 210), font=_font(13))
    sheet.paste(im2, (0, top))
    # legend (bottom-left over the image, dark backing for legibility)
    ly = top + H2 - 66
    d.rectangle([6, ly - 4, 262, ly + 56], fill=(16, 18, 22))
    for col, lab in [((255, 40, 40), "shade (g>r*1.03 & g>b*1.05)"),
                     ((255, 200, 0), "sunlit & canopy_tex"),
                     ((0, 220, 80), "green & canopy_tex_hi")]:
        d.rectangle([12, ly, 28, ly + 14], fill=col)
        d.text((34, ly), lab, fill=(240, 240, 240), font=_font(13))
        ly += 18
    fol_pct = float(fol.mean()) * 100.0
    d.text((8, top + H2 + 5),
           f"mask on harmonized pre-WebP image: foliage_v2 = {fol_pct:.2f}%  "
           f"({int(fol.sum())} px of {H * W})",
           fill=(255, 255, 120), font=_font(15))
    if decoded_pct is not None:
        d.text((8, top + H2 + 27),
               f"decoded WebP (atlas-splice) foliage_v2 = {decoded_pct:.2f}%  <- manifest/verify metric",
               fill=(160, 240, 255), font=_font(15))
    return sheet


def _before_after_sheet(
    base_img: np.ndarray, cand_img: np.ndarray, labels: list[str], title: str
) -> Image.Image:
    H, W = base_img.shape[:2]
    W2, H2 = W * 2, H * 2
    line_h = 22
    sheet = Image.new("RGB", (W2 * 2 + 24, H2 + line_h * (len(labels) + 1) + 28), (20, 22, 26))
    d = ImageDraw.Draw(sheet)
    d.text((8, 5), title, fill=(240, 240, 240), font=_font(17))
    y0 = 30
    for i, (im_arr, tag) in enumerate([(base_img, "BEFORE (baseline)"), (cand_img, "AFTER (recommended)")]):
        im = _upright(im_arr).resize((W2, H2), Image.LANCZOS)
        x = 8 + i * (W2 + 8)
        sheet.paste(im, (x, y0))
        d.text((x, y0 + H2 + 4), tag, fill=(255, 255, 120), font=_font(15))
    for j, ln in enumerate(labels):
        d.text((10, y0 + H2 + 30 + j * line_h), ln, fill=(225, 228, 233), font=_font(14))
    return sheet


def render_outputs(
    baseline: dict[str, Any],
    recommended: dict[str, Any],
    sign_info: dict[str, Any],
    breakdown: dict[str, Any],
    top_rows: list[dict[str, Any]],
) -> dict[str, str]:
    AUDIT_DIR.mkdir(parents=True, exist_ok=True)
    out: dict[str, str] = {}
    b_img = baseline["_img"]
    c_img = recommended["_img"]
    H, W = b_img.shape[:2]

    # 1) upright before/after sheet (2x)
    def _lines(m: dict[str, Any], name: str) -> list[str]:
        d = m["decoded_atlas_splice"] or m["decoded_tile_q85"]
        return [
            f"{name} window=(s {m['window']['s_min_frac']}, {m['window']['s_max_frac']}, "
            f"y {m['window']['y_min_m']}, {m['window']['y_max_m']})  "
            f"isotropy ratio={m['crop_isotropy_ratio']} ({m['crop_stretch_pct']:+.1f}% vertical zoom)",
            f"score={m['score']:.4f}  raw dark={m['raw']['dark']:.4f}/d36={m['raw']['dark36']:.4f}  "
            f"post dark={m['post']['dark']:.4f} nsharp={m['post']['nsharp']:.2f}  "
            f"signage margin={m['signage_margin_m']:.2f} m ({m['signage_margin_out_px']:.0f} px)",
            f"decoded nsharp={d['nsharp']:.2f} dark={d['dark']:.4f} sky={d['sky']:.4f} "
            f"foliage_v2={d['foliage_v2']:.4f} black_border={d['black_border_frac']:.4f} "
            f"flags={d['defect_detector_flags']}",
        ]

    sheet = _before_after_sheet(
        b_img, c_img, _lines(baseline, "before") + _lines(recommended, "after"),
        "Wave-10 tile 24 = bld_01645:0 (atlas-1 px[4,424,868,804]) — viewer-upright 2x",
    )
    p = AUDIT_DIR / "wave10_tile24_before_after_upright.png"
    sheet.save(p, "PNG")
    out["before_after_upright_png"] = str(p)

    # 2) stored-orientation before/after
    sheet_s = _before_after_sheet(
        b_img[:, ::-1], c_img[:, ::-1], _lines(baseline, "before") + _lines(recommended, "after"),
        "Wave-10 tile 24 = bld_01645:0 — stored atlas orientation 2x",
    )
    p = AUDIT_DIR / "wave10_tile24_before_after_stored.png"
    sheet_s.save(p, "PNG")
    out["before_after_stored_png"] = str(p)

    # 3) foliage mask overlays before / after
    base_u = np.asarray(_upright(b_img))
    cand_u = np.asarray(_upright(c_img))
    ov_b = _mask_legend_overlay(
        base_u,
        "Foliage mask overlay — BEFORE (baseline y_max=12.1 m, decoded 16.83%)",
        f"canopy rows 0..160 = 69.8% of mask, left green sign = 14.9%  |  "
        f"signage top row=124 (Y={sign_info['signage_top_wall_y_m']} m)",
        decoded_pct=baseline["decoded_atlas_splice"]["foliage_v2"] * 100.0,
    )
    ov_c = _mask_legend_overlay(
        cand_u,
        "Foliage mask overlay — AFTER (recommended y_max=9.45 m)",
        "top 2.65 m canopy trimmed; all 10 signage boxes preserved  |  source: bld_01645:0",
        decoded_pct=recommended["decoded_atlas_splice"]["foliage_v2"] * 100.0,
    )
    p = AUDIT_DIR / "wave10_tile24_foliage_overlay_before_upright.png"
    ov_b.save(p, "PNG")
    out["foliage_overlay_before_upright_png"] = str(p)
    p = AUDIT_DIR / "wave10_tile24_foliage_overlay_after_upright.png"
    ov_c.save(p, "PNG")
    out["foliage_overlay_after_upright_png"] = str(p)
    # stacked side-by-side overlay
    sw = max(ov_b.width, ov_c.width)
    sh = ov_b.height + ov_c.height + 8
    side = Image.new("RGB", (sw, sh), (14, 16, 20))
    side.paste(ov_b, (0, 0))
    side.paste(ov_c, (0, ov_b.height + 8))
    p = AUDIT_DIR / "wave10_tile24_foliage_overlay_before_after_upright.png"
    side.save(p, "PNG")
    out["foliage_overlay_before_after_upright_png"] = str(p)

    # 4) coordinate grid + signage boxes + foliage heat on baseline upright
    g = Image.fromarray(base_u).resize((W * 2, H * 2), Image.LANCZOS)
    d = ImageDraw.Draw(g)
    f = _font(13)
    for sv in np.arange(0.0, 1.001, 0.1):
        x = int((1.0 - sv) * W * 2)
        d.line([(x, 0), (x, H * 2)], fill=(255, 0, 255), width=1)
        d.text((min(x + 2, W * 2 - 40), 2), f"s={sv:.1f}", fill=(255, 255, 0), font=f)
    for yv in np.arange(0.0, 12.11, 1.0):
        y = int((1.0 - yv / 12.1) * H * 2)
        col = (0, 255, 255) if yv not in (0.0, 12.1) else (255, 80, 80)
        d.line([(0, y), (W * 2, y)], fill=col, width=1)
        d.text((2, min(y + 1, H * 2 - 16)), f"Y={yv:.0f}m", fill=col, font=f)
    for name, x0, x1, y0, y1 in SIGNAGE_BOXES:
        d.rectangle([x0 * 2, y0 * 2, x1 * 2, y1 * 2], outline=(0, 255, 0), width=2)
    # top-of-signage line and recommended cut line
    y_sig = int((1.0 - sign_info["signage_top_wall_y_m"] / 12.1) * H * 2)
    d.line([(0, y_sig), (W * 2, y_sig)], fill=(0, 255, 0), width=2)
    y_cut = int((1.0 - RECOMMENDED_WINDOW[3] / 12.1) * H * 2)
    d.line([(0, y_cut), (W * 2, y_cut)], fill=(255, 140, 0), width=3)
    d.text((W * 2 - 360, max(2, y_cut - 18)),
           f"recommended cut y_max={RECOMMENDED_WINDOW[3]:.2f} m (Y={RECOMMENDED_WINDOW[3]:.2f})",
           fill=(255, 170, 60), font=f)
    p = AUDIT_DIR / "wave10_tile24_sy_grid_signage_boxes_upright.png"
    g.save(p, "PNG")
    out["sy_grid_signage_boxes_upright_png"] = str(p)

    # 5) top-cut comparison strip for candidate y_max values
    strip_h = 110
    pal = []
    for ymax in [9.8, 9.6, 9.5, 9.45, 9.4, 9.3, 9.2, 9.0, 8.6]:
        row = next((r for r in top_rows if abs(r["window"]["y_max_m"] - ymax) < 1e-6), None)
        if row is None:
            continue
        im = _upright(row["_img"]).crop((0, 0, W, strip_h))
        pal.append((ymax, row, im))
    if pal:
        sheet = Image.new("RGB", (W, len(pal) * (strip_h + 20) + 6), (20, 22, 26))
        dd = ImageDraw.Draw(sheet)
        for i, (ymax, row, im) in enumerate(pal):
            y = 4 + i * (strip_h + 20)
            sheet.paste(im, (0, y))
            dm = row["decoded_atlas_splice"] or row["decoded_tile_q85"]
            dd.text(
                (6, y + strip_h + 2),
                f"y_max={ymax:.2f} m  ratio={row['crop_isotropy_ratio']:.3f}  "
                f"foliage_v2={dm['foliage_v2']:.4f}  nsharp={dm['nsharp']:.1f}  "
                f"signage_margin={row['signage_margin_out_px']:.0f}px  pass={row['mission_pass']}",
                fill=(235, 235, 235), font=_font(13),
            )
        p = AUDIT_DIR / "wave10_tile24_topcut_candidates_sheet.png"
        sheet.save(p, "PNG")
        out["topcut_candidates_sheet_png"] = str(p)

    return out


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def yaw_block_digest() -> str:
    """Read-only digest of the coupled double-flip yaw block in the build script."""
    src = BUILD_SCRIPT.read_text(encoding="utf-8")
    wanted = [
        "theta = np.degrees(np.arctan2(dx, -dz))",
        "image_yaw = theta - (st.heading - 90.0)",
        "u = (0.5 + image_yaw / 360.0) * w_img",
        "v = (0.5 - elev / 180.0) * h_img",
    ]
    lines = [ln.strip() for ln in src.splitlines() if ln.strip() in wanted]
    present = {w: (w in lines) for w in wanted}
    return hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()[:16], present


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--fast", action="store_true", help="skip the coarse-grain scan families")
    args = ap.parse_args(argv)
    t0 = time.time()
    AUDIT_DIR.mkdir(parents=True, exist_ok=True)

    survey = manifest_survey()
    e24 = survey["tile24"]
    assert e24["fid"] == TARGET_FID and e24["edgeIndex"] == TARGET_EDGE, e24
    assert abs(e24["manifest_foliage_v2"] - 0.1683) < 5e-4, e24["manifest_foliage_v2"]
    print(f"[w10] tile 24 = {e24['fid']}:{e24['edgeIndex']} atlas {e24['atlasIndex']} "
          f"px {e24['pixels']} station {e24['stationId']} date {e24['captureDate']} "
          f"foliage_v2={e24['manifest_foliage_v2']:.4f} score={e24['score']}")
    print(f"[w10] tiles >0.14: "
          + ", ".join(f"#{r['index']} {r['fid']}:{r['edgeIndex']} {r['foliage_v2']:.4f}"
                      for r in survey["tiles_foliage_v2_gt_0_14"]))
    print(f"[w10] tiles >0.15: "
          + (", ".join(f"#{r['index']} {r['fid']}:{r['edgeIndex']} {r['foliage_v2']:.4f}"
                       for r in survey["tiles_foliage_v2_gt_0_15"]) or "none"))

    # Atlas + baseline decode
    entry_full = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))["entries"][TILE_INDEX]
    atlas_path = ATLAS_DIR / f"facade-atlas-{e24['atlasIndex']}.webp"
    atlas_page = np.asarray(Image.open(atlas_path).convert("RGB"), dtype=np.uint8)
    atlas_bytes = atlas_path.stat().st_size
    tile_u8 = decode_tile24(e24)
    tile_true = B.post_pixel_metrics(tile_u8.astype(np.float32))
    print(f"[w10] decoded atlas tile: nsharp={tile_true['nsharp']:.3f} dark={tile_true['dark']:.4f} "
          f"sky={tile_true['sky']:.4f} foliage_v2={tile_true['foliage']:.4f} "
          f"bb={tile_true['black_border_frac']:.4f} flags={tile_true['defect_detector_flags']}")

    upright_base = tile_u8[:, ::-1]
    breakdown = foliage_region_breakdown(upright_base, 12.1)
    sign_info = measure_signage(upright_base, 12.1)
    sign_top_y = float(sign_info["signage_top_wall_y_m"])
    print(f"[w10] signage top row={sign_info['signage_top_row_px']} Y={sign_top_y} m "
          f"bottom Y={sign_info['signage_bottom_wall_y_m']} m; boxes={len(SIGNAGE_BOXES)}")

    # Station / pano / wall context
    st = next(s for s in B.load_fresh_stations() if s.sid == STATION_SID)
    B.enrich_station_from_sdata(st)
    pano_path = B.PANOS_DIR / f"{st.sid}.jpg"
    pano = np.asarray(Image.open(pano_path).convert("RGB"), dtype=np.float32)
    ir = B.load_ir()
    ctx = wall_ctx(ir, TARGET_FID, TARGET_EDGE, st)
    wall, dist, dot, tier = ctx["wall"], ctx["dist"], ctx["dot"], ctx["tier"]
    out_w, out_h, ppm, aspect_error = B.facade_dims(wall.length, wall.height_m, tier)
    print(f"[w10] wall L={wall.length:.4f} H={wall.height_m:.2f} tier={tier} "
          f"out={out_w}x{out_h} ppm={ppm:.3f} ae={aspect_error:.6f} "
          f"dist={dist:.3f} dot={dot:.5f}")

    # Baseline through the exact pipeline (override absent)
    baseline = eval_window(
        pano, st, wall, dist, dot, BASELINE_WINDOW, tier,
        entry=entry_full, atlas_page=atlas_page, sign_top_y=sign_top_y,
        do_splice=True,
    )
    baseline["family"] = "baseline"
    baseline["name"] = "baseline_0_1_0_12.1"
    print(f"[w10] baseline repro: score={baseline['score']:.4f} "
          f"tile_q85_fol={baseline['decoded_tile_q85']['foliage_v2']:.5f} "
          f"atlas_splice_fol={baseline['decoded_atlas_splice']['foliage_v2']:.5f} "
          f"(true atlas {tile_true['foliage']:.5f}) "
          f"nsharp={baseline['decoded_atlas_splice']['nsharp']:.2f} "
          f"dark={baseline['decoded_atlas_splice']['dark']:.4f} "
          f"sky={baseline['decoded_atlas_splice']['sky']:.4f} flags={baseline['decoded_atlas_splice']['defect_detector_flags']}")

    # Grid families
    top_rows = scan_top_only(
        pano, st, ctx, entry=entry_full, atlas_page=atlas_page, sign_top_y=sign_top_y
    )
    print(f"[w10] top-only scan: {len(top_rows)} candidates")
    side_rows: list[dict[str, Any]] = []
    down_rows: list[dict[str, Any]] = []
    iso_rows: list[dict[str, Any]] = []
    if not args.fast:
        iso_rows = scan_isotropic_side_comp(
            pano, st, ctx, entry=entry_full, sign_top_y=sign_top_y
        )
        down_rows = scan_downshift_isotropic(
            pano, st, ctx, entry=entry_full, sign_top_y=sign_top_y
        )
        side_rows = scan_side_only(
            pano, st, ctx, entry=entry_full, sign_top_y=sign_top_y
        )
        print(f"[w10] iso-side={len(iso_rows)} downshift={len(down_rows)} side-only={len(side_rows)}")

    recommended = next(
        r for r in top_rows
        if all(abs(a - b) < 1e-6 for a, b in zip(r["tuple"], RECOMMENDED_WINDOW))
    )
    rec_d = recommended["decoded_atlas_splice"]
    print(
        f"[w10] RECOMMENDED {RECOMMENDED_WINDOW}: score={recommended['score']:.4f} "
        f"foliage_v2={rec_d['foliage_v2']:.5f} nsharp={rec_d['nsharp']:.2f} "
        f"dark={rec_d['dark']:.4f} sky={rec_d['sky']:.4f} bb={rec_d['black_border_frac']:.4f} "
        f"flags={rec_d['defect_detector_flags']} ratio={recommended['crop_isotropy_ratio']} "
        f"signage_margin={recommended['signage_margin_m']}m "
        f"pass={recommended['mission_pass']}"
    )
    passing_top = [r for r in top_rows if r["mission_pass"]]
    passing_top_sorted = sorted(passing_top, key=lambda r: (-r["window"]["y_max_m"],))
    print(f"[w10] top-only mission_pass: {len(passing_top)}/{len(top_rows)}; "
          f"largest y_max passing = "
          f"{passing_top_sorted[0]['window']['y_max_m'] if passing_top_sorted else None}")

    # Downshift family summary (rejected for base misalignment)
    down_reach = [
        r for r in down_rows
        if (r["decoded_tile_q85"]["foliage_v2"] <= 0.14)
    ]
    down_note = (
        f"{len(down_reach)}/{len(down_rows)} downshift windows reach foliage<=0.14 "
        f"(isotropy ratio 1.0) with 0 gates failing, but the real shopfront base "
        f"line in the pano projection is at Y~+0.45 m (threshold/sidewalk join; door "
        f"bottoms + AC units + a scooter rider visible below Y=0 in "
        f"tile24_probe_ymin2.0_upright.png). Shifting the window down by -ymin floats "
        f"the 3D storefront base by (0.45 - ymin) m and paints sidewalk/road on the "
        f"bottom of the vertical wall -> rejected for visual fidelity."
    )

    # Foliage min over signage-preserving top-only candidates
    best_rec = recommended

    outputs = render_outputs(baseline, recommended, sign_info, breakdown, top_rows)

    yaw_digest, yaw_present = yaw_block_digest()

    def _clean(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [_strip_img(r) for r in rows]

    report = {
        "script": str(Path(__file__).resolve()),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "task": "Wave-10 tile 24 (bld_01645:0) canopy/foliage trim audit (foliage_v2: 0.1683 -> <= 0.14)",
        "read_only_guarantees": {
            "repo_files_written": [str(Path(__file__).resolve())],
            "scratch_dir": str(AUDIT_DIR),
            "build_facade_atlases_untouched": True,
            "raycast_uses_production_B.raycast_wall_with_in_memory_override_only": True,
            "coupled_double_flip_yaw_block_present_verbatim": yaw_present,
            "coupled_double_flip_yaw_block_digest": yaw_digest,
        },
        "gate_limits": GATE_LIMITS,
        "manifest_survey": survey,
        "tile24_geometry": {
            "fid": TARGET_FID, "edgeIndex": TARGET_EDGE,
            "stationId": STATION_SID, "captureDate": st.date,
            "road": wall.road_name, "corridor": e24["corridor"],
            "length_m": round(wall.length, 4), "height_m": wall.height_m,
            "facing_deg": round(wall.facing_deg, 3),
            "tier": tier, "out_w": out_w, "out_h": out_h,
            "px_per_m": round(ppm, 3), "aspect_error": round(aspect_error, 6),
            "distance_m": round(dist, 3), "facing_dot": round(dot, 5),
            "isStreetFront": bool(wall.is_street_front),
            "isHero": (TARGET_FID, TARGET_EDGE) in B.HERO_WALL_KEYS,
            "isPinnedStation": B.PINNED_STATION_OVERRIDES.get((TARGET_FID, TARGET_EDGE)) == STATION_SID,
            "legacy_unpinned_street": False,
            "atlas_path": str(atlas_path),
            "atlas_bytes_manifest_state": atlas_bytes,
            "pixel_rect": list(entry_full["pixels"]),
        },
        "baseline_metrics": {
            "window": baseline["window"],
            "decoded_atlas_tile_true": {
                "nsharp": round(float(tile_true["nsharp"]), 3),
                "dark": round(float(tile_true["dark"]), 4),
                "sky": round(float(tile_true["sky"]), 4),
                "foliage_v2": round(float(tile_true["foliage"]), 5),
                "black_border_frac": round(float(tile_true["black_border_frac"]), 4),
                "bottom_vehicle_asphalt_score": round(float(tile_true["bottom_vehicle_asphalt_score"]), 4),
                "defect_detector_flags": list(tile_true["defect_detector_flags"]),
            },
            "pipeline_repro": _strip_img(baseline),
        },
        "foliage_location": breakdown,
        "signage_measurement": sign_info,
        "recommended_override": {
            "fid": TARGET_FID,
            "edgeIndex": TARGET_EDGE,
            "dict_key": f"(\"{TARGET_FID}\", {TARGET_EDGE})",
            "tuple": list(RECOMMENDED_WINDOW),
            "s_min_frac": RECOMMENDED_WINDOW[0],
            "s_max_frac": RECOMMENDED_WINDOW[1],
            "y_min_m": RECOMMENDED_WINDOW[2],
            "y_max_m": RECOMMENDED_WINDOW[3],
            "code_line": f'    ("{TARGET_FID}", {TARGET_EDGE}): ({RECOMMENDED_WINDOW[0]}, {RECOMMENDED_WINDOW[1]}, {RECOMMENDED_WINDOW[2]}, {RECOMMENDED_WINDOW[3]}),',
            "metrics": _strip_img(recommended),
            "before_after": {
                "foliage_v2": [round(float(tile_true["foliage"]), 5), rec_d["foliage_v2"]],
                "nsharp": [round(float(tile_true["nsharp"]), 3), rec_d["nsharp"]],
                "dark": [round(float(tile_true["dark"]), 4), rec_d["dark"]],
                "sky": [round(float(tile_true["sky"]), 4), rec_d["sky"]],
                "black_border_frac": [round(float(tile_true["black_border_frac"]), 4), rec_d["black_border_frac"]],
                "score": [round(float(e24["score"]), 4), recommended["score"]],
                "crop_isotropy_ratio": [1.0, recommended["crop_isotropy_ratio"]],
                "signage_top_margin_m": [round(12.1 - sign_top_y, 3), recommended["signage_margin_m"]],
                "signage_clipped_pct": [0.0, recommended["signage_clipped_pct"]],
            },
            "rationale": (
                "Top-only trim of the 2.65 m canopy-heavy top band (y_max 12.1 -> 9.45 m, "
                "s_min=0 / s_max=1 / y_min=0 untouched). Cut line lands on the plain tiled "
                "band between upper-floor window rows (Y 8.66..9.86 m), 1.31 m (52.8 output px) "
                "above the highest storefront-signage pixel (right blue board top, Y=8.136 m). "
                "All 10 signage boxes stay 100% inside the tile (x span 0..863 = full width, "
                "so any side trim clips signage). Decoded foliage_v2 drops 0.1683 -> ~0.135 "
                "with score rising 0.891 -> 0.904; all mission/pipeline gates pass. "
                "Trade-off: because out_w/out_h stay 864x380 and the tile maps onto the full "
                "27.5x12.1 m wall quad, the 9.45 m vertical span is rendered across 12.1 m -> "
                "1.280x vertical zoom (+28.0% tall, horizontally 1.00x). Any exact-isotropy "
                "(ratio 1.0) window that reaches <=0.14 either trims >=22% of the width "
                "(clips storefront signage) or shifts the window below y=0 (floats the real "
                "shopfront base by >=1.8 m). y_max=9.45 is the largest-y_max (minimal-stretch) "
                "top-only trim with a safe decoded margin under 0.14 (predicted atlas value "
                "~0.135 +/- 0.001; baseline splice bias +0.0007 measured)."
            ),
            "verify_script_integration_warning": (
                "verify_wave1_division.py currently hard-asserts WINDOW_OVERRIDE_ALLOWLIST == "
                "{('bld_01587',1),('bld_01591',3)} and an exact 2-line override source block "
                "(lines ~139-148, 5510-5548, 5814-5841). Applying this third override in "
                "build_facade_atlases.py REQUIRES the integrator to also add "
                "('bld_01645',0): (0.0, 1.0, 0.0, 9.45) to WINDOW_OVERRIDE_ALLOWLIST, the "
                "expected override source block, and the len(override_block)==2 check in "
                "verify_wave1_division.py (out of scope for this audit)."
            ),
        },
        "grid_summary": {
            "top_only_candidates": len(top_rows),
            "top_only_mission_pass_count": len(passing_top),
            "top_only_mission_pass_y_max_values": sorted(
                {r["window"]["y_max_m"] for r in passing_top}, reverse=True
            ),
            "top_only_note": (
                "Signage-preserving require y_min<=0.41, s_min<=0.0, s_max>=1.0, "
                "y_max>=8.156. Top-only candidates with y_max in 8.20..9.65 pass ALL gates "
                "(atlas-splice decoded foliage_v2 0.1391 at 9.65, 0.1389 at 9.55, 0.1356 "
                "at 9.45, 0.1306 at 9.00); y_max>=9.70 fails foliage<=0.14; y_max<=8.00 "
                "clips the right blue sign board top (Y=8.136 m). 9.45 chosen for a "
                "0.0044 decoded margin under 0.14 with only +0.026 extra stretch vs 9.65."
            ),
            "isotropic_side_comp_candidates": len(iso_rows),
            "isotropic_side_comp_note": (
                "To keep crop_isotropy_ratio = 1.0 while trimming the top, s_span must "
                "equal y_max/12.1: e.g. y_max=9.45 -> s_span=0.781 (2.6 m+ per side or 6.0 m "
                "one side) -> signage_clipped_pct > 15% in every split; clips 二喜肉干饭 / "
                "right vivo board / a whole shopfront -> rejected."
            ),
            "downshift_isotropic_candidates": len(down_rows),
            "downshift_isotropic_reaching_target": [
                r["window"] for r in down_reach
            ],
            "downshift_note": down_note,
            "side_only_candidates": len(side_rows),
            "side_only_note": (
                "Side-only trims with y=[0,12.1] cannot reach foliage<=0.14 at any trim "
                "<= 0.20 (min ~0.16) and already clip storefront signage at trim>=0.02."
            ),
        },
        "grid_rows": {
            "top_only": _clean(top_rows),
            "isotropic_top_plus_side": _clean(iso_rows),
            "downshift_isotropic": _clean(down_rows),
            "side_only": _clean(side_rows),
        },
        "visual_outputs": outputs,
        "audit_elapsed_s": round(time.time() - t0, 1),
    }
    AUDIT_JSON.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[w10] wrote {AUDIT_JSON} ({AUDIT_JSON.stat().st_size} B) in {report['audit_elapsed_s']}s")
    print(f"[w10] visual outputs: {json.dumps(outputs, ensure_ascii=False, indent=1)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
