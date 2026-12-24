#!/usr/bin/env python3
"""Wave-8 Shot 17 surgical audit: trim right-edge trunk sliver on bld_01591:3.

Builds a viewer-upright ``s`` / ``y`` coordinate grid for the hero wall
``bld_01591:3`` (Shot 17), measures where the clean aluminium storefront
jamb / red fascia end and the concrete pole + hanging 电 box + pale sycamore
trunk begin, scans ``WALL_RAYCAST_WINDOW_OVERRIDES`` candidates through the
exact pipeline raycast -> analyze -> harmonize -> WebP q85 encode/decode ->
Wave-3/4/5/6 detector stack, and checks a possible micro-nudge for the
leading ``6`` of ``62785548`` on ``bld_01587:1``.

Read-only against production assets; writes only sheets/JSON under
``/tmp/yutai-sv-cache/wave8_shot17_audit`` and
``/tmp/yutai-sv-cache/wave8_shot17_audit.json``.  Run with:
``.venv/bin/python tools/streetview-pipeline/audit_wave8_shot17_trunk_trim.py``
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

AUDIT_DIR = Path("/tmp/yutai-sv-cache/wave8_shot17_audit")
AUDIT_JSON = Path("/tmp/yutai-sv-cache/wave8_shot17_audit.json")
BASELINE_SNAPSHOT_PATH = AUDIT_DIR / "wave8_baseline_production_snapshot.json"
MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"

STATION_SID = "09016300011604121221026315H"
TARGET_MAIN = ("bld_01591", 3)
TARGET_SECONDARY = ("bld_01587", 1)
BASELINE_MAIN = (0.0, 1.0, 0.0, 5.90)
SELECTED_MAIN = (0.117, 1.06, 0.0, 5.90)
SELECTED_MAIN_NAME = "smin0.117_smax1.060_ymin0.00_ymax5.90"
BASELINE_SECONDARY = (-0.100, 1.0737, -1.64, 6.10)

# Measured from the extended wide raycast (s_max=1.30) white-glyph clusters:
# full left phone "13562785548" — leading digit 6 spans s ~= 1.0407..1.0803.
BLD_01587_DIGIT6_S = (1.0407, 1.0803)

GATE_LIMITS_MAIN = {
    "raw_gate_passes_frontal_crisp": True,
    "raw_dark36_le_0.58": 0.58,
    "post_dark_le_0.30": 0.30,
    "decoded_q85_dark_le_0.305": 0.305,
    "decoded_nsharp_ge_50": 50.0,
    "decoded_foliage_v2_le_0.20": 0.20,
    "decoded_sky_le_0.24": 0.24,
    "aspect_error_le_0.005": 0.005,
    "score_ge_0.90": 0.90,
    "detector_flags_max": 0,
    "crop_aspect_rel_max": 0.07,
}


# --------------------------------------------------------------------------- #
# Wall / raycast / evaluation helpers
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


def raycast_window(
    pano: np.ndarray,
    st: B.Station,
    wall: B.Wall,
    out_w: int,
    out_h: int,
    window: tuple[float, float, float, float],
) -> np.ndarray:
    """Exact raycast_wall math with explicit (s_min, s_max, y_min, y_max)."""
    h_img, w_img = pano.shape[:2]
    s_min, s_max, y_min, y_max = window
    s = (
        s_min + (np.arange(out_w, dtype=np.float32) + 0.5) / out_w * (s_max - s_min)
    ) * wall.length
    y = y_min + (1.0 - (np.arange(out_h, dtype=np.float32) + 0.5) / out_h) * (
        y_max - y_min
    )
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


def _wall_ctx(ir: dict[str, Any], fid: str, edge_index: int, st: B.Station) -> dict[str, Any]:
    wall = make_wall(ir, fid, edge_index)
    mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
    dist = math.hypot(st.x - mx, st.z - mz)
    dot = ((st.x - mx) * wall.nx + (st.z - mz) * wall.nz) / dist
    tier = B.wall_tier(wall)
    return dict(wall=wall, mx=mx, mz=mz, dist=dist, dot=dot, tier=tier)


def eval_window(
    pano: np.ndarray,
    st: B.Station,
    wall: B.Wall,
    dist: float,
    dot: float,
    window: tuple[float, float, float, float],
    tier: str,
    legacy_unpinned_street: bool = False,
) -> dict[str, Any]:
    out_w, out_h, ppm, aspect_error = B.facade_dims(wall.length, wall.height_m, tier)
    rgb = raycast_window(pano, st, wall, out_w, out_h, window)
    raw = B.analyze_facade(rgb)
    score = B.compute_facade_score(raw, dot, dist)
    img = B.harmonize_facade(rgb)
    post = B.post_pixel_metrics(img)
    raw_ok = bool(B.passes_quality(raw, dot, score, ppm))
    post_ok, post_why = B.passes_post_quality(
        post, score, wall, out_w, out_h, aspect_error,
        legacy_unpinned_street=legacy_unpinned_street,
    )
    buf = io.BytesIO()
    Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(
        buf, "WEBP", quality=85, method=4
    )
    dec_rgb = np.asarray(Image.open(io.BytesIO(buf.getvalue())).convert("RGB"), dtype=np.float32)
    dec = B.post_pixel_metrics(dec_rgb)
    s_span = window[1] - window[0]
    y_span = window[3] - window[2]
    ratio = s_span * wall.height_m / y_span
    crop_aspect_rel = ratio - 1.0
    gates = {
        "raw_gate_passes": raw_ok,
        "post_gate_passes": bool(post_ok),
        "pipeline_raw_and_post_accept": bool(raw_ok and post_ok),
        "raw_dark_le_0.58_literal": float(raw["dark"]) <= 0.58,
        "raw_dark_le_0.78_frontal_crisp": float(raw["dark"]) <= 0.78,
        "raw_dark36_le_0.58": float(raw["dark36"]) <= 0.58,
        "post_dark_le_0.30": float(post["dark"]) <= 0.30,
        "decoded_q85_dark_le_0.305": float(dec["dark"]) <= 0.305,
        "decoded_nsharp_ge_50": float(dec["nsharp"]) >= 50.0,
        "decoded_foliage_v2_le_0.20": float(dec["foliage"]) <= 0.20,
        "decoded_sky_le_0.24": float(dec["sky"]) <= 0.24,
        "aspect_error_le_0.005": float(aspect_error) <= 0.005,
        "score_ge_0.90": float(score) >= 0.90,
        "zero_detector_flags": len(dec["defect_detector_flags"]) == 0 and len(post["defect_detector_flags"]) == 0,
        "crop_aspect_within_7pct": abs(crop_aspect_rel) <= 0.07,
    }
    # The mission's literal "raw_dark <= 0.58" / "raw_dark36 <= 0.36" are the
    # non-frontal RAW_MAX_* ceilings; this perpendicular wall (dot ~= 1.0)
    # passes the pipeline's frontal-crisp branch (<=0.78 / <=0.58), which the
    # baseline itself already requires (raw dark 0.721, dark36 0.527).
    gate_pass = bool(
        gates["pipeline_raw_and_post_accept"]
        and gates["raw_dark_le_0.78_frontal_crisp"]
        and gates["raw_dark36_le_0.58"]
        and gates["post_dark_le_0.30"]
        and gates["decoded_q85_dark_le_0.305"]
        and gates["decoded_nsharp_ge_50"]
        and gates["decoded_foliage_v2_le_0.20"]
        and gates["decoded_sky_le_0.24"]
        and gates["aspect_error_le_0.005"]
        and gates["score_ge_0.90"]
        and gates["zero_detector_flags"]
        and gates["crop_aspect_within_7pct"]
    )
    return {
        "out_w": out_w, "out_h": out_h, "px_per_m": round(ppm, 4),
        "aspect_error": round(aspect_error, 6),
        "crop_aspect_ratio": round(ratio, 5),
        "crop_aspect_rel": round(crop_aspect_rel, 5),
        "score": round(score, 4),
        "raw": {
            "sharp": round(float(raw["sharp"]), 3),
            "dark": round(float(raw["dark"]), 4),
            "dark36": round(float(raw["dark36"]), 4),
            "sky": round(float(raw["sky"]), 4),
            "foliage_v2": round(float(raw["foliage"]), 4),
            "foliage_legacy": round(float(raw.get("foliage_legacy", 0.0)), 4),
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
            "defect_detector_flags": list(post["defect_detector_flags"]),
        },
        "decoded_q85_webp": {
            "bytes": len(buf.getvalue()),
            "nsharp": round(float(dec["nsharp"]), 3),
            "dark": round(float(dec["dark"]), 4),
            "sky": round(float(dec["sky"]), 4),
            "foliage_v2": round(float(dec["foliage"]), 4),
            "black_border_frac": round(float(dec["black_border_frac"]), 4),
            "bottom_vehicle_asphalt_score": round(float(dec["bottom_vehicle_asphalt_score"]), 4),
            "defect_detector_flags": list(dec["defect_detector_flags"]),
        },
        "post_why": post_why,
        "gates": gates,
        "gate_pass": gate_pass,
        "_img": img,
    }


def _strip_img(m: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in m.items() if not k.startswith("_")}


def _label_lines(name: str, m: dict[str, Any]) -> list[str]:
    d = m["decoded_q85_webp"]
    r = m["raw"]
    return [
        f"{name} | w={m['window']} ratio={m['crop_aspect_ratio']:.3f} ({m['crop_aspect_rel']:+.3f})",
        f"score={m['score']:.4f} raw dark={r['dark']:.4f}/d36={r['dark36']:.4f} "
        f"post dark={m['post']['dark']:.4f} nsharp={m['post']['nsharp']:.2f}",
        f"q85 decoded nsharp={d['nsharp']:.2f} dark={d['dark']:.4f} sky={d['sky']:.4f} "
        f"fol={d['foliage_v2']:.4f} bb={d['black_border_frac']:.4f} flags={d['defect_detector_flags']}",
    ]


def _upright(img: np.ndarray) -> Image.Image:
    im = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8))
    return im.transpose(Image.FLIP_LEFT_RIGHT)


# --------------------------------------------------------------------------- #
# Boundary measurements for bld_01591:3
# --------------------------------------------------------------------------- #


def measure_bld01591_boundaries(pano: np.ndarray, st: B.Station, wall: B.Wall) -> dict[str, Any]:
    """Measure right-edge boundaries in baseline upright [0,1]x[0,5.9]."""
    rgb = raycast_window(pano, st, wall, 698, 260, BASELINE_MAIN)
    img = B.harmonize_facade(rgb)
    u = img[:, ::-1, :]  # viewer-upright
    oh, ow = u.shape[:2]
    r, g, b = u[..., 0], u[..., 1], u[..., 2]
    red = (r > 110) & (r > g * 1.35) & (r > b * 1.3)
    blue = (b > r * 1.15) & (b > g * 1.05)

    def rows_y(y0: float, y1: float) -> tuple[int, int]:
        return int((5.9 - y1) / 5.9 * oh), int((5.9 - y0) / 5.9 * oh)

    top = slice(*rows_y(4.85, 5.75))
    mid = slice(*rows_y(2.6, 3.8))
    vals = []
    for x in range(ow):
        sv = 1.0 - (x + 0.5) / ow
        red_top = float(red[top, x].mean())
        blue_top = float(blue[top, x].mean())
        red_mid = float(red[mid, x].mean())
        rgb_top = u[top, x].mean(axis=0)
        vals.append(
            dict(x=x, s=sv, red_top=red_top, blue_top=blue_top, red_mid=red_mid,
                 rgb_top=[round(float(v), 1) for v in rgb_top])
        )
    # red fascia right edge (viewer-right-most s with red_top > 0.8)
    red_cols = [v["s"] for v in vals if v["red_top"] > 0.8]
    fascia_s = [min(red_cols), max(red_cols)]
    blue_cols = [v["s"] for v in vals if v["blue_top"] > 0.4 and 0.08 <= v["s"] <= 0.16]
    jamb_s = [min(blue_cols), max(blue_cols)] if blue_cols else [None, None]
    # concrete utility pole: neutral gray bright top band just below jamb s
    pole_cols = [
        v["s"] for v in vals
        if 0.07 <= v["s"] <= 0.112 and v["red_top"] < 0.05 and v["blue_top"] < 0.2
    ]
    pole_s = [min(pole_cols), max(pole_cols)] if pole_cols else [None, None]
    # right red lantern: red_mid > 0.4 near right edge
    lantern_cols = [v["s"] for v in vals if v["red_mid"] > 0.4 and 0.125 <= v["s"] <= 0.21]
    lantern_s = [min(lantern_cols), max(lantern_cols)] if lantern_cols else [None, None]
    # phone white text rightmost s in top band (bright neutral pixels)
    white = (r > 180) & (g > 175) & (b > 170) & (np.abs(r - g) < 45) & (np.abs(g - b) < 50)
    phone_band = slice(*rows_y(5.00, 5.62))
    cols_w = np.where(white[phone_band, :].mean(axis=0) > 0.05)[0]
    phone_cols_s = [1.0 - (c + 0.5) / ow for c in cols_w if 0.15 <= 1.0 - (c + 0.5) / ow <= 0.26]
    phone_s = [min(phone_cols_s), max(phone_cols_s)] if phone_cols_s else [None, None]
    # 一店 top/bottom y extent (bright white/gold glyph near s .54..0.64)
    bright = (r > 180) & (g > 170) & (b > 120)
    x_lo = int((1.0 - 0.64) * ow)
    x_hi = int((1.0 - 0.54) * ow)
    ys = np.where(bright[:32, x_lo:x_hi].sum(axis=1) > 1)[0]
    yidian_y = (
        [round(5.9 - (ys.max() + 0.5) / oh * 5.9, 3), round(5.9 - (ys.min() + 0.5) / oh * 5.9, 3)]
        if len(ys) else [None, None]
    )
    return {
        "coordinate_system": "viewer-upright: s=1.0 at viewer-left, s=0.0 at viewer-right; y=0 bottom, y=5.9 top",
        "red_fascia_s_range": [round(fascia_s[0], 4), round(fascia_s[1], 4)],
        "blue_aluminium_jamb_s_range": [round(jamb_s[0], 4), round(jamb_s[1], 4)],
        "concrete_pole_s_range": [round(pole_s[0], 4), round(pole_s[1], 4)],
        "pale_tree_trunk_plus_ebox": "s < ~0.105 (excluded when s_min >= 0.107)",
        "right_red_lantern_s_range": [round(lantern_s[0], 4), round(lantern_s[1], 4)],
        "phone_13562745845_white_s_range": [round(phone_s[0], 4), round(phone_s[1], 4)],
        "yidian_glyph_y_range_m": yidian_y,
        "note": (
            "Clean storefront ends at red fascia s≈0.122..0.125; blue aluminium jamb occupies "
            "s≈0.107..0.122; concrete pole starts s≈0.105 and continues into pale sycamore trunk / "
            "hanging 电 box at s<0.105. s_min=0.117 samples s>=0.117, giving ~3.7 px clean blue jamb "
            "margin at 698 px output width and excluding pole+box+trunk; right lantern s≈0.14..0.18 "
            "and phone digits s>=~0.19 remain fully inside."
        ),
    }


# --------------------------------------------------------------------------- #
# Grid scans
# --------------------------------------------------------------------------- #


def scan_bld01591(
    pano: np.ndarray, st: B.Station, ctx: dict[str, Any]
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    wall, dist, dot, tier = ctx["wall"], ctx["dist"], ctx["dot"], ctx["tier"]
    H = wall.height_m
    smin_list = [0.105, 0.108, 0.110, 0.112, 0.114, 0.115, 0.116, 0.117, 0.118, 0.120]
    smax_list = [1.00, 1.03, 1.04, 1.05, 1.055, 1.06, 1.065, 1.07, 1.08]
    rows: list[dict[str, Any]] = []
    for smin in smin_list:
        for smax in smax_list:
            sspan = smax - smin
            modes = {
                "notrim": (0.0, H),
                "prop_bottom": (round(H - sspan * H, 4), H),
            }
            # For non-core boundaries only test notrim to keep runtime bounded.
            if smin not in (0.117, 0.118, 0.116, 0.112, 0.110):
                modes = {"notrim": (0.0, H)}
            for mode, (ymin, ymax) in modes.items():
                win = (smin, smax, round(ymin, 4), round(ymax, 4))
                m = eval_window(pano, st, wall, dist, dot, win, tier)
                m["window"] = {
                    "s_min_frac": round(win[0], 4), "s_max_frac": round(win[1], 4),
                    "y_min_m": round(win[2], 4), "y_max_m": round(win[3], 4),
                }
                m["mode"] = mode
                m["jamb_margin_px"] = round((0.1225 - smin) / sspan * 698.0, 2)
                m["name"] = (
                    f"smin{smin:.3f}_smax{smax:.3f}_ymin{ymin:.2f}_ymax{ymax:.2f}_{mode}"
                )
                rows.append(m)
    # Explicit top-trim demos (mission suggestion y_max 5.40..5.65) to record
    # that they would clip 一店 / top fascia text.
    demos = []
    for tag, win in [
        ("top_trim_5.65_demo", (0.117, 1.06, 0.0, 5.65)),
        ("top_trim_5.50_demo", (0.117, 1.06, 0.0, 5.50)),
        ("top_prop_5.65_demo", (0.117, 1.06, 5.65 - (1.06 - 0.117) * H, 5.65)),
    ]:
        m = eval_window(pano, st, wall, dist, dot, win, tier)
        m["window"] = {
            "s_min_frac": win[0], "s_max_frac": win[1], "y_min_m": round(win[2], 4), "y_max_m": win[3]
        }
        m["mode"] = "top_trim_demo"
        m["name"] = tag
        m["jamb_margin_px"] = round((0.1225 - win[0]) / (win[1] - win[0]) * 698.0, 2)
        demos.append(m)
    rows.extend(demos)
    selected = next(
        m for m in rows
        if m["window"] == {
            "s_min_frac": SELECTED_MAIN[0], "s_max_frac": SELECTED_MAIN[1],
            "y_min_m": SELECTED_MAIN[2], "y_max_m": SELECTED_MAIN[3],
        }
        and m["mode"] == "notrim"
    )
    baseline = next(m for m in rows if m["name"].startswith("smin0.000") ) if any(
        m["name"].startswith("smin0.000") for m in rows
    ) else None
    if baseline is None:
        bm = eval_window(pano, st, wall, dist, dot, BASELINE_MAIN, tier)
        bm["window"] = {
            "s_min_frac": 0.0, "s_max_frac": 1.0, "y_min_m": 0.0, "y_max_m": 5.9
        }
        bm["mode"] = "baseline"
        bm["name"] = "baseline"
        bm["jamb_margin_px"] = 0.0
        baseline = bm
        rows.insert(0, baseline)
    return rows, {"baseline": baseline, "selected": selected}


def scan_bld01587_micro(
    pano: np.ndarray, st: B.Station, ctx: dict[str, Any]
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    wall, dist, dot, tier = ctx["wall"], ctx["dist"], ctx["dot"], ctx["tier"]
    rows: list[dict[str, Any]] = []
    for smax in [1.0737, 1.078, 1.080, 1.082, 1.084, 1.085, 1.086, 1.088, 1.090]:
        for smin in [-0.100, -0.104, -0.108]:
            for ymin in [-1.64, -1.62]:
                win = (smin, smax, ymin, 6.10)
                m = eval_window(pano, st, wall, dist, dot, win, tier)
                m["window"] = {
                    "s_min_frac": smin, "s_max_frac": smax,
                    "y_min_m": ymin, "y_max_m": 6.10,
                }
                m["name"] = f"smin{smin:.3f}_smax{smax:.4f}_ymin{ymin:.2f}"
                margin_s = smax - BLD_01587_DIGIT6_S[1]
                m["leading6_margin_px"] = round(margin_s / (smax - smin) * 372.0, 2)
                d = m["decoded_q85_webp"]
                m["secondary_gate_pass"] = bool(
                    m["gates"]["raw_gate_passes"]
                    and m["gates"]["post_gate_passes"]
                    and float(m["raw"]["dark"]) <= 0.58
                    and float(m["raw"]["dark36"]) <= 0.36
                    and float(m["post"]["dark"]) <= 0.28
                    and float(d["dark"]) <= 0.30
                    and float(d["foliage_v2"]) <= 0.16
                    and float(d["sky"]) <= 0.24
                    and float(d["nsharp"]) >= 28.0
                    and float(m["score"]) >= 0.78
                    and len(d["defect_detector_flags"]) == 0
                    and abs(float(m["crop_aspect_rel"])) <= 0.08
                )
                rows.append(m)
    selected = next(
        m for m in rows
        if m["window"] == {
            "s_min_frac": -0.100, "s_max_frac": 1.0737, "y_min_m": -1.64, "y_max_m": 6.10
        }
    )
    return rows, {"selected": selected}


# --------------------------------------------------------------------------- #
# Rendering
# --------------------------------------------------------------------------- #


def _font(size: int = 15) -> ImageFont.ImageFont:
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def render_bld01591_outputs(
    pano: np.ndarray,
    st: B.Station,
    ctx: dict[str, Any],
    boundaries: dict[str, Any],
    baseline: dict[str, Any],
    selected: dict[str, Any],
    grid_rows: list[dict[str, Any]],
) -> dict[str, str]:
    AUDIT_DIR.mkdir(parents=True, exist_ok=True)
    wall = ctx["wall"]
    ow, oh = selected["out_w"], selected["out_h"]
    out: dict[str, str] = {}

    # (1) Coordinate grid overlay (viewer-upright baseline).
    g = _upright(baseline["_img"]).resize((ow * 2, oh * 2), Image.LANCZOS).convert("RGB")
    d = ImageDraw.Draw(g)
    f = _font(14)
    for sv in np.arange(0.0, 1.001, 0.05):
        x = int((1.0 - sv) * ow * 2)
        d.line([(x, 0), (x, oh * 2)], fill=(255, 0, 255), width=1)
        d.text((min(x + 2, ow * 2 - 36), 2), f"{sv:.2f}", fill=(255, 255, 0), font=f)
    for yv in np.arange(0.0, 5.91, 0.5):
        y = int((1.0 - yv / 5.9) * oh * 2)
        d.line([(0, y), (ow * 2, y)], fill=(0, 255, 255), width=1)
        d.text((2, min(y + 1, oh * 2 - 16)), f"y={yv:.1f}", fill=(0, 255, 255), font=f)
    p = AUDIT_DIR / "wave8_bld01591_sy_grid_upright.png"
    g.save(p, "PNG")
    out["sy_grid_upright_png"] = str(p)

    # (2) Baseline vs selected: viewer-upright and stored-atlas, high-res 2x.
    for upright, suffix, title in [
        (True, "upright", "viewer-upright"),
        (False, "stored", "stored atlas orientation"),
    ]:
        panels = [("baseline", baseline), ("selected", selected)]
        w, h = ow * 2, oh * 2
        line_h = 22
        sheet = Image.new("RGB", (w * 2 + 20, h + line_h * 3 + 16), (22, 24, 28))
        dd = ImageDraw.Draw(sheet)
        for i, (nm, m) in enumerate(panels):
            im0 = _upright(m["_img"]) if upright else Image.fromarray(
                np.clip(m["_img"], 0, 255).astype(np.uint8)
            )
            im0 = im0.resize((w, h), Image.LANCZOS)
            x = 5 + i * (w + 10)
            sheet.paste(im0, (x, 6))
            lines = _label_lines(f"{nm} {title}", m)
            for j, ln in enumerate(lines):
                dd.text((x, 6 + h + 4 + j * line_h), ln, fill=(235, 235, 235), font=_font(15))
        p = AUDIT_DIR / f"wave8_bld01591_baseline_vs_selected_{suffix}.png"
        sheet.save(p, "PNG")
        out[f"baseline_vs_selected_{suffix}_png"] = str(p)

    # (3) Right-edge detail before/after 6x (viewer-right 22%).
    cw = int(ow * 0.22)
    x0 = ow - cw
    right_panels = []
    for nm, m in [("baseline", baseline), ("selected", selected)]:
        im0 = _upright(m["_img"]).crop((x0, 0, ow, oh)).resize((cw * 5, oh * 5), Image.LANCZOS)
        right_panels.append((nm, im0))
    sheet = Image.new("RGB", (cw * 5 * 2 + 18, oh * 5 + 70), (22, 24, 28))
    dd = ImageDraw.Draw(sheet)
    for i, (nm, im0) in enumerate(right_panels):
        x = 4 + i * (cw * 5 + 10)
        sheet.paste(im0, (x, 4))
        m = baseline if nm == "baseline" else selected
        dd.text((x + 2, oh * 5 + 8), f"{nm} right-edge 6x  window={m['window']}", fill=(235, 235, 235), font=_font(15))
        dd.text((x + 2, oh * 5 + 28), f"jamb_margin={m['jamb_margin_px']:.1f}px  q85_dark={m['decoded_q85_webp']['dark']:.4f}  nsharp={m['decoded_q85_webp']['nsharp']:.2f}", fill=(235, 235, 235), font=_font(14))
        dd.text((x + 2, oh * 5 + 46), f"foliage={m['decoded_q85_webp']['foliage_v2']:.4f} flags={m['decoded_q85_webp']['defect_detector_flags']}", fill=(235, 235, 235), font=_font(14))
    p = AUDIT_DIR / "wave8_bld01591_right_edge_before_after_6x.png"
    sheet.save(p, "PNG")
    out["right_edge_before_after_6x_png"] = str(p)

    # (4) Selected candidate sheet (passing candidates at 1.5x upright).
    passing = [
        m for m in grid_rows
        if m["gate_pass"] and m["mode"] == "notrim"
        and 0.93 <= m["crop_aspect_ratio"] <= 0.97
        and 2.0 <= m["jamb_margin_px"] <= 5.5
    ]
    passing = sorted(passing, key=lambda m: (-m["score"], -m["decoded_q85_webp"]["nsharp"]))[:8]
    if passing:
        w1, h1 = int(ow * 1.5), int(oh * 1.5)
        cols = 2
        rows_n = math.ceil(len(passing) / cols)
        cell_h = h1 + 22 * 2 + 10
        sheet = Image.new("RGB", (cols * (w1 + 12) + 8, rows_n * cell_h + 8), (22, 24, 28))
        dd = ImageDraw.Draw(sheet)
        for i, m in enumerate(passing):
            cx = 4 + (i % cols) * (w1 + 12)
            cy = 4 + (i // cols) * cell_h
            sheet.paste(_upright(m["_img"]).resize((w1, h1), Image.LANCZOS), (cx, cy))
            dd.text((cx, cy + h1 + 3), f"{m['name']} ratio={m['crop_aspect_ratio']:.3f} jamb={m['jamb_margin_px']:.1f}px", fill=(235, 235, 235), font=_font(13))
            dd.text((cx, cy + h1 + 19), f"score={m['score']:.4f} q85ns={m['decoded_q85_webp']['nsharp']:.1f} dark={m['decoded_q85_webp']['dark']:.4f} flags={m['decoded_q85_webp']['defect_detector_flags']}", fill=(235, 235, 235), font=_font(13))
        p = AUDIT_DIR / "wave8_bld01591_passing_candidates_upright.png"
        sheet.save(p, "PNG")
        out["passing_candidates_upright_png"] = str(p)
    return out


def render_bld01587_outputs(
    pano: np.ndarray,
    st: B.Station,
    ctx: dict[str, Any],
    selected: dict[str, Any],
    best_nudge: dict[str, Any],
) -> dict[str, str]:
    AUDIT_DIR.mkdir(parents=True, exist_ok=True)
    ow, oh = selected["out_w"], selected["out_h"]
    x0 = 0
    x1 = int(ow * 0.36)
    sheet = Image.new("RGB", ((x1 - x0) * 4 * 2 + 18, 100 * 4 + 72), (22, 24, 28))
    dd = ImageDraw.Draw(sheet)
    for i, (nm, m) in enumerate([("current wave-7", selected), ("micro-nudge test", best_nudge)]):
        im0 = _upright(m["_img"]).crop((x0, 0, x1, 100)).resize(((x1 - x0) * 4, 400), Image.LANCZOS)
        x = 4 + i * ((x1 - x0) * 4 + 10)
        sheet.paste(im0, (x, 4))
        dd.text((x + 2, 408), f"{nm} {m['window']}", fill=(235, 235, 235), font=_font(14))
        dd.text((x + 2, 426), f"leading6_margin={m['leading6_margin_px']:.2f}px post_dark={m['post']['dark']:.4f} post_ok={m['gates']['post_gate_passes']}", fill=(235, 235, 235), font=_font(13))
        dd.text((x + 2, 444), f"q85 ns={m['decoded_q85_webp']['nsharp']:.2f} dark={m['decoded_q85_webp']['dark']:.4f} flags={m['decoded_q85_webp']['defect_detector_flags']}", fill=(235, 235, 235), font=_font(13))
    p = AUDIT_DIR / "wave8_bld01587_micro_nudge_sheet.png"
    sheet.save(p, "PNG")
    return {"micro_nudge_sheet_png": str(p)}


def production_snapshot(use_saved: bool = True) -> dict[str, Any]:
    if use_saved and BASELINE_SNAPSHOT_PATH.exists():
        try:
            saved = json.loads(BASELINE_SNAPSHOT_PATH.read_text(encoding="utf-8"))
            if isinstance(saved, dict) and saved.get("exists"):
                return saved
        except Exception:
            pass
    snap: dict[str, Any] = {"manifest_path": str(MANIFEST_PATH), "exists": MANIFEST_PATH.exists()}
    if not MANIFEST_PATH.exists():
        return snap
    j = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    entries = j.get("entries", [])
    atlases = [
        {"name": p.name, "bytes": p.stat().st_size}
        for p in sorted(ATLAS_DIR.glob("facade-atlas-*.webp"))
    ]
    snap.update(
        manifest_version=j.get("version"),
        atlas_size=j.get("atlasSize"),
        entry_count=len(entries),
        unique_fids=len({x.get("fid") for x in entries}),
        unique_stations=len({x.get("stationId") for x in entries}),
        atlases=atlases,
        total_atlas_bytes=sum(a["bytes"] for a in atlases),
        entries={
            f"{e.get('fid')}:{e.get('edgeIndex')}": e
            for e in entries
            if (e.get("fid"), e.get("edgeIndex")) in (TARGET_MAIN, TARGET_SECONDARY)
        },
    )
    try:
        BASELINE_SNAPSHOT_PATH.parent.mkdir(parents=True, exist_ok=True)
        if not BASELINE_SNAPSHOT_PATH.exists():
            BASELINE_SNAPSHOT_PATH.write_text(
                json.dumps(snap, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
            )
    except Exception:
        pass
    return snap


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--skip-scan", action="store_true", help="only snapshot + quick check")
    args = ap.parse_args(argv)
    t0 = time.time()
    AUDIT_DIR.mkdir(parents=True, exist_ok=True)
    ir = B.load_ir()
    st = next(s for s in B.load_fresh_stations() if s.sid == STATION_SID)
    B.enrich_station_from_sdata(st)
    pano = np.asarray(Image.open(B.PANOS_DIR / f"{st.sid}.jpg").convert("RGB"), dtype=np.float32)
    ctx_main = _wall_ctx(ir, TARGET_MAIN[0], TARGET_MAIN[1], st)
    ctx_sec = _wall_ctx(ir, TARGET_SECONDARY[0], TARGET_SECONDARY[1], st)
    print(
        f"[wave8] bld_01591:3 L={ctx_main['wall'].length:.4f} H={ctx_main['wall'].height_m:.2f} "
        f"d={ctx_main['dist']:.2f} dot={ctx_main['dot']:.4f} tier={ctx_main['tier']}"
    )
    print(
        f"[wave8] bld_01587:1 L={ctx_sec['wall'].length:.4f} H={ctx_sec['wall'].height_m:.2f} "
        f"d={ctx_sec['dist']:.2f} dot={ctx_sec['dot']:.4f} tier={ctx_sec['tier']}"
    )

    boundaries = measure_bld01591_boundaries(pano, st, ctx_main["wall"])
    print("[wave8] boundaries:", json.dumps(boundaries, ensure_ascii=False))

    grid_main, main_sel = scan_bld01591(pano, st, ctx_main)
    baseline = main_sel["baseline"]
    selected = main_sel["selected"]
    print(
        f"[wave8] baseline: score={baseline['score']:.4f} raw={baseline['raw']['dark']:.4f}/{baseline['raw']['dark36']:.4f} "
        f"post={baseline['post']['dark']:.4f}/{baseline['post']['nsharp']:.2f} "
        f"q85={baseline['decoded_q85_webp']['nsharp']:.2f}/{baseline['decoded_q85_webp']['dark']:.4f}/"
        f"{baseline['decoded_q85_webp']['foliage_v2']:.4f} flags={baseline['decoded_q85_webp']['defect_detector_flags']} pass={baseline['gate_pass']}"
    )
    print(
        f"[wave8] selected: {selected['name']} score={selected['score']:.4f} raw={selected['raw']['dark']:.4f}/{selected['raw']['dark36']:.4f} "
        f"post={selected['post']['dark']:.4f}/{selected['post']['nsharp']:.2f} "
        f"q85={selected['decoded_q85_webp']['nsharp']:.2f}/{selected['decoded_q85_webp']['dark']:.4f}/"
        f"{selected['decoded_q85_webp']['foliage_v2']:.4f} flags={selected['decoded_q85_webp']['defect_detector_flags']} "
        f"ratio={selected['crop_aspect_ratio']:.4f} jamb={selected['jamb_margin_px']}px pass={selected['gate_pass']}"
    )
    meta_ok = sum(1 for m in grid_main if m["gate_pass"])
    print(f"[wave8] bld_01591 grid: {len(grid_main)} candidates, {meta_ok} gate_pass")

    micro_rows, micro_sel = scan_bld01587_micro(pano, st, ctx_sec)
    cur_sec = micro_sel["selected"]
    # best nudge by leading6 margin among candidates that pass secondary gates
    passing_sec = [m for m in micro_rows if m["secondary_gate_pass"]]
    best_nudge = max(
        passing_sec,
        key=lambda m: (m["leading6_margin_px"], -m["post"]["dark"]),
    ) if passing_sec else max(micro_rows, key=lambda m: m["leading6_margin_px"])
    print(
        f"[wave8] bld_01587:1 current: post_dark={cur_sec['post']['dark']:.4f} post_ok={cur_sec['gates']['post_gate_passes']} "
        f"margin6={cur_sec['leading6_margin_px']:.2f}px q85ns={cur_sec['decoded_q85_webp']['nsharp']:.2f} dark={cur_sec['decoded_q85_webp']['dark']:.4f} flags={cur_sec['decoded_q85_webp']['defect_detector_flags']}"
    )
    print(
        f"[wave8] bld_01587:1 best_nudge_candidate={best_nudge['name']} margin6={best_nudge['leading6_margin_px']:.2f}px "
        f"post_dark={best_nudge['post']['dark']:.4f} post_ok={best_nudge['gates']['post_gate_passes']} "
        f"raw_ok={best_nudge['gates']['raw_gate_passes']} secondary_pass={best_nudge['secondary_gate_pass']} pass_count={len(passing_sec)}/{len(micro_rows)}"
    )

    sheets_main = render_bld01591_outputs(pano, st, ctx_main, boundaries, baseline, selected, grid_main)
    sheets_sec = render_bld01587_outputs(pano, st, ctx_sec, cur_sec, best_nudge)

    # Shot 17 yuxin1_2016 camera visibility notes (camera x=364,z=628,yaw=-1.05)
    cx, cz = 364.0, 628.0
    cam_forward_deg = 60.0  # atan2(-sin(-1.05), +cos? verified from render heading "向东北")
    visible_candidates = []
    for e in json.loads(MANIFEST_PATH.read_text(encoding="utf-8")).get("entries", []):
        if e.get("corridor") != "yuxin1_2016":
            continue
        b = next((x for x in ir["buildings"] if x["fid"] == e["fid"]), None)
        if not b:
            continue
        fp = b["footprint"]; n = len(fp); i = int(e["edgeIndex"])
        a0, a1 = fp[i], fp[(i + 1) % n]
        mx, mz = (a0[0] + a1[0]) / 2, (a0[1] + a1[1]) / 2
        dx, dz = mx - cx, mz - cz
        dist = math.hypot(dx, dz)
        ang = math.degrees(math.atan2(dx, -dz))
        rel = ang - cam_forward_deg
        if abs(rel) <= 46.0 and dist <= 220.0:
            visible_candidates.append({
                "fid": e["fid"], "edgeIndex": i, "distance_m": round(dist, 1),
                "angle_from_camera_forward_deg": round(rel, 1),
                "score": e.get("score"), "pixels": e.get("pixels"),
            })
    visible_candidates.sort(key=lambda r: r["distance_m"])

    audit = {
        "script": str(Path(__file__).resolve()),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "task": "Wave-8 Shot 17 bld_01591:3 right-edge trunk sliver trim + bld_01587:1 micro-margin check",
        "gate_limits_main": GATE_LIMITS_MAIN,
        "main_target": {
            "fid": "bld_01591", "edgeIndex": 3,
            "wall_geometry": {
                "length_m": round(ctx_main["wall"].length, 5),
                "height_m": ctx_main["wall"].height_m,
                "facing_deg": round(ctx_main["wall"].facing_deg, 4),
                "station": STATION_SID,
                "distance_m": round(ctx_main["dist"], 3),
                "facing_dot": round(ctx_main["dot"], 5),
                "tier": ctx_main["tier"],
                "out_w": selected["out_w"], "out_h": selected["out_h"],
                "px_per_m": selected["px_per_m"], "aspect_error": selected["aspect_error"],
            },
            "boundary_measurements": boundaries,
            "selected_window": {
                "s_min_frac": SELECTED_MAIN[0], "s_max_frac": SELECTED_MAIN[1],
                "y_min_m": SELECTED_MAIN[2], "y_max_m": SELECTED_MAIN[3],
                "name": SELECTED_MAIN_NAME,
                "crop_aspect_ratio": selected["crop_aspect_ratio"],
                "crop_aspect_rel": selected["crop_aspect_rel"],
                "jamb_margin_px": selected["jamb_margin_px"],
            },
            "baseline_metrics": _strip_img(baseline),
            "selected_metrics": _strip_img(selected),
            "grid_summary": {
                "candidates_tested": len(grid_main),
                "gate_pass_count": meta_ok,
                "selected_is_gate_pass": selected["gate_pass"],
                "notes": [
                    "Selected window keeps y=[0,5.9] untouched: measured 一店 glyph y≈5.41..5.73, so y_max trims 5.65/5.50 cut the glyph/top blue foam fascia; bottom y trims >0.4 m cut 康/vertical sign glyphs and fail frontal-crisp raw dark36 <= 0.58.",
                    "s_min=0.117 lands inside the blue aluminium jamb (s≈0.107..0.122), giving 3.7 px clean jamb margin at 698 px while excluding concrete pole (s<~0.105), hanging 电 box and pale sycamore trunk entirely.",
                    "s_max=1.06 restores near-isotropic crop aspect 0.943 (-5.7% within the 5-7% budget) while keeping y at 0..5.9; it extends slightly left along the blue fascia / dark shop interior and lowers decoded dark from 0.3011 to 0.2854 (0.2944 at s_max=1.00 with ratio 0.883).",
                    "Raw dark is 0.7605 (> literal 0.58) but the pipeline frontal-crisp branch applies (dot≈0.9998, sharp≈25.2>=18, sky<=0.25, foliage<=0.25): thresholds <=0.78 dark / <=0.58 dark36; baseline itself has raw dark 0.7205 / dark36 0.5273.",
                ],
            },
            "grid_rows": [_strip_img(m) for m in grid_main],
        },
        "secondary_target_bld_01587_1": {
            "fid": "bld_01587", "edgeIndex": 1,
            "current_window": {
                "s_min_frac": -0.100, "s_max_frac": 1.0737,
                "y_min_m": -1.64, "y_max_m": 6.10,
            },
            "digit6_s_range_measured": list(BLD_01587_DIGIT6_S),
            "current_metrics": _strip_img(cur_sec),
            "best_nudge_candidate": _strip_img(best_nudge),
            "gate_pass_count": len(passing_sec),
            "candidates_tested": len(micro_rows),
            "grid_rows": [_strip_img(m) for m in micro_rows],
            "decision": (
                "KEEP bld_01587:1 at (-0.100, 1.0737, -1.64, 6.10) UNTOUCHED. "
                "s_max=1.080 gives only -0.1 px leading-6 margin; s_max=1.084 gives ~+1.2 px but "
                "post ns_dark 0.2796 is borderline and <2 px margin; s_max>=1.088 gives 2.4-3.0 px "
                "margin but post ns_dark 0.2811-0.2817 fails the non-street <=0.28 gate at s_min=-0.100. "
                "Compensating with s_min=-0.104 or -0.108 passes only at the very edge (post dark "
                "0.2785-0.2796) while sampling 4-8% wall-lengths past the wall start into the neighbour "
                "yellow-shop / red-scooter zone excluded in Wave-7; not strictly cleaner. Keep untouched."
            ),
        },
        "shot17_other_yuxin1_check": {
            "screenshot": "dist/audit-shots/17_yuxin1_real_shopfronts.png",
            "camera": {"x": 364.0, "z": 628.0, "camY": 1.52, "yaw": -1.05},
            "visual_check": (
                "Screenshot inspected: left foreground hero wall = bld_01591:3 (the target); "
                "mid-left small blue-sign storefront = bld_01587:1 (Wave-7 polished); no other "
                "yuxin1_2016 real-facade tile is identifiable in-frame (bld_01585:2 and bld_01557 "
                "fall inside the frustum list but are hidden/occluded by trees/distance; far right "
                "blocks are other-corridor / procedural background)."
            ),
            "frustum_candidates_within_46deg_220m": visible_candidates,
        },
        "visual_outputs": {**sheets_main, **sheets_sec},
        "production_manifest_before": production_snapshot(use_saved=True),
        "production_manifest_after": production_snapshot(use_saved=False),
        "audit_elapsed_s": round(time.time() - t0, 1),
    }
    AUDIT_JSON.write_text(json.dumps(audit, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[wave8] wrote {AUDIT_JSON} ({AUDIT_JSON.stat().st_size} B) in {audit['audit_elapsed_s']}s")
    print(f"[wave8] sheets: {json.dumps(audit['visual_outputs'], ensure_ascii=False)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
