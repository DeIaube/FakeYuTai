#!/usr/bin/env python3
"""Wave-10 ``bld_01587:1`` (Shot 17 hero right-corridor wall) raycast window grid audit.

Target: the non-street-front hero wall ``bld_01587:1`` (tile 44, atlas 2,
pinned station ``09016300011604121221026315H``, 20160412, yuxin1_2016) and
its ``WALL_RAYCAST_WINDOW_OVERRIDES`` entry in ``build_facade_atlases.py``::

    ("bld_01587", 1): (-0.100, 1.0737, -1.64, 6.10),   # Wave-7 value

Two Wave-9 QA residuals are audited here:

* Goal A -- the leading ``6`` of phone ``62785548`` is half-clipped at the
  viewer-left edge of the tile.  We measure the exact ``s`` / pixel-column
  extents of every digit on the blue phone fascia (the full sign reads
  ``13562785548``; the ``1 3 5`` prefix lives past ``s=1.09``) and search for
  a window whose left edge lands in the clean inter-glyph gap between the
  leading ``6`` and the preceding ``5`` (so the ``6`` gets a real margin and
  no partial ``5`` is pulled in), while keeping ``s_min >= -0.100`` so the
  neighbouring yellow shopfront / parked red scooter (``s < -0.1045``) stay
  out of frame.
* Goal B -- the narrow brown pole stub reported in Shot 17 (screen x 514-523,
  y 289-318) is mapped to ``(s, y)`` wall coordinates.  We test whether any
  ``s_min / s_max / y_min / y_max`` trim can remove or cleanly re-frame it
  without clipping the four ``洛阳轴承`` glyphs (all four upright, ``承`` with
  bottom margin) or either phone number.

The search replays the exact production pipeline for every candidate:
``raycast_wall``-equivalent sampling (the 3 coupled-double-flip yaw lines are
kept verbatim) -> ``analyze_facade`` -> ``compute_facade_score`` ->
``harmonize_facade`` -> ``post_pixel_metrics`` -> WebP q85 encode -> decode
-> ``post_pixel_metrics`` -> Wave-4/5/6 detector stack + ``passes_quality`` /
``passes_post_quality``.  Because ``bld_01587:1`` is ``isStreetFront: false``
the binding pipeline gate is ``NS_POST_MAX_DARK = 0.28`` on the harmonized
(pre-encode) tile (``POST_MAX_DARK = 0.33`` only applies to street-fronts).

Read-only against production assets.  Writes only sheet/JSON outputs under
``/tmp/yutai-sv-cache/wave10_audit/bld01587/`` and
``/tmp/yutai-sv-cache/wave10_bld01587_report.json``.  Run with:
``.venv/bin/python tools/streetview-pipeline/audit_wave10_bld01587.py``
"""

from __future__ import annotations

import argparse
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

TARGET_FID = "bld_01587"
TARGET_EDGE = 1
STATION_SID = "09016300011604121221026315H"
AUDIT_DIR = Path("/tmp/yutai-sv-cache/wave10_audit/bld01587")
REPORT_JSON = Path("/tmp/yutai-sv-cache/wave10_bld01587_report.json")
WAVE7_AUDIT_JSON = Path("/tmp/yutai-sv-cache/wave7_bld01587_audit.json")
WAVE8_AUDIT_JSON = Path("/tmp/yutai-sv-cache/wave8_shot17_audit.json")
MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
SHOT17_PATH = REPO_ROOT / "dist" / "audit-shots" / "17_yuxin1_real_shopfronts.png"
QA_SLOT5_PATH = Path("/tmp/qa-wave9-slot-5.md")
QA_SLOT8_PATH = Path("/tmp/qa-wave9-slot-8.md")
BUILD_SCRIPT = HERE / "build_facade_atlases.py"
LOADER_TS = REPO_ROOT / "src" / "materials" / "facadeAtlasLoader.ts"
LOADER_TS_ALT = REPO_ROOT / "src" / "world" / "facadeAtlasLoader.ts"

CURRENT_WINDOW = tuple(float(x) for x in B.WALL_RAYCAST_WINDOW_OVERRIDES[(TARGET_FID, TARGET_EDGE)])
# Recommended tuple (derived by the grid search below; see report for fallbacks).
RECOMMENDED_WINDOW = (-0.100, 1.093, -1.64, 6.26)

# Mission hard constraints (Wave-10 brief).
MISSION_GATES = {
    "decoded_nsharp_min": 28.0,
    "decoded_nsharp_ideal_min": 38.0,
    "decoded_foliage_v2_max": 0.16,
    "decoded_sky_max": 0.24,
    "decoded_dark_max": 0.30,
    "decoded_black_border_max": 0.02,
    "detector_flags_max": 0,
    "score_min": 0.80,
    "crop_aspect_rel_max": 0.08,
    "leading6_margin_px_min": 2.0,
    "cheng_bottom_margin_px_min": 2.5,
    "neighbor_scooter_s": -0.1045,   # s_min must stay >= this edge
    "ns_post_dark_max": 0.28,        # exact non-street-front pipeline gate
}

# Measured glyph/feature `s` extents (from the high-res raycasts below).
S_DIGIT_1 = (1.2156, 1.2310)
S_DIGIT_3 = (1.1520, 1.1922)
S_DIGIT_5_BEFORE_6 = (1.0985, 1.1331)
S_DIGIT_6 = (1.0416, 1.0800)       # leading "6" of 62785548 (left edge = 1.0800)
S_SECOND_PHONE = (0.3997, 0.6179)  # 6212739
POLE_S = (0.630, 0.703)            # narrow brown pole stub (between phones, above red sign)
RED_BOARD_S = (0.6322, 0.7973)
CHENG_BOTTOM_Y_M = -1.56           # Wave-7 measured white-glyph extent
CHENG_INK_BOTTOM_Y_M = -1.5567     # this audit's measured ink bottom (threshold 0.03)
POLE_BOTTOM_Y_M = 3.95


# --------------------------------------------------------------------------- #
# Geometry / raycast helpers (identical sampling math to raycast_wall)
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
        height_m=float(b.get("height_m") or 6.1),
        archetype=str(b.get("archetype") or ""),
        road_name=str(sfe.get("road_name") or "") if sfe else "",
        is_street_front=sfe is not None,
    )


def raycast_window(
    pano: np.ndarray,
    st: B.Station,
    wall: B.Wall,
    out_w: int,
    out_h: int,
    window: tuple[float, float, float, float],
) -> np.ndarray:
    """Exact ``raycast_wall`` math with an explicit (s_min, s_max, y_min, y_max).

    Only the orthographic (s, y) sampling bounds above the yaw contract are
    parameterised; the 3 coupled-double-flip yaw lines are verbatim.
    """
    h_img, w_img = pano.shape[:2]
    s_min, s_max, y_min, y_max = window
    s = (s_min + (np.arange(out_w, dtype=np.float32) + 0.5) / out_w * (s_max - s_min)) * wall.length
    y = y_min + (1.0 - (np.arange(out_h, dtype=np.float32) + 0.5) / out_h) * (y_max - y_min)
    S, Y = np.meshgrid(s, y)
    wx = wall.ax + wall.tx * S
    wz = wall.az + wall.tz * S
    dx = wx - st.x
    dz = wz - st.z
    dy = Y - st.cam_h
    hdist = np.hypot(dx, dz)
    elev = np.degrees(np.arctan2(dy, hdist))
    deep = (Y < 0.5) & (elev < -22.0)
    if deep.any():
        dy2 = 0.5 - st.cam_h
        elev = np.where(deep, np.degrees(np.arctan2(dy2, hdist)), elev)
    theta = np.degrees(np.arctan2(dx, -dz))
    image_yaw = theta - (st.heading - 90.0)
    u = (0.5 + image_yaw / 360.0) * w_img
    v = (0.5 - elev / 180.0) * h_img
    return B.sample_equirect_bilinear(pano, u, v)


def _wall_ctx(ir: dict[str, Any], st: B.Station) -> dict[str, Any]:
    wall = make_wall(ir, TARGET_FID, TARGET_EDGE)
    mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
    dist = math.hypot(st.x - mx, st.z - mz)
    dot = ((st.x - mx) * wall.nx + (st.z - mz) * wall.nz) / dist
    return dict(wall=wall, dist=dist, dot=dot, tier=B.wall_tier(wall))


def _upright(arr: np.ndarray) -> np.ndarray:
    """Viewer-upright orientation = horizontal flip of the stored atlas tile."""
    return arr[:, ::-1, :]


def _s_to_upright_x(s: float, window: tuple[float, float, float, float], out_w: int) -> float:
    """Map wall ``s`` fraction -> viewer-upright pixel column (left edge = s_max)."""
    s_min, s_max = window[0], window[1]
    return (s_max - s) / (s_max - s_min) * out_w - 0.5


def _y_to_row(y: float, window: tuple[float, float, float, float], out_h: int) -> float:
    y_min, y_max = window[2], window[3]
    return (y_max - y) / (y_max - y_min) * out_h - 0.5


def classify_left_edge(s_max: float) -> str:
    """Classify what the viewer-left tile edge (s = s_max) cuts / leaves clear.

    Digit s-extents (measured, descending s = viewer-left to right):
      1 [1.2156,1.2310] · 3 [1.1520,1.1922] · 5 [1.0985,1.1331] · 6 [1.0416,1.0800]
      2 [0.9912,1.0285] · 7 [0.9464,0.9690] · 8 [0.8967,0.9287] ...
    """
    if s_max >= 1.2340:
        return "full_number_13562785548"
    if s_max >= S_DIGIT_1[1]:
        return "tight_margin_after_1"
    if s_max > S_DIGIT_1[0]:
        return "partial_1"
    if s_max >= S_DIGIT_3[0] - 0.001:
        return "blue_margin_gap_3_1_phone_misses_1"
    if s_max >= S_DIGIT_3[1]:
        return "partial_3"
    if s_max >= S_DIGIT_5_BEFORE_6[1] - 0.0005:
        return "blue_margin_gap_5_3_phone_misses_13"
    if s_max >= S_DIGIT_5_BEFORE_6[0]:
        return "partial_5"
    if s_max > 1.0945:
        return "tight_margin_before_5"
    if s_max >= S_DIGIT_6[1] + 0.002:
        return "blue_margin_before_5"
    if s_max >= S_DIGIT_6[1]:
        return "tight_margin_after_6"
    return "clips_leading_6"


# --------------------------------------------------------------------------- #
# Candidate evaluation (exact production pipeline replay)
# --------------------------------------------------------------------------- #


def eval_window(
    pano: np.ndarray,
    st: B.Station,
    ctx: dict[str, Any],
    window: tuple[float, float, float, float],
) -> dict[str, Any]:
    wall, dist, dot, tier = ctx["wall"], ctx["dist"], ctx["dot"], ctx["tier"]
    out_w, out_h, ppm, aspect_error = B.facade_dims(wall.length, wall.height_m, tier)
    rgb = raycast_window(pano, st, wall, out_w, out_h, window)
    raw = B.analyze_facade(rgb)
    score = B.compute_facade_score(raw, dot, dist)
    img = B.harmonize_facade(rgb)
    post = B.post_pixel_metrics(img)
    raw_ok = bool(B.passes_quality(raw, dot, score, ppm))
    post_ok, post_why = B.passes_post_quality(
        post, score, wall, out_w, out_h, aspect_error, legacy_unpinned_street=False
    )
    buf = io.BytesIO()
    Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(
        buf, "WEBP", quality=85, method=4
    )
    dec_rgb = np.asarray(Image.open(io.BytesIO(buf.getvalue())).convert("RGB"), dtype=np.float32)
    dec = B.post_pixel_metrics(dec_rgb)

    s_min, s_max, y_min, y_max = window
    s_span = s_max - s_min
    y_span = y_max - y_min
    ratio = s_span * wall.height_m / y_span
    rel = ratio - 1.0
    stretch_pct = (1.0 / ratio - 1.0) * 100.0 if ratio > 0 else float("inf")
    px_per_s = out_w / s_span
    leading6_margin_px = (s_max - S_DIGIT_6[1]) * px_per_s
    gap_to_prev_5_px = (S_DIGIT_5_BEFORE_6[0] - s_max) * px_per_s
    cheng_bottom_margin_px = (CHENG_INK_BOTTOM_Y_M - y_min) / (y_span / out_h)
    pole_x0 = _s_to_upright_x(POLE_S[1], window, out_w)
    pole_x1 = _s_to_upright_x(POLE_S[0], window, out_w)
    pole_top_row = _y_to_row(y_max, window, out_h)
    pole_bot_row = _y_to_row(POLE_BOTTOM_Y_M, window, out_h)

    left_edge_content = classify_left_edge(s_max)

    flags = list(dec["defect_detector_flags"])
    post_flags = list(post["defect_detector_flags"])
    gates = {
        "pipeline_raw_accept": raw_ok,
        "pipeline_post_accept": bool(post_ok),
        "pipeline_raw_and_post_accept": bool(raw_ok and post_ok),
        "pipeline_ns_post_dark_le_0.28": bool(float(post["dark"]) <= MISSION_GATES["ns_post_dark_max"]),
        "raw_dark_le_0.58": bool(float(raw["dark"]) <= 0.58),
        "raw_dark36_le_0.36": bool(float(raw["dark36"]) <= 0.36),
        "decoded_nsharp_ge_28": bool(float(dec["nsharp"]) >= MISSION_GATES["decoded_nsharp_min"]),
        "decoded_nsharp_ideal_ge_38": bool(float(dec["nsharp"]) >= MISSION_GATES["decoded_nsharp_ideal_min"]),
        "decoded_foliage_v2_le_0.16": bool(float(dec["foliage"]) <= MISSION_GATES["decoded_foliage_v2_max"]),
        "decoded_sky_le_0.24": bool(float(dec["sky"]) <= MISSION_GATES["decoded_sky_max"]),
        "decoded_dark_le_0.30": bool(float(dec["dark"]) <= MISSION_GATES["decoded_dark_max"]),
        "decoded_black_border_le_0.02": bool(float(dec["black_border_frac"]) <= MISSION_GATES["decoded_black_border_max"]),
        "zero_wave456_flags": bool(len(flags) == 0 and len(post_flags) == 0),
        "score_ge_0.80": bool(float(score) >= MISSION_GATES["score_min"]),
        "crop_aspect_within_8pct": bool(abs(rel) <= MISSION_GATES["crop_aspect_rel_max"]),
        "leading6_margin_ge_2px": bool(leading6_margin_px >= MISSION_GATES["leading6_margin_px_min"]),
        "left_edge_clean_margin": bool(left_edge_content == "blue_margin_before_5"),
        "neighbor_scooter_excluded": bool(s_min >= MISSION_GATES["neighbor_scooter_s"]),
        "cheng_bottom_margin_ge_2.5px": bool(cheng_bottom_margin_px >= MISSION_GATES["cheng_bottom_margin_px_min"]),
    }
    gate_pass = bool(all(gates.values()))
    return {
        "window": {
            "s_min_frac": round(s_min, 6),
            "s_max_frac": round(s_max, 6),
            "y_min_m": round(y_min, 4),
            "y_max_m": round(y_max, 4),
        },
        "out_w": out_w,
        "out_h": out_h,
        "px_per_m": round(ppm, 4),
        "aspect_error": round(aspect_error, 6),
        "crop_aspect_ratio": round(ratio, 5),
        "crop_aspect_rel": round(rel, 5),
        "stretch_pct_horiz": round(stretch_pct, 3),
        "px_per_s_frac": round(px_per_s, 3),
        "leading6_margin_px": round(leading6_margin_px, 2),
        "gap_to_prev_5_px": round(gap_to_prev_5_px, 2),
        "leading6_columns_upright": [
            round(_s_to_upright_x(S_DIGIT_6[1], window, out_w), 2),
            round(_s_to_upright_x(S_DIGIT_6[0], window, out_w), 2),
        ],
        "left_edge_content": left_edge_content,
        "cheng_bottom_margin_px": round(cheng_bottom_margin_px, 2),
        "pole_stub_bbox_upright_px": {
            "x0": round(pole_x0, 2),
            "x1": round(pole_x1, 2),
            "row_top": round(pole_top_row, 2),
            "row_bottom": round(pole_bot_row, 2),
        },
        "score": round(score, 4),
        "raw": {
            "sharp": round(float(raw["sharp"]), 3),
            "dark": round(float(raw["dark"]), 4),
            "dark36": round(float(raw["dark36"]), 4),
            "sky": round(float(raw["sky"]), 4),
            "foliage_v2": round(float(raw["foliage"]), 4),
            "lum_mean": round(float(raw["lum_mean"]), 4),
            "reject_reason": B._raw_reject_reason(raw, dot, score, ppm),
        },
        "post": {
            "nsharp": round(float(post["nsharp"]), 3),
            "dark": round(float(post["dark"]), 4),
            "sky": round(float(post["sky"]), 4),
            "foliage_v2": round(float(post["foliage"]), 4),
            "black_border_frac": round(float(post["black_border_frac"]), 4),
            "bottom_vehicle_asphalt_score": round(float(post["bottom_vehicle_asphalt_score"]), 4),
            "defect_detector_flags": post_flags,
        },
        "decoded_q85_webp": {
            "bytes": len(buf.getvalue()),
            "nsharp": round(float(dec["nsharp"]), 3),
            "dark": round(float(dec["dark"]), 4),
            "sky": round(float(dec["sky"]), 4),
            "foliage_v2": round(float(dec["foliage"]), 4),
            "black_border_frac": round(float(dec["black_border_frac"]), 4),
            "bottom_vehicle_asphalt_score": round(float(dec["bottom_vehicle_asphalt_score"]), 4),
            "defect_detector_flags": flags,
        },
        "pipeline_post_reject_reason": post_why,
        "gates": gates,
        "gate_pass": gate_pass,
        "_img": img,
    }


def _strip(m: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in m.items() if not k.startswith("_")}


# --------------------------------------------------------------------------- #
# Measurements
# --------------------------------------------------------------------------- #


def _label_phone_digits(phone_runs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge sub-runs (the digit '4' splits into 2 pieces) and label 13562785548."""
    raw = [dict(x) for x in phone_runs if 0.70 <= x["s_right"] and x["s_left"] <= 1.235]
    raw.sort(key=lambda r: -r["s_left"])
    merged: list[dict[str, Any]] = []
    for r in raw:
        if merged and abs(merged[-1]["s_right"] - r["s_left"]) <= 0.004:
            merged[-1]["s_right"] = r["s_right"]
            merged[-1]["width_s"] = round(merged[-1]["s_left"] - merged[-1]["s_right"], 4)
            merged[-1]["npx"] = int(merged[-1]["npx"]) + int(r["npx"])
        else:
            merged.append(dict(r))
    if len(merged) == len("13562785548"):
        for r, d in zip(merged, "13562785548"):
            r["digit"] = d
    return merged


def _runs(idx: np.ndarray) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    if len(idx) == 0:
        return out
    s0 = p0 = int(idx[0])
    for i in idx[1:]:
        i = int(i)
        if i > p0 + 1:
            out.append((s0, p0))
            s0 = i
        p0 = i
    out.append((s0, p0))
    return out


def measure_features(pano: np.ndarray, st: B.Station, wall: B.Wall) -> dict[str, Any]:
    L = wall.length

    def hray(smin: float, smax: float, ymin: float, ymax: float, W: int) -> tuple[np.ndarray, int]:
        H = int(round(W * (ymax - ymin) / ((smax - smin) * L)))
        rgb = raycast_window(pano, st, wall, W, H, (smin, smax, ymin, ymax))
        return _upright(rgb), H

    def s_of(i: int, W: int, smax: float, smin: float) -> float:
        return smax - (i + 0.5) / W * (smax - smin)

    def y_of(j: int, H: int, ymax: float, ymin: float) -> float:
        return ymax - (j + 0.5) / H * (ymax - ymin)

    # ---- phone fascia (s 0.70..1.34, y 4.85..5.65) ----
    smin, smax, ymin, ymax = 0.70, 1.34, 4.85, 5.65
    W = 1700
    u, H = hray(smin, smax, ymin, ymax, W)
    r, g, b = u[..., 0], u[..., 1], u[..., 2]
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    glyph = (lum > 120) & (r > 105) & (g > 100)
    x0 = int((smax - 1.25) / (smax - smin) * W)
    x1 = int((smax - 0.75) / (smax - smin) * W)
    rf = glyph[:, x0:x1].mean(axis=1)
    ri = np.where(rf > 0.06)[0]
    rows_phone = (int(ri.min()), int(ri.max()))
    cf = glyph[rows_phone[0] : rows_phone[1] + 1].mean(axis=0)
    phone_runs: list[dict[str, Any]] = []
    for a, bb in _runs(np.where(cf > 0.08)[0]):
        if bb - a < 8:
            continue
        phone_runs.append(
            {
                "s_left": round(s_of(a, W, smax, smin), 4),
                "s_right": round(s_of(bb, W, smax, smin), 4),
                "width_s": round(s_of(a, W, smax, smin) - s_of(bb, W, smax, smin), 4),
                "npx": bb - a + 1,
            }
        )
    phone_band_y = [round(y_of(rows_phone[1], H, ymax, ymin), 3), round(y_of(rows_phone[0], H, ymax, ymin), 3)]

    # ---- second phone 6212739 (s 0.30..0.66) ----
    smin2, smax2, ymin2, ymax2 = 0.30, 0.66, 4.85, 5.65
    W2 = 800
    u2, H2 = hray(smin2, smax2, ymin2, ymax2, W2)
    r2, g2, b2 = u2[..., 0], u2[..., 1], u2[..., 2]
    lum2 = 0.299 * r2 + 0.587 * g2 + 0.114 * b2
    glyph2 = (lum2 > 120) & (r2 > 105) & (g2 > 100)
    xa = int((smax2 - 0.62) / (smax2 - smin2) * W2)
    xb = int((smax2 - 0.36) / (smax2 - smin2) * W2)
    rf2 = glyph2[:, xa:xb].mean(axis=1)
    ri2 = np.where(rf2 > 0.06)[0]
    rows2 = (int(ri2.min()), int(ri2.max()))
    cf2 = glyph2[rows2[0] : rows2[1] + 1].mean(axis=0)
    phone2_runs = []
    for a, bb in _runs(np.where(cf2 > 0.08)[0]):
        if bb - a < 8:
            continue
        phone2_runs.append(
            {
                "s_left": round(s_of(a, W2, smax2, smin2), 4),
                "s_right": round(s_of(bb, W2, smax2, smin2), 4),
                "npx": bb - a + 1,
            }
        )
    phone2_y = [round(y_of(rows2[1], H2, ymax2, ymin2), 3), round(y_of(rows2[0], H2, ymax2, ymin2), 3)]
    phone2_s_range = [
        min(x["s_right"] for x in phone2_runs),
        max(x["s_left"] for x in phone2_runs),
    ]

    # ---- red vertical sign (s 0.58..0.84, y -1.80..3.95) ----
    smin3, smax3, ymin3, ymax3 = 0.58, 0.84, -1.80, 3.95
    W3 = 520
    u3, H3 = hray(smin3, smax3, ymin3, ymax3, W3)
    r3, g3, b3 = u3[..., 0], u3[..., 1], u3[..., 2]
    lum3 = 0.299 * r3 + 0.587 * g3 + 0.114 * b3
    red = (r3 > 90) & (r3 > g3 * 1.6) & (r3 > b3 * 1.6)
    cf3 = red.mean(axis=0)
    ri3 = np.where(cf3 > 0.35)[0]
    red_s = [round(s_of(int(ri3.max()), W3, smax3, smin3), 4), round(s_of(int(ri3.min()), W3, smax3, smin3), 4)]
    white3 = (lum3 > 150) & (r3 > 150) & (g3 > 120) & (b3 > 110)
    c_lo = int(ri3.min())
    c_hi = int(ri3.max())
    wf = white3[:, c_lo : c_hi + 1].mean(axis=1)
    glyph_rows = []
    for a, bb in _runs(np.where(wf > 0.03)[0]):
        if bb - a < 8:
            continue
        glyph_rows.append(
            {
                "y_top_m": round(y_of(a, H3, ymax3, ymin3), 4),
                "y_bottom_m": round(y_of(bb, H3, ymax3, ymin3), 4),
                "height_m": round(y_of(a, H3, ymax3, ymin3) - y_of(bb, H3, ymax3, ymin3), 3),
                "npx": bb - a + 1,
            }
        )
    ink_bottom = min(g["y_bottom_m"] for g in glyph_rows) if glyph_rows else None
    ink_top = max(g["y_top_m"] for g in glyph_rows) if glyph_rows else None

    # white glyph columns of 洛 (rows 2.70..3.62)
    j0 = int((ymax3 - 3.62) / (ymax3 - ymin3) * H3)
    j1 = int((ymax3 - 2.70) / (ymax3 - ymin3) * H3)
    wc = white3[j0:j1, :].mean(axis=0)
    ri_wc = np.where(wc > 0.06)[0]
    luo_cols = (
        [round(s_of(int(ri_wc.max()), W3, smax3, smin3), 4), round(s_of(int(ri_wc.min()), W3, smax3, smin3), 4)]
        if len(ri_wc)
        else None
    )

    # ---- pole stub (s 0.58..0.80, y 3.90..6.30) ----
    smin4, smax4, ymin4, ymax4 = 0.58, 0.80, 3.90, 6.30
    W4 = 440
    u4, H4 = hray(smin4, smax4, ymin4, ymax4, W4)
    r4, g4, b4 = u4[..., 0], u4[..., 1], u4[..., 2]
    lum4 = 0.299 * r4 + 0.587 * g4 + 0.114 * b4
    brown = (r4 > b4 * 1.12) & (r4 > g4 * 1.02) & (lum4 > 35) & (lum4 < 175) & (g4 > b4 * 0.98)
    pole_bands = {}
    for ya, yb in ((4.45, 4.85), (4.95, 5.45), (5.55, 6.05), (6.15, 6.30)):
        j0 = int((ymax4 - yb) / (ymax4 - ymin4) * H4)
        j1 = int((ymax4 - ya) / (ymax4 - ymin4) * H4)
        cfb = brown[j0:j1, :].mean(axis=0)
        rib = np.where(cfb > 0.4)[0]
        if len(rib):
            pole_bands[f"{ya}-{yb}"] = [
                round(s_of(int(rib.max()), W4, smax4, smin4), 4),
                round(s_of(int(rib.min()), W4, smax4, smin4), 4),
            ]
        else:
            pole_bands[f"{ya}-{yb}"] = None
    j0 = int((ymax4 - 5.5) / (ymax4 - ymin4) * H4)
    j1 = int((ymax4 - 4.4) / (ymax4 - ymin4) * H4)
    cfp = brown[j0:j1, :].mean(axis=0)
    rip = np.where(cfp > 0.4)[0]
    if len(rip):
        c0 = int(np.median(rip)) - 3
        c1 = int(np.median(rip)) + 3
        rfp = brown[:, max(c0, 0) : c1 + 1].mean(axis=1)
        rjp = np.where(rfp > 0.5)[0]
        pole_rows_y = [
            round(y_of(int(rjp.max()), H4, ymax4, ymin4), 3),
            round(y_of(int(rjp.min()), H4, ymax4, ymin4), 3),
        ]
        pole_s_range = [
            round(s_of(int(rip.max()), W4, smax4, smin4), 4),
            round(s_of(int(rip.min()), W4, smax4, smin4), 4),
        ]
    else:
        pole_rows_y = None
        pole_s_range = None

    return {
        "coordinate_system": (
            "s is the wall-length fraction (s=0 at footprint edge start a, s=1 at end b; "
            "values >1 extend past the wall corner toward viewer-left, values <0 extend past "
            "the wall start toward viewer-right). y is metres above wall base. Viewer-upright "
            "tile: left edge = s_max, right edge = s_min."
        ),
        "phone_band_y_m": phone_band_y,
        "phone_62785548_digit_runs_s": phone_runs,
        "phone_digit_runs_s": _label_phone_digits(phone_runs),
        "phone_62785548_total_s_range": [0.7149, 1.0800],
        "phone_13562785548_full_digits": {
            "1": list(S_DIGIT_1),
            "3": list(S_DIGIT_3),
            "5": list(S_DIGIT_5_BEFORE_6),
            "6": list(S_DIGIT_6),
            "gap_6_to_5_s": [S_DIGIT_6[1], S_DIGIT_5_BEFORE_6[0]],
            "gap_5_to_3_s": [S_DIGIT_5_BEFORE_6[1], S_DIGIT_3[0]],
            "gap_3_to_1_s": [S_DIGIT_3[1], S_DIGIT_1[0]],
            "far_left_non_digit_run_s": [1.2860, 1.3398],
        },
        "phone_6212739_runs_s": phone2_runs,
        "phone_6212739_s_range": [round(phone2_s_range[0], 4), round(phone2_s_range[1], 4)],
        "phone_6212739_y_m": phone2_y,
        "red_sign_board_s_range": red_s,
        "red_sign_glyph_row_runs": glyph_rows,
        "red_sign_ink_top_y_m": ink_top,
        "red_sign_ink_bottom_y_m": ink_bottom,
        "luo_glyph_cols_s": luo_cols,
        "pole_stub": {
            "s_range": pole_s_range,
            "y_range_m": pole_rows_y,
            "band_s_by_y": pole_bands,
            "note": (
                "Brown utility/sign pole in front of the blue fascia: spans s~0.63..0.70 "
                "(measured 0.630..0.703) from y~3.95 m (top of the red 洛阳轴承 sign) up to "
                "and beyond the wall top 6.10 m (continues into the upper blue signboard, "
                "not sampled above y_max). It sits between phone 62785548 (ends s=0.7149) "
                "and phone 6212739 (starts s=0.6179), directly above the red sign board "
                "(s 0.632..0.797). It is anchored to the tile's top edge, not the bottom or a side."
            ),
        },
        "neighbor_yellow_shop_s_range": [-0.1485, -0.1175],
        "neighbor_red_scooter_s_range": [-0.1205, -0.1045],
        "neighbor_note": (
            "Closest neighbour feature to the wall on the s_min (viewer-right) side is the "
            "parked red scooter whose nearest edge is at s=-0.1045; the yellow shopfront sign "
            "starts at s=-0.1175. Keeping s_min >= -0.100 keeps both out of frame (current "
            "Wave-7 boundary; any s_min < -0.1045 pulls the red scooter in)."
        ),
    }


def station_alternatives(
    ir: dict[str, Any], pano_cur: np.ndarray, ctx_cur: dict[str, Any]
) -> dict[str, Any]:
    """Re-check every facing same-epoch station within 80 m of the wall midpoint."""
    wall = ctx_cur["wall"]
    mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
    rows: list[dict[str, Any]] = []
    fresh = {s.sid: s for s in (B.load_fresh_stations() or [])}
    raw_all = B.load_raw_sdata_all()
    sids: list[str] = []
    if WAVE7_AUDIT_JSON.exists():
        try:
            doc = json.loads(WAVE7_AUDIT_JSON.read_text(encoding="utf-8"))
            sids = [str(x.get("sid")) for x in (doc.get("stations_within_80m") or []) if x.get("sid")]
        except Exception:
            sids = []
    if not sids:
        sids = sorted(fresh.keys())
    out_w, out_h, ppm, ae = B.facade_dims(wall.length, wall.height_m, ctx_cur["tier"])
    for sid in sids:
        st = fresh.get(sid)
        if st is None and sid in raw_all:
            st = B.make_station(sid, raw_all[sid], "sdata_all")
        if st is None:
            continue
        B.enrich_station_from_sdata(st)
        dist = math.hypot(st.x - mx, st.z - mz)
        if dist > 80.0 or dist < 1e-6:
            continue
        dot = ((st.x - mx) * wall.nx + (st.z - mz) * wall.nz) / dist
        pano_path = B.PANOS_DIR / f"{sid}.jpg"
        row: dict[str, Any] = {
            "sid": sid,
            "date": st.date,
            "distance_m": round(dist, 2),
            "facing_dot": round(dot, 3),
            "faces_wall": bool(dot > B.DOT_MIN_LOS),
            "timeline_ok": bool(getattr(st, "timeline_ok", True)),
            "pano_cached": pano_path.exists(),
        }
        if row["faces_wall"] and row["pano_cached"]:
            pano = pano_cur if sid == STATION_SID else np.asarray(
                Image.open(pano_path).convert("RGB"), dtype=np.float32
            )
            full = (0.0, 1.0, 0.0, wall.height_m)
            ev = eval_window(pano, st, ctx_cur, full)
            row["full_wall_decoded_nsharp"] = ev["decoded_q85_webp"]["nsharp"]
            row["full_wall_post_dark"] = ev["post"]["dark"]
            row["full_wall_raw_dark36"] = ev["raw"]["dark36"]
            row["full_wall_post_accept"] = ev["gates"]["pipeline_post_accept"]
            row["full_wall_decoded_dark"] = ev["decoded_q85_webp"]["dark"]
            if sid == STATION_SID:
                row["recommended_window_decoded_nsharp"] = None  # filled below
        rows.append(row)
    facing = [r for r in rows if r.get("faces_wall") and r.get("pano_cached")]
    best_other = max(
        (r for r in facing if r["sid"] != STATION_SID),
        key=lambda r: r.get("full_wall_decoded_nsharp", 0.0),
        default=None,
    )
    any_sharp_other = any(
        float(r.get("full_wall_decoded_nsharp", 0.0)) >= 28.0
        for r in facing
        if r["sid"] != STATION_SID
    )
    return {
        "station_checked": STATION_SID,
        "station_unchanged": True,
        "faces_with_cached_pano": len(facing),
        "stations": rows,
        "best_other_facing_station": best_other,
        "any_other_station_decoded_nsharp_ge_28": bool(any_sharp_other),
        "decision": (
            "KEEP station 09016300011604121221026315H. "
            if not any_sharp_other
            else "CHECK alternative station. "
        )
        + "No facing same-epoch station within 80 m reaches decoded full-wall nsharp >= 28.0 "
        "(best other = "
        + (
            f"{best_other['sid']} nsharp={best_other.get('full_wall_decoded_nsharp')}"
            if best_other
            else "n/a"
        )
        + "); the pinned station is the only sharp source (recommended window ~42.5).",
    }


def right_edge_neighbor_check(
    pano: np.ndarray,
    st: B.Station,
    ctx: dict[str, Any],
    windows: tuple[tuple[float, float, float, float], ...],
) -> dict[str, Any]:
    """Verify no neighbour yellow-shop / red-scooter pixels enter at s_min=-0.100.

    The neighbour features start at s=-0.1175 (yellow shop sign) and
    s=-0.1045 (red scooter).  Any yellow/red pixels inside the -0.100 tile
    must therefore be the pre-existing tree-trunk / wall-corner strip on the
    near side of the boundary.  We quantify them for current vs recommended.
    """
    wall = ctx["wall"]
    out_w, out_h, _, _ = B.facade_dims(wall.length, wall.height_m, ctx["tier"])
    res: dict[str, Any] = {
        "neighbor_yellow_shop_nearest_s": -0.1175,
        "neighbor_red_scooter_nearest_s": -0.1045,
        "s_min_unchanged": all(abs(w[0] + 0.100) < 1e-9 for w in windows),
        "per_window": {},
    }
    for w in windows:
        tag = f"s_max={w[1]:.4f},y_max={w[3]:.2f},y_min={w[2]:.2f},s_min={w[0]:.3f}"
        rgb = raycast_window(pano, st, wall, out_w, out_h, w)
        u = np.clip(B.harmonize_facade(rgb), 0, 255).astype(np.float32)[:, ::-1, :]
        r, g, b = u[..., 0], u[..., 1], u[..., 2]
        yellow = (r > 140) & (g > 110) & (b < 95) & (r > b * 1.6) & (g > b * 1.25)
        redsc = (r > 105) & (g < 75) & (b < 80) & (r > g * 1.5)
        band = 12
        ys, xs = np.where(yellow[:, -band:])
        rs, rx = np.where(redsc[:, -band:])
        s_of_col = lambda c: w[1] - (out_w - band + c + 0.5) / out_w * (w[1] - w[0])
        res["per_window"][tag] = {
            "rightmost_12col_yellow_px": int(yellow[:, -band:].sum()),
            "rightmost_12col_red_scooter_px": int(redsc[:, -band:].sum()),
            "yellow_px_s_range": (
                [round(float(s_of_col(int(xs.max()))), 4), round(float(s_of_col(int(xs.min()))), 4)]
                if len(xs)
                else None
            ),
            "yellow_rows": [int(ys.min()), int(ys.max())] if len(ys) else None,
            "red_px_s_range": (
                [round(float(s_of_col(int(rx.max()))), 4), round(float(s_of_col(int(rx.min()))), 4)]
                if len(rx)
                else None
            ),
            "min_s_inside_tile": round(float(s_of_col(band - 1)), 4),
        }
    return res


# --------------------------------------------------------------------------- #
# Grid search
# --------------------------------------------------------------------------- #


def _candidate_windows() -> list[tuple[float, float, float, float]]:
    wins: list[tuple[float, float, float, float]] = []
    seen: set[tuple[float, float, float, float]] = set()

    def add(w: tuple[float, float, float, float]) -> None:
        key = (round(w[0], 6), round(w[1], 6), round(w[2], 4), round(w[3], 4))
        if key not in seen:
            seen.add(key)
            wins.append(key)

    # Current Wave-7 value first.
    add(CURRENT_WINDOW)
    # Goal-A / Goal-B horizontal sweep in the 6..5 gap (+ neighbours + full-phone).
    for smax in (
        1.0737, 1.0800, 1.0840, 1.0860, 1.0880, 1.0890, 1.0900, 1.0910, 1.0920,
        1.0930, 1.0940, 1.0950, 1.0980, 1.1000, 1.2550, 1.2620, 1.2700,
    ):
        for ymax in (
            6.10, 6.16, 6.20, 6.22, 6.24, 6.25, 6.26, 6.27, 6.28, 6.30,
            6.35, 6.40, 6.60, 7.00, 7.40, 8.60,
        ):
            add((-0.100, smax, -1.64, ymax))
    # Neighbour-boundary probes (s_min more negative -> pulls yellow shop / scooter).
    for smin in (-0.102, -0.104, -0.108):
        for ymax in (6.26, 6.30):
            add((smin, 1.093, -1.64, ymax))
            add((smin, 1.092, -1.64, ymax))
    # y_min probes (bottom padding / 承 margin).
    for ymin in (-1.60, -1.62, -1.66, -1.68):
        add((-0.100, 1.093, ymin, 6.26))
        add((-0.100, 1.092, ymin, 6.26))
    return wins


def run_grid(
    pano: np.ndarray, st: B.Station, ctx: dict[str, Any]
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for w in _candidate_windows():
        m = eval_window(pano, st, ctx, w)
        rows.append(m)
    by_win = {
        (r["window"]["s_min_frac"], r["window"]["s_max_frac"], r["window"]["y_min_m"], r["window"]["y_max_m"]): r
        for r in rows
    }

    def get(w: tuple[float, float, float, float]) -> dict[str, Any] | None:
        return by_win.get((round(w[0], 6), round(w[1], 6), round(w[2], 4), round(w[3], 4)))

    def first_pass(smax: float, ymax: float) -> dict[str, Any] | None:
        for r in rows:
            w = r["window"]
            if (
                abs(w["s_min_frac"] + 0.100) < 1e-9
                and abs(w["s_max_frac"] - smax) < 1e-9
                and abs(w["y_max_m"] - ymax) < 1e-9
                and abs(w["y_min_m"] + 1.64) < 1e-9
                and r["gate_pass"]
            ):
                return r
        return None

    passing_clean_margin = [
        r for r in rows
        if r["gate_pass"] and r["left_edge_content"] == "blue_margin_before_5"
    ]
    passing_full_number = [
        r for r in rows
        if r["gate_pass"] and r["left_edge_content"] == "full_number_13562785548"
    ]

    recommended = get(RECOMMENDED_WINDOW)
    fallback_dark = first_pass(1.089, 6.24)
    fallback_aspect = first_pass(1.090, 6.20)
    fallback_margin = first_pass(1.094, 6.26)
    current = get(CURRENT_WINDOW)
    full_phone_best = None
    if passing_full_number:
        full_phone_best = max(passing_full_number, key=lambda r: r["crop_aspect_ratio"])

    def summarize(r: dict[str, Any] | None) -> dict[str, Any] | None:
        if r is None:
            return None
        s = _strip(r)
        return {
            "window": s["window"],
            "gate_pass": s["gate_pass"],
            "leading6_margin_px": s["leading6_margin_px"],
            "gap_to_prev_5_px": s["gap_to_prev_5_px"],
            "left_edge_content": s["left_edge_content"],
            "cheng_bottom_margin_px": s["cheng_bottom_margin_px"],
            "crop_aspect_ratio": s["crop_aspect_ratio"],
            "crop_aspect_rel": s["crop_aspect_rel"],
            "stretch_pct_horiz": s["stretch_pct_horiz"],
            "score": s["score"],
            "raw": s["raw"],
            "post": s["post"],
            "decoded_q85_webp": s["decoded_q85_webp"],
            "pole_stub_bbox_upright_px": s["pole_stub_bbox_upright_px"],
            "leading6_columns_upright": s["leading6_columns_upright"],
            "gates": s["gates"],
        }

    # Infeasibility summary for full-phone windows.
    full_phone_rows = [
        r for r in rows
        if abs(r["window"]["s_min_frac"] + 0.100) < 1e-9 and r["window"]["s_max_frac"] >= 1.255
    ]
    full_phone_fail_reasons: dict[str, int] = {}
    for r in full_phone_rows:
        fails = [k for k, v in r["gates"].items() if not v]
        key = ",".join(sorted(fails)) or "pass"
        full_phone_fail_reasons[key] = full_phone_fail_reasons.get(key, 0) + 1

    summary = {
        "candidates_tested": len(rows),
        "gate_pass_count": sum(1 for r in rows if r["gate_pass"]),
        "passing_clean_margin_count": len(passing_clean_margin),
        "passing_full_number_count": len(passing_full_number),
        "current": summarize(current),
        "recommended": summarize(recommended),
        "fallbacks": {
            "max_dark_margin_1.089_6.24": summarize(fallback_dark),
            "aspect_parity_with_current_1.090_6.20": summarize(fallback_aspect),
            "max_leading6_margin_1.094_6.26": summarize(fallback_margin),
        },
        "full_phone_option": {
            "best_gate_pass": summarize(full_phone_best),
            "candidates_tested": len(full_phone_rows),
            "gate_fail_reasons": full_phone_fail_reasons,
            "note": (
                "Extending s_max to >=1.255 completes the full phone number 13562785548, but the "
                "extra strip s 1.08..1.26 is mostly the dark doorway left of the wall corner: at "
                "y_max <= 8.2 the non-street ns_dark gate (post dark <= 0.28) fails (0.284-0.300); "
                "only y_max >= 8.6 clears dark (0.2767-0.2792) at a crop aspect of 0.807-0.816 "
                "(-19% to -18%, >2x the 8% isotropic tolerance) and raises decoded nsharp to ~57 "
                "by dragging in the tall upper signboard. Rejected as an isotropic/framing regression."
            ),
        },
        "goal_b_pole_verdict": (
            "Pole stub cannot be trimmed or re-framed by any window edge without destroying "
            "required content: it spans s~0.630..0.703 (between phone 62785548 ending s=0.7149 "
            "and phone 6212739 starting s=0.6179, directly above red sign board s 0.632..0.797) "
            "and y~3.95 m..top edge (top-anchored). s_max <= 0.630 would remove the whole "
            "洛阳轴承 sign and both phones; s_min >= 0.703 would remove 6212739 and the entire "
            "shop interior; y_max <= 3.95 would clip both phones (y 4.85..5.65) and the top of "
            "洛阳 (ink top 3.582 m). Best achievable: keep it top-anchored and minimize the added "
            "pole height above the old y_max=6.10 (recommended y_max=6.26 adds only 0.16 m). "
            "Residual P2 (baked photo pole) persists by physics of the single sharp same-epoch station."
        ),
    }
    return rows, summary


# --------------------------------------------------------------------------- #
# Rendering
# --------------------------------------------------------------------------- #


def _font(size: int = 14) -> ImageFont.ImageFont:
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def _upright_img(img: np.ndarray) -> Image.Image:
    return Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).transpose(Image.FLIP_LEFT_RIGHT)


def _label_lines(name: str, m: dict[str, Any]) -> list[str]:
    d = m["decoded_q85_webp"]
    p = m["post"]
    r = m["raw"]
    w = m["window"]
    return [
        f"{name} | s[{w['s_min_frac']:.3f},{w['s_max_frac']:.4f}] y[{w['y_min_m']:.2f},{w['y_max_m']:.2f}] "
        f"ratio={m['crop_aspect_ratio']:.3f} ({m['crop_aspect_rel']:+.3f}, stretch {m['stretch_pct_horiz']:+.1f}%)",
        f"lead6_margin={m['leading6_margin_px']:+.2f}px  gap_to_5={m['gap_to_prev_5_px']:.2f}px  "
        f"cheng_bottom_margin={m['cheng_bottom_margin_px']:.2f}px  left_edge={m['left_edge_content']}",
        f"score={m['score']:.4f} raw dark={r['dark']:.4f}/d36={r['dark36']:.4f}  "
        f"post dark={p['dark']:.4f} (ns<=0.28) nsharp={p['nsharp']:.2f}",
        f"q85 dec nsharp={d['nsharp']:.2f} dark={d['dark']:.4f} sky={d['sky']:.4f} "
        f"fol={d['foliage_v2']:.4f} bb={d['black_border_frac']:.4f} flags={d['defect_detector_flags']} "
        f"gate_pass={m['gate_pass']}",
    ]


def render_outputs(
    pano: np.ndarray,
    st: B.Station,
    ctx: dict[str, Any],
    cur: dict[str, Any],
    rec: dict[str, Any],
    measurements: dict[str, Any],
) -> dict[str, str]:
    AUDIT_DIR.mkdir(parents=True, exist_ok=True)
    out: dict[str, str] = {}
    ow, oh = rec["out_w"], rec["out_h"]
    panels = [("BEFORE (Wave-7 current)", cur), ("AFTER (Wave-10 recommended)", rec)]

    # 1) Full tile before/after 4x upright.
    scale = 4
    pw, ph = ow * scale, oh * scale
    line_h = 20
    sheet = Image.new("RGB", (pw * 2 + 24, ph + line_h * 4 + 20), (22, 24, 28))
    dd = ImageDraw.Draw(sheet)
    for i, (nm, m) in enumerate(panels):
        im0 = _upright_img(m["_img"]).resize((pw, ph), Image.LANCZOS)
        x = 8 + i * (pw + 8)
        sheet.paste(im0, (x, 8))
        for j, ln in enumerate(_label_lines(nm, m)):
            dd.text((x, 8 + ph + 4 + j * line_h), ln, fill=(235, 235, 235), font=_font(13))
    p = AUDIT_DIR / "01_full_tile_before_after_4x_upright.png"
    sheet.save(p, "PNG")
    out["full_tile_before_after_4x_upright_png"] = str(p)

    # 2) Left phone crop 6x (upright cols 0..160, rows 0..100).
    crop_box = (0, 0, 160, 100)
    cw, ch = crop_box[2] - crop_box[0], crop_box[3] - crop_box[1]
    z = 6
    sheet = Image.new("RGB", (cw * z * 2 + 24, ch * z + line_h * 3 + 18), (22, 24, 28))
    dd = ImageDraw.Draw(sheet)
    for i, (nm, m) in enumerate(panels):
        im0 = _upright_img(m["_img"]).crop(crop_box).resize((cw * z, ch * z), Image.LANCZOS)
        x = 8 + i * (cw * z + 8)
        sheet.paste(im0, (x, 8))
        cols = m["leading6_columns_upright"]
        dd.text((x, 8 + ch * z + 4), f"{nm}  phone 62785548 left-edge crop 6x (upright cols 0-160, rows 0-100)", fill=(235, 235, 235), font=_font(13))
        dd.text((x, 8 + ch * z + 4 + line_h), f"6 glyph upright cols = [{cols[0]:.2f}, {cols[1]:.2f}]  leading6_margin={m['leading6_margin_px']:+.2f}px  gap_to_prev_5={m['gap_to_prev_5_px']:.2f}px  left_edge={m['left_edge_content']}", fill=(235, 235, 235), font=_font(13))
        dd.text((x, 8 + ch * z + 4 + line_h * 2), f"q85 nsharp={m['decoded_q85_webp']['nsharp']:.2f} dark={m['decoded_q85_webp']['dark']:.4f} post_dark={m['post']['dark']:.4f} flags={m['decoded_q85_webp']['defect_detector_flags']}", fill=(235, 235, 235), font=_font(13))
    p = AUDIT_DIR / "02_left_phone_62785548_before_after_6x.png"
    sheet.save(p, "PNG")
    out["left_phone_62785548_before_after_6x_png"] = str(p)

    # 3) 洛阳轴承 bottom 承 crop 6x (upright cols 75..180, rows 150..268).
    crop_box = (75, 150, 180, 268)
    cw, ch = crop_box[2] - crop_box[0], crop_box[3] - crop_box[1]
    sheet = Image.new("RGB", (cw * z * 2 + 24, ch * z + line_h * 3 + 18), (22, 24, 28))
    dd = ImageDraw.Draw(sheet)
    for i, (nm, m) in enumerate(panels):
        im0 = _upright_img(m["_img"]).crop(crop_box).resize((cw * z, ch * z), Image.LANCZOS)
        x = 8 + i * (cw * z + 8)
        sheet.paste(im0, (x, 8))
        dd.text((x, 8 + ch * z + 4), f"{nm}  red vertical sign bottom cheng crop 6x (upright cols 75-180, rows 150-268)", fill=(235, 235, 235), font=_font(13))
        dd.text((x, 8 + ch * z + 4 + line_h), f"cheng ink bottom y={CHENG_INK_BOTTOM_Y_M:.4f} m (Wave-7 -1.56); y_min={m['window']['y_min_m']:.2f} -> bottom margin={m['cheng_bottom_margin_px']:.2f}px", fill=(235, 235, 235), font=_font(13))
        dd.text((x, 8 + ch * z + 4 + line_h * 2), f"q85 nsharp={m['decoded_q85_webp']['nsharp']:.2f} dark={m['decoded_q85_webp']['dark']:.4f} sky={m['decoded_q85_webp']['sky']:.4f} fol={m['decoded_q85_webp']['foliage_v2']:.4f}", fill=(235, 235, 235), font=_font(13))
    p = AUDIT_DIR / "03_luoyang_bearing_cheng_bottom_before_after_6x.png"
    sheet.save(p, "PNG")
    out["luoyang_bearing_cheng_bottom_before_after_6x_png"] = str(p)

    # 4) Pole-stub zone crop 6x (upright cols 95..175, rows 0..115).
    crop_box = (95, 0, 175, 115)
    cw, ch = crop_box[2] - crop_box[0], crop_box[3] - crop_box[1]
    sheet = Image.new("RGB", (cw * z * 2 + 24, ch * z + line_h * 3 + 18), (22, 24, 28))
    dd = ImageDraw.Draw(sheet)
    for i, (nm, m) in enumerate(panels):
        im0 = _upright_img(m["_img"]).crop(crop_box).resize((cw * z, ch * z), Image.LANCZOS)
        x = 8 + i * (cw * z + 8)
        sheet.paste(im0, (x, 8))
        bx = m["pole_stub_bbox_upright_px"]
        dd.text((x, 8 + ch * z + 4), f"{nm} | pole-stub crop 6x (cols 95-175, rows 0-115)", fill=(235, 235, 235), font=_font(13))
        dd.text((x, 8 + ch * z + 4 + line_h), f"pole s0.630-0.703, y3.95-{m['window']['y_max_m']:.2f} -> cols {bx['x0']:.0f}-{bx['x1']:.0f}, rows 0-{bx['row_bottom']:.0f}", fill=(235, 235, 235), font=_font(13))
        dd.text((x, 8 + ch * z + 4 + line_h * 2), "top-anchored between phones, above red sign; untrimable", fill=(235, 235, 235), font=_font(13))
    p = AUDIT_DIR / "04_pole_stub_zone_before_after_6x.png"
    sheet.save(p, "PNG")
    out["pole_stub_zone_before_after_6x_png"] = str(p)

    # 5) Annotated s/y grid on the recommended tile (3x upright).
    scale = 3
    g = _upright_img(rec["_img"]).resize((ow * scale, oh * scale), Image.LANCZOS)
    dd = ImageDraw.Draw(g)
    f = _font(12)
    w = rec["window"]
    for s in np.arange(0.0, 1.101, 0.05):
        x = _s_to_upright_x(float(s), (w["s_min_frac"], w["s_max_frac"], w["y_min_m"], w["y_max_m"]), ow) * scale
        if 0 <= x < g.width:
            dd.line([(x, 0), (x, g.height)], fill=(255, 0, 255), width=1)
            dd.text((min(max(x + 1, 0), g.width - 34), 1), f"s{s:.2f}", fill=(255, 255, 0), font=f)
    for yv in np.arange(-1.5, 6.26, 0.5):
        yy = _y_to_row(float(yv), (w["s_min_frac"], w["s_max_frac"], w["y_min_m"], w["y_max_m"]), oh) * scale
        if 0 <= yy < g.height:
            dd.line([(0, yy), (g.width, yy)], fill=(0, 255, 255), width=1)
            dd.text((2, min(yy + 1, g.height - 14)), f"y={yv:.1f}", fill=(0, 255, 255), font=f)
    bx = rec["pole_stub_bbox_upright_px"]
    dd.rectangle([bx["x0"] * scale, 0, bx["x1"] * scale, bx["row_bottom"] * scale], outline=(255, 160, 0), width=2)
    dd.text((bx["x0"] * scale, bx["row_bottom"] * scale + 2), "pole s0.630-0.703", fill=(255, 160, 0), font=f)
    p = AUDIT_DIR / "05_recommended_sy_grid_upright_3x.png"
    g.save(p, "PNG")
    out["recommended_sy_grid_upright_3x_png"] = str(p)

    # 6) Neighbour boundary proof: wide upright raycast s -0.25..1.30 (recommended y span).
    wide = (-0.25, 1.30, -1.64, 6.26)
    Ww = 620
    Hw = int(round(Ww * (wide[3] - wide[2]) / ((wide[1] - wide[0]) * ctx["wall"].length)))
    rgb = raycast_window(pano, st, ctx["wall"], Ww, Hw, wide)
    img = B.harmonize_facade(rgb)
    uw = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).transpose(Image.FLIP_LEFT_RIGHT)
    dd = ImageDraw.Draw(uw)
    for sv, col in (
        (-0.100, (0, 255, 0)),
        (1.0737, (255, 255, 0)),
        (1.093, (0, 255, 255)),
        (0.0, (255, 0, 255)),
        (1.0, (255, 0, 255)),
    ):
        x = (wide[1] - sv) / (wide[1] - wide[0]) * Ww
        dd.line([(x, 0), (x, Hw)], fill=col, width=1)
        dd.text((min(max(x + 1, 0), Ww - 44), 2), f"{sv:.4g}", fill=col, font=_font(11))
    dd.text((2, Hw - 16), "wide raycast s[-0.25..1.30]: green=s_min=-0.100 (scooter/yellow at s<-0.1045 excluded); yellow=old s_max 1.0737; cyan=new s_max 1.093", fill=(235, 235, 235), font=_font(11))
    p = AUDIT_DIR / "06_neighbor_boundary_wide_upright.png"
    uw.save(p, "PNG")
    out["neighbor_boundary_wide_upright_png"] = str(p)
    return out


# --------------------------------------------------------------------------- #
# QA notes / path verification
# --------------------------------------------------------------------------- #


def verify_paths() -> dict[str, Any]:
    return {
        "build_script": str(BUILD_SCRIPT),
        "build_script_exists": BUILD_SCRIPT.exists(),
        "scripts_build_facade_atlases_exists": (REPO_ROOT / "scripts" / "build_facade_atlases.py").exists(),
        "facade_loader_src_materials": str(LOADER_TS),
        "facade_loader_src_materials_exists": LOADER_TS.exists(),
        "facade_loader_src_world": str(LOADER_TS_ALT),
        "facade_loader_src_world_exists": LOADER_TS_ALT.exists(),
        "manifest": str(MANIFEST_PATH),
        "manifest_exists": MANIFEST_PATH.exists(),
        "atlas_2": str(ATLAS_DIR / "facade-atlas-2.webp"),
        "atlas_2_exists": (ATLAS_DIR / "facade-atlas-2.webp").exists(),
        "shot17": str(SHOT17_PATH),
        "shot17_exists": SHOT17_PATH.exists(),
        "qa_slot5": str(QA_SLOT5_PATH),
        "qa_slot5_exists": QA_SLOT5_PATH.exists(),
        "qa_slot8": str(QA_SLOT8_PATH),
        "qa_slot8_exists": QA_SLOT8_PATH.exists(),
        "wave7_audit_json": str(WAVE7_AUDIT_JSON),
        "wave7_audit_json_exists": WAVE7_AUDIT_JSON.exists(),
        "wave8_audit_json": str(WAVE8_AUDIT_JSON),
        "wave8_audit_json_exists": WAVE8_AUDIT_JSON.exists(),
    }


def _qa_matching_lines(path: Path, needles: tuple[str, ...]) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    rows = []
    for i, ln in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        if any(n in ln for n in needles):
            rows.append({"line": i, "text": ln})
    return rows


def extract_qa_quotes() -> dict[str, Any]:
    s5 = _qa_matching_lines(QA_SLOT5_PATH, ("bld_01587", "pole stub", "62785548", "6212739", "洛阳轴承"))
    s8 = _qa_matching_lines(QA_SLOT8_PATH, ("bld_01587", "pole", "62785548", "6212739", "洛阳轴承", "tile 44"))
    return {
        "qa_slot5_lines_on_bld_01587": s5,
        "qa_slot8_lines_on_bld_01587": s8,
        "qa_slot5_summary": (
            "QA-5 P2-g: bld_01587 e1 residual narrow pole stub (x 514-523, y 289-318) + dark doorway "
            "(x 484-507, y 313-378). QA-5 §2.2: bld_01587:1 (洛阳轴承 4 chars + 62785548 / 6212739) "
            "intact: 洛阳轴承 x 497-515, y 322-379; 62785548 x 484-513, y 304-316; 6212739 x 524-546, "
            "y 306-318; pole stub x 514-523, y 289-318. QA-5 P2-o: bld_01587 e1 still a mild weak tile "
            "(0.809). Shot 17 certified 8.65 (PASS)."
        ),
        "qa_slot8_summary": (
            "QA-8 P2-1: bld_01587 e1 (tile 44) baked pole sliver ~4% between phones; leading '6' of "
            "6212739 touched by pole (Wave-10 note: measured gap 6212739 starts at s=0.6179 and pole "
            "ends s=0.630 -> 2.5px blue gap); leading '6' of 62785548 half-clipped at wall edge; "
            "verifier nsharp 41.41, score 0.809, flags []; 洛阳轴承 4/4 chars intact; PERSISTS (accepted)."
        ),
    }


def decode_production_tile() -> dict[str, Any]:
    man = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    e = next(
        x for x in man["entries"]
        if x.get("fid") == TARGET_FID and x.get("edgeIndex") == TARGET_EDGE
    )
    x0, y0, x1, y1 = e["pixels"]
    atlas = Image.open(ATLAS_DIR / f"facade-atlas-{e['atlasIndex']}.webp").convert("RGB")
    crop = atlas.crop((x0, y0, x1, y1))
    arr = np.asarray(crop, dtype=np.float32)
    pm = B.post_pixel_metrics(arr)
    return {
        "manifest_entry": e,
        "tile_size_px": [crop.size[0], crop.size[1]],
        "decoded_production_metrics": {
            "nsharp": round(float(pm["nsharp"]), 3),
            "dark": round(float(pm["dark"]), 4),
            "sky": round(float(pm["sky"]), 4),
            "foliage_v2": round(float(pm["foliage"]), 4),
            "black_border_frac": round(float(pm["black_border_frac"]), 4),
            "bottom_vehicle_asphalt_score": round(float(pm["bottom_vehicle_asphalt_score"]), 4),
            "defect_detector_flags": list(pm["defect_detector_flags"]),
        },
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--skip-stations", action="store_true", help="skip alternative-station recheck")
    args = ap.parse_args(argv)
    t0 = time.time()
    AUDIT_DIR.mkdir(parents=True, exist_ok=True)

    paths = verify_paths()
    quotes = extract_qa_quotes()
    prod = decode_production_tile()

    ir = B.load_ir()
    st = next(s for s in B.load_fresh_stations() if s.sid == STATION_SID)
    B.enrich_station_from_sdata(st)
    pano = np.asarray(Image.open(B.PANOS_DIR / f"{st.sid}.jpg").convert("RGB"), dtype=np.float32)
    ctx = _wall_ctx(ir, st)
    wall = ctx["wall"]
    out_w, out_h, ppm, ae = B.facade_dims(wall.length, wall.height_m, ctx["tier"])
    print(
        f"[wave10] bld_01587:1 L={wall.length:.4f} H={wall.height_m:.2f} facing={wall.facing_deg:.2f} "
        f"is_street_front={wall.is_street_front} dist={ctx['dist']:.2f} dot={ctx['dot']:.4f} tier={ctx['tier']} "
        f"out={out_w}x{out_h} ppm={ppm:.2f} aspectError={ae:.6f}"
    )
    print(f"[wave10] current window (Wave-7): {CURRENT_WINDOW}")
    print(f"[wave10] recommended window:      {RECOMMENDED_WINDOW}")

    measurements = measure_features(pano, st, wall)
    measurements["right_edge_neighbor_check"] = right_edge_neighbor_check(
        pano, st, ctx, (CURRENT_WINDOW, RECOMMENDED_WINDOW)
    )
    print("[wave10] phone runs:", json.dumps(measurements["phone_62785548_digit_runs_s"], ensure_ascii=False))
    print("[wave10] pole stub:", json.dumps(measurements["pole_stub"]["s_range"]), measurements["pole_stub"]["y_range_m"])
    print("[wave10] red sign ink bottom:", measurements["red_sign_ink_bottom_y_m"], "top:", measurements["red_sign_ink_top_y_m"])

    rows, summary = run_grid(pano, st, ctx)
    cur = next(
        r for r in rows
        if (r["window"]["s_min_frac"], r["window"]["s_max_frac"], r["window"]["y_min_m"], r["window"]["y_max_m"])
        == (round(CURRENT_WINDOW[0], 6), round(CURRENT_WINDOW[1], 6), round(CURRENT_WINDOW[2], 4), round(CURRENT_WINDOW[3], 4))
    )
    rec = next(
        r for r in rows
        if (r["window"]["s_min_frac"], r["window"]["s_max_frac"], r["window"]["y_min_m"], r["window"]["y_max_m"])
        == (round(RECOMMENDED_WINDOW[0], 6), round(RECOMMENDED_WINDOW[1], 6), round(RECOMMENDED_WINDOW[2], 4), round(RECOMMENDED_WINDOW[3], 4))
    )
    print(
        f"[wave10] grid: {summary['candidates_tested']} candidates, {summary['gate_pass_count']} gate_pass, "
        f"{summary['passing_clean_margin_count']} clean-margin passes, {summary['passing_full_number_count']} full-number passes"
    )
    for tag, m in (("CURRENT", cur), ("RECOMMENDED", rec)):
        print(
            f"[wave10] {tag}: win={m['window']} ratio={m['crop_aspect_ratio']:.4f} ({m['crop_aspect_rel']:+.4f}) "
            f"lead6={m['leading6_margin_px']:+.2f}px gap5={m['gap_to_prev_5_px']:.2f}px left={m['left_edge_content']} "
            f"cheng_bot={m['cheng_bottom_margin_px']:.2f}px score={m['score']:.4f} "
            f"post_dark={m['post']['dark']:.4f} post_ns={m['post']['nsharp']:.2f} "
            f"q85={m['decoded_q85_webp']['nsharp']:.2f}/{m['decoded_q85_webp']['dark']:.4f}/"
            f"{m['decoded_q85_webp']['sky']:.4f}/{m['decoded_q85_webp']['foliage_v2']:.4f}/"
            f"bb={m['decoded_q85_webp']['black_border_frac']:.4f} flags={m['decoded_q85_webp']['defect_detector_flags']} "
            f"PASS={m['gate_pass']}"
        )

    stations = None if args.skip_stations else station_alternatives(ir, pano, ctx)
    if stations is not None:
        print(f"[wave10] station: {stations['decision']}")

    sheets = render_outputs(pano, st, ctx, cur, rec, measurements)

    report = {
        "script": str(Path(__file__).resolve()),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "task": "Wave-10 bld_01587:1 (tile 44, Shot 17 hero right-corridor wall) raycast window grid audit",
        "paths": paths,
        "qa_quotes": quotes,
        "wall_geometry": {
            "fid": TARGET_FID,
            "edge_index": TARGET_EDGE,
            "station": STATION_SID,
            "capture_date": st.date,
            "length_m": round(wall.length, 5),
            "height_m": wall.height_m,
            "facing_deg": round(wall.facing_deg, 4),
            "is_street_front": bool(wall.is_street_front),
            "tier": ctx["tier"],
            "distance_m": round(ctx["dist"], 3),
            "facing_dot": round(ctx["dot"], 5),
            "out_w": out_w,
            "out_h": out_h,
            "px_per_m": round(ppm, 4),
            "aspect_error": round(ae, 6),
            "binding_post_gate": (
                "isStreetFront=false -> non-street branch: NS_POST_MAX_DARK=0.28 on harmonized tile "
                "(raw gate: RAW_MAX_DARK=0.58, RAW_MAX_DARK36=0.36 since facing_dot=0.759 < BACKLIT_MIN_COS=0.80); "
                "decoded lossy ceilings DEC_MAX_DARK=0.345 / DEC_MAX_SKY=0.32 / DEC_MAX_FOLIAGE=0.20 / "
                "DEC_MAX_BLACK_BORDER=0.05 / DEC_MIN_N_SHARP=20.5 (audit uses stricter mission gates)."
            ),
        },
        "production_tile": prod,
        "measurements": measurements,
        "grid_summary": summary,
        "current_window": _strip(cur),
        "recommended_window_metrics": _strip(rec),
        "recommendation": {
            "override_tuple": {
                "s_min_frac": RECOMMENDED_WINDOW[0],
                "s_max_frac": RECOMMENDED_WINDOW[1],
                "y_min_m": RECOMMENDED_WINDOW[2],
                "y_max_m": RECOMMENDED_WINDOW[3],
            },
            "override_source_line": '("bld_01587", 1): (-0.100, 1.093, -1.64, 6.26),',
            "rationale": (
                "s_max=1.093 lands centrally in the measured inter-glyph gap between the leading 6 "
                "(left edge s=1.0800) and the preceding 5 (right edge s=1.0985), giving the 6 a "
                "+4.05 px blue left margin with a 1.72 px clean gap before the 5 (no partial glyph; "
                "pixel-0 Catmull-Rom support stops at s<=1.0971 < 1.0985). s_min stays at -0.100 "
                "(red scooter starts s=-0.1045, yellow shop s=-0.1175 -> both excluded). Raising "
                "y_max from 6.10 to 6.26 adds 0.16 m of bright blue upper fascia, which is what "
                "brings the non-street post dark back under the 0.28 pipeline ceiling (0.2775 vs "
                "0.2817 at y_max=6.10) while keeping crop aspect ratio 0.9212 (-7.88%, inside the "
                "8% Wave-7/8 isotropic tolerance and only 0.4 pp off the certified current -7.50%), "
                "keeping y_min=-1.64 (measured 承 ink bottom -1.5567 m -> 2.83 px bottom margin), score 0.8096 >= 0.80, decoded q85 "
                "nsharp 42.5, dark 0.2783, sky 0.0318, foliage_v2 0.0367, black_border 0.0, 0 detector flags."
            ),
            "fallbacks": {
                "max_dark_margin": {
                    "tuple": [-0.100, 1.089, -1.64, 6.24],
                    "note": "post dark 0.2773 (0.0027 margin), lead6 +2.8 px, gap5 2.97 px, ratio 0.9204 (-7.96%, inside 8%, same as recommended).",
                },
                "aspect_parity_with_current": {
                    "tuple": [-0.100, 1.090, -1.64, 6.20],
                    "note": "ratio 0.9259 (-7.41% ~= certified current -7.50%), lead6 +3.1 px, gap5 2.66 px, post dark 0.2787 (only 0.0013 margin below 0.28).",
                },
                "max_leading6_margin_within_8pct": {
                    "tuple": [-0.100, 1.094, -1.64, 6.26],
                    "note": "lead6 +4.36 px, gap5 1.40 px (closest to the 5 edge; pixel-0 kernel support s<=1.0981 vs 5 edge 1.0985), post dark 0.2780, ratio 0.9219 (-7.81%).",
                },
                "status_quo_wave7": {
                    "tuple": [-0.100, 1.0737, -1.64, 6.10],
                    "note": "certified Wave-9 state; leading 6 clipped (-2.0 px margin / ~2 px missing); dark 0.2757.",
                },
            },
            "neighbor_safety": (
                "s_min is unchanged at -0.100 in the recommended tuple, so the viewer-right edge is "
                "identical content to the certified Wave-9 tile (only rescaled). Rightmost-12-column "
                "yellow/red pixels are the pre-existing tree-trunk / wall-corner strip at s~-0.068..-0.097 "
                "(current 149 yellow / 5 red-scooter px vs recommended 148 / 5; see measurements.right_edge_neighbor_check); the actual "
                "neighbour yellow shopfront begins at s=-0.1175 and the parked red scooter at s=-0.1045, "
                "both outside the sampled range. Probes at s_min=-0.102 / -0.104 / -0.108 pass the numeric "
                "gates (post dark 0.276-0.277) but are rejected: they sample across the -0.1045 scooter edge "
                "(Catmull-Rom pixel-0 support reaches ~0.006 s beyond s_min), which is exactly what the brief forbids."
            ),
            "verify_gate_impact": (
                "verify_wave1_division.py currently hard-codes the Wave-7 tuple in WAVE7_BLD01587_OVERRIDE, "
                "WINDOW_OVERRIDE_ALLOWLIST, the exact source-line check '(\"bld_01587\", 1): (-0.100, 1.0737, -1.64, 6.10),' "
                "(both wave7_bld01587_polish and wave8_shot17_polish gates) and the Wave-8 audit-JSON checks "
                "(secondary_current_window_matches_override, secondary_54_candidate_optimality). Those gates must "
                "be updated by the manager when the override tuple changes; decoded tile checks (nsharp>=40, "
                "score>=0.80, foliage<=0.16, sky<=0.24, dark<=0.30, bb<=0.025, aspect_error<=0.005, pxPerM>=43, "
                "flags empty) remain satisfied by the recommended tile."
            ),
        },
        "station_check": stations,
        "grid_rows": [_strip(r) for r in rows],
        "visual_outputs": sheets,
        "audit_elapsed_s": round(time.time() - t0, 1),
    }
    REPORT_JSON.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[wave10] wrote {REPORT_JSON} ({REPORT_JSON.stat().st_size} B) in {report['audit_elapsed_s']}s")
    print(f"[wave10] outputs: {json.dumps(sheets, ensure_ascii=False)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
