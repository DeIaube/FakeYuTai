#!/usr/bin/env python3
"""Wave-11 ``bld_01587:1`` (tile 44, Shot 17 17-P2-1) blue-fascia pole-stub inpaint.

Design, prototype and benchmark for a surgical local fascia-color inpaint of the
baked brown pole sliver inside the upper blue fascia band of ``bld_01587:1``.

Where the pole is (all coordinates VIEWER-UPRIGHT pixel indices of the 372x268
tile, i.e. ``tile[:, ::-1, :]`` of the stored atlas/raycast array):

* Pole sliver: cols ~118..151, rows 0..63 (up from the tile top edge y=6.26 m
  down to the fascia bottom edge y≈4.40 m), including the small pale bracket
  and its dark under-line at rows ~29..43, cols ~135..147.
* Flanked on the left by phone ``62785548`` (glyph bbox x 3..117, y 24..52) and
  on the right by phone ``6212739`` (glyph bbox x 146..217, y 42..61); the red
  vertical ``洛阳轴承`` sign sits at rows >= 90 (glyph bbox x 92..143, y 90..266).
* Above the blue fascia (rows 0..~26) the same pole crosses the upper white /
  pink sign-box row; below row 64 is the dark horizontal lintel (left alone).

Coordinate frames — IMPORTANT:

* ``build_facade_atlases.raycast_wall`` produces the tile in STORED orientation
  (``s_min`` at x=0, ``s_max`` at x=371). ``harmonize_facade`` output is packed
  into the atlas as-is (no horizontal flip in the pipeline).
* The viewer-upright view (and every pixel coordinate measured in Wave-10 /
  Wave-11) is the horizontal mirror ``img[:, ::-1, :]``; the coupled
  double-flip yaw contract in ``raycast_wall`` compensates that mirror in
  ``buildingBuilder.appendRealFacadeWall`` (u0<->u1 swap).  The inpaint NEVER
  touches the yaw/UV math: it only rewrites RGB pixels inside the stored tile
  (equivalently ``x_stored = 371 - x_upright``).
* The helper below takes/returns the STORED-orientation tile exactly as it
  flows through ``_evaluate_candidate`` -> ``_accept_wall`` -> atlas packing.

Insertion hook (build_facade_atlases.py, ``_evaluate_candidate``, right after
``img = harmonize_facade(rgb)`` and BEFORE ``post = post_pixel_metrics(img)``)::

    img = harmonize_facade(rgb)
    if (wall.fid, wall.edge_index) == ("bld_01587", 1):
        img = inpaint_bld01587_pole_stub(img)
    post = post_pixel_metrics(img)

so the post-harmonise gates and the packed atlas both see the inpainted tile.

Read-only against production assets.  Writes only sheets/JSON under
``/tmp/wave11_w11_*``.  Run with:
``.venv/bin/python tools/streetview-pipeline/audit_wave11_bld01587_pole.py``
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
from numpy.lib.stride_tricks import sliding_window_view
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
TILE_W = 372
TILE_H = 268
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
MANIFEST_PATH = ATLAS_DIR / "facade-manifest.json"
OUT_DIR = Path("/tmp/wave11_w11_audit")
REPORT_JSON = Path("/tmp/wave11_w11_report.json")

# Viewer-upright glyph bounding boxes (x0, y0, x1, y1) — inclusive.
GLYPH_BOXES: dict[str, tuple[int, int, int, int]] = {
    "phone_62785548": (3, 24, 117, 52),
    "phone_6212739": (146, 42, 217, 61),
    "luoyang_bearing": (92, 90, 143, 266),
}
POLE_ROWS = (0, 64)          # upright rows [0, 64) = blue fascia band + box row
BLUE_ZONE_FIRST_ROW = 26     # rows >= 26 are blue-fascia background rows
# Clean blue fascia patch used as micro-texture (grain) source (upright).
GRAIN_PATCH = (26, 63, 218, 243)  # y0, y1, x0, x1


# --------------------------------------------------------------------------- #
# COPY-PASTE-READY PRODUCTION HELPER (numpy only) — paste into build_facade_atlases.py
# --------------------------------------------------------------------------- #


def inpaint_bld01587_pole_stub(img: np.ndarray, return_mask: bool = False):
    """Surgically remove the baked brown pole sliver from the upper blue fascia
    band of the ``bld_01587:1`` tile (tile 44, Shot 17 17-P2-1).

    Parameters
    ----------
    img : ndarray (268, 372, 3), STORED/atlas (raycast) orientation, values 0..255.
        This is exactly ``harmonize_facade(raycast_wall(...))`` for
        ``("bld_01587", 1)`` (window ``(-0.100, 1.093, -1.64, 6.26)``).
        The coupled double-flip yaw contract is untouched; the helper only
        rewrites RGB inside the pole sliver, internally working in the
        viewer-upright mirror ``img[:, ::-1, :]`` and mirroring the result back.
    return_mask : also return the upright boolean fill mask (audit only).

    Guards
    ------
    * Zero writes inside the glyph bounding boxes: phone ``62785548``
      (upright x 3..117, y 24..52), phone ``6212739`` (x 146..217, y 42..61)
      and ``洛阳轴承`` (x 92..143, y 90..266) — the hardened clamps on the
      per-row spans enforce this structurally.
    * Only rows 0..63 (upper blue fascia band + upper box row) are touched;
      the dark lintel (rows >= 64) and the red sign are never modified.
    * Fill = horizontal blend between clean fascia/box anchors sampled from
      the same row on the left/right of the sliver (blue-fascia zone or
      white/pink box-row zone, auto-detected), with vertical interpolation
      where a glyph blocks the local anchor, 5-row anchor smoothing, and
      high-frequency fascia grain borrowed from a clean blue patch.
    """
    if img is None or tuple(img.shape[:2]) != (TILE_H, TILE_W):
        return (img, None) if return_mask else img
    upr = np.asarray(img, dtype=np.float32)[:, ::-1, :].copy()
    H, W = upr.shape[:2]
    r, g, b = upr[..., 0], upr[..., 1], upr[..., 2]
    lv = 0.299 * r + 0.587 * g + 0.114 * b

    # ---- glyph protection masks (upright) ----
    prot_mod = np.zeros((H, W), bool)   # never write
    prot_skip = np.zeros((H, W), bool)  # never sample as anchor (glyph + 2 px halo)
    for (x0, y0, x1, y1) in GLYPH_BOXES.values():
        prot_mod[max(y0, 0) : min(y1, H - 1) + 1, max(x0, 0) : min(x1, W - 1) + 1] = True
        prot_skip[max(y0 - 2, 0) : min(y1 + 2, H - 1) + 1, max(x0 - 2, 0) : min(x1 + 2, W - 1) + 1] = True

    # ---- pole core detection (wood / beige bracket / dark gaps, not blue, not bright box) ----
    blueish = (b >= r * 1.05) & (b >= g * 0.92)
    warm = (r - b >= 12) & (r >= g * 0.97) & (lv < 138)
    bracket = (r - b >= 30) & (r >= g * 1.05) & (b >= 90) & (lv < 190)
    darkgap = (lv < 72) & (b <= r + 3)
    core = (~blueish) & (warm | bracket | darkgap)
    clear_blue = (b - r >= 25) & (lv > 35) & (lv < 180)
    clear_box = (lv >= 140) & (r - b <= 28) & (b >= r * 0.85)
    clear_bg = clear_blue | clear_box

    n_rows = POLE_ROWS[1] - POLE_ROWS[0]
    spans: list[list[int]] = []
    for y in range(POLE_ROWS[0], POLE_ROWS[1]):
        seed = None
        for x in list(range(134, 140)) + list(range(128, 134)) + list(range(140, 146)):
            if core[y, x]:
                seed = x
                break
        if seed is None:
            spans.append(list(spans[-1]) if spans else [121, 150])
            continue
        xl = seed
        while xl - 1 >= 100 and core[y, xl - 1]:
            xl -= 1
        xr = seed
        while xr + 1 <= 165 and core[y, xr + 1]:
            xr += 1
        # absorb the gray transition halo until a clearly-background pixel
        # (wider 7 px cap in the box->fascia transition rows 24..40 where the
        # pole shadow fans out; 3 px elsewhere to stay off real fascia texture)
        halo_cap = 7 if 24 <= y <= 40 else 3
        c_xl, c_xr = xl, xr
        while xl - 1 >= 105 and (c_xl - xl) < halo_cap and not clear_bg[y, xl - 1]:
            xl -= 1
        while xr + 1 <= 160 and (xr - c_xr) < halo_cap and not clear_bg[y, xr + 1]:
            xr += 1
        spans.append([xl, xr])

    xl_a = np.array([s[0] for s in spans], float)
    xr_a = np.array([s[1] for s in spans], float)

    def _med3(a: np.ndarray) -> np.ndarray:
        p = np.pad(a, 1, mode="edge")
        return np.median(np.stack([p[:-2], p[1:-1], p[2:]]), axis=0)

    xl_a, xr_a = _med3(xl_a), _med3(xr_a)
    for i, y in enumerate(range(POLE_ROWS[0], POLE_ROWS[1])):
        L, R = int(xl_a[i]), int(xr_a[i])
        if y <= 3:  # top edge cut: keep the full pole shadow head, don't leak into box
            L, R = min(L, 120), min(max(R, 150), 152)
        if 24 <= y <= 52:  # protect phone 62785548 bbox (x <= 117)
            L = max(L, 118)
        if 42 <= y <= 61:  # protect phone 6212739 bbox (x >= 146)
            R = min(R, 145)
        if y >= 42:
            R = min(R, 145)
        spans[i] = [L, R]

    def _zone(y: int, x_start: int, step: int) -> str:
        for k in range(16):
            x = x_start + step * k
            if x < 0 or x >= W:
                break
            if prot_skip[y, x]:
                continue
            rr, gg, bb = r[y, x], g[y, x], b[y, x]
            l = lv[y, x]
            if (bb - rr >= 25) and 35 < l < 180:
                return "blue"
            if (l >= 140) and (rr - bb <= 28) and (bb >= rr * 0.85):
                return "box"
        return "blue"

    def _anchor(y: int, x_edge: int, step: int, ztype: str) -> np.ndarray | None:
        radius = 90 if ztype == "blue" else 24
        samples: list[np.ndarray] = []
        ws: list[float] = []
        for k in range(radius):
            x = x_edge + step * k
            if x < 0 or x >= W:
                break
            if prot_skip[y, x]:
                continue
            rr, gg, bb = r[y, x], g[y, x], b[y, x]
            l = lv[y, x]
            if ztype == "blue":
                ok = (bb - rr >= 30) and (35 < l < 180)
            else:
                ok = (l >= 140) and (rr - bb <= 28) and (bb >= rr * 0.85) and (rr - bb >= -2)
            if ok:
                samples.append(upr[y, x])
                ws.append(1.0 / (k + 10.0))
        if len(samples) < 2:
            return None
        w = np.array(ws)
        return (np.array(samples) * w[:, None]).sum(axis=0) / w.sum()

    Lc = np.full((n_rows, 3), np.nan, dtype=np.float32)
    Rc = np.full((n_rows, 3), np.nan, dtype=np.float32)
    lzones: list[str] = []
    rzones: list[str] = []
    for i, y in enumerate(range(POLE_ROWS[0], POLE_ROWS[1])):
        xl, xr = spans[i]
        lz = _zone(y, xl - 1, -1)
        rz = _zone(y, xr + 1, +1)
        lzones.append(lz)
        rzones.append(rz)
        la = _anchor(y, xl - 1, -1, lz)
        ra = _anchor(y, xr + 1, +1, rz)
        if la is not None:
            Lc[i] = la
        if ra is not None:
            Rc[i] = ra

    def _fill_series(C: np.ndarray, zones: list[str]) -> np.ndarray:
        """Interpolate missing anchors WITHIN the same background zone only, so
        blue-fascia rows never inherit a nearby box-row anchor (and vice versa)."""
        out = np.full_like(C, np.nan)
        for zone in ("blue", "box"):
            valid = np.array([i for i in range(n_rows) if zones[i] == zone and not np.isnan(C[i, 0])])
            if len(valid) == 0:
                continue
            rows = np.array([i for i in range(n_rows) if zones[i] == zone])
            for c in range(3):
                out[rows, c] = np.interp(rows, valid, C[valid, c])
        missing = np.isnan(out[:, 0])
        if missing.any():
            all_valid = np.where(~np.isnan(C[:, 0]))[0]
            if len(all_valid) == 0:
                out[:] = (90.0, 115.0, 140.0)
            else:
                idx = np.where(missing)[0]
                for c in range(3):
                    out[idx, c] = np.interp(idx, all_valid, C[all_valid, c])
        return out

    Lc = _fill_series(Lc, lzones)
    Rc = _fill_series(Rc, rzones)

    def _smooth5(C: np.ndarray) -> np.ndarray:
        p = np.pad(C, ((2, 2), (0, 0)), mode="edge")
        return np.stack([p[i : i + n_rows] for i in range(5)]).mean(axis=0)

    Ls = _smooth5(Lc)
    Rs = _smooth5(Rc)

    # ---- high-frequency fascia grain (3x3 residual) from clean blue patch ----
    gy0, gy1, gx0, gx1 = GRAIN_PATCH
    patch = upr[gy0:gy1, gx0:gx1, :]
    p3 = np.pad(patch, ((1, 1), (1, 1), (0, 0)), mode="edge")
    acc = np.zeros_like(patch)
    for dy in (0, 1, 2):
        for dx in (0, 1, 2):
            acc += p3[dy : dy + patch.shape[0], dx : dx + patch.shape[1], :]
    resid = patch - acc / 9.0
    ph, pw = resid.shape[:2]

    mask = np.zeros((H, W), bool)
    for i, y in enumerate(range(POLE_ROWS[0], POLE_ROWS[1])):
        xl, xr = spans[i]
        w = xr - xl + 1
        if w <= 0:
            continue
        mask[y, xl : xr + 1] = True
        for x in range(xl, xr + 1):
            if prot_mod[y, x]:  # defensive — spans already clamped
                continue
            t = (x - xl + 0.5) / w
            col = (1.0 - t) * Ls[i] + t * Rs[i]
            ci = (x - xl) % (2 * pw)
            if ci >= pw:
                ci = 2 * pw - 1 - ci
            ri = (y - gy0) % ph
            gain = 0.9 if y >= BLUE_ZONE_FIRST_ROW else 0.55
            col = col + resid[ri, ci] * gain
            upr[y, x] = col

    out = np.ascontiguousarray(upr[:, ::-1, :])
    if return_mask:
        return out, mask
    return out


# --------------------------------------------------------------------------- #
# Audit helpers
# --------------------------------------------------------------------------- #


def _upright(a: np.ndarray) -> np.ndarray:
    return a[:, ::-1, :]


def _lum(a: np.ndarray) -> np.ndarray:
    return 0.299 * a[..., 0] + 0.587 * a[..., 1] + 0.114 * a[..., 2]


def extract_production_tile() -> dict[str, Any]:
    man = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    e = next(x for x in man["entries"] if x.get("fid") == TARGET_FID and x.get("edgeIndex") == TARGET_EDGE)
    x0, y0, x1, y1 = e["pixels"]
    atlas_path = ATLAS_DIR / f"facade-atlas-{e['atlasIndex']}.webp"
    atlas = Image.open(atlas_path).convert("RGB")
    crop = atlas.crop((x0, y0, x1, y1))
    stored = np.asarray(crop, dtype=np.float32)
    return {
        "manifest_entry": e,
        "atlas_path": str(atlas_path),
        "atlas_bytes": atlas_path.stat().st_size,
        "tile_shape": list(stored.shape),
        "pixels_rect": e["pixels"],
        "node": "tile 44 = bld_01587:1, atlasIndex 2",
        "_stored": stored,
    }


def verify_atlas_tile_matches_pipeline(stored: np.ndarray) -> dict[str, Any]:
    """Re-render the tile from the pipeline (raycast + harmonize, pre-WebP)."""
    ir = B.load_ir()
    st = next(s for s in B.load_fresh_stations() if s.sid == STATION_SID)
    B.enrich_station_from_sdata(st)
    b = next(x for x in ir["buildings"] if x["fid"] == TARGET_FID)
    fp = b["footprint"]
    n = len(fp)
    area2 = 0.5 * sum(fp[i][0] * fp[(i + 1) % n][1] - fp[(i + 1) % n][0] * fp[i][1] for i in range(n))
    ax, az = fp[TARGET_EDGE]
    bx, bz = fp[(TARGET_EDGE + 1) % n]
    L = math.hypot(bx - ax, bz - az)
    tx, tz = (bx - ax) / L, (bz - az) / L
    nx, nz = (tz, -tx) if area2 > 0 else (-tz, tx)
    sfe = {int(e["edge_index"]): e for e in (b.get("street_front_edges") or [])}.get(TARGET_EDGE)
    wall = B.Wall(
        fid=TARGET_FID, edge_index=TARGET_EDGE, ax=float(ax), az=float(az), bx=float(bx), bz=float(bz),
        length=float(L), tx=float(tx), tz=float(tz), nx=float(nx), nz=float(nz),
        facing_deg=math.degrees(math.atan2(nx, -nz)) % 360.0,
        height_m=float(b.get("height_m") or 6.1), archetype=str(b.get("archetype") or ""),
        road_name=str(sfe.get("road_name") or "") if sfe else "", is_street_front=sfe is not None,
    )
    out_w, out_h, ppm, ae = B.facade_dims(wall.length, wall.height_m, B.wall_tier(wall))
    window = B.WALL_RAYCAST_WINDOW_OVERRIDES.get((TARGET_FID, TARGET_EDGE))
    pano_path = B.PANOS_DIR / f"{st.sid}.jpg"
    out: dict[str, Any] = {
        "station": STATION_SID,
        "out_w": out_w,
        "out_h": out_h,
        "px_per_m": round(ppm, 4),
        "aspect_error": round(ae, 6),
        "override_window": list(window) if window else None,
        "pano_exists": pano_path.exists(),
    }
    if not pano_path.exists() or window is None:
        return out
    pano = np.asarray(Image.open(pano_path).convert("RGB"), dtype=np.float32)
    # replicate raycast_wall with the override window (verbatim yaw math)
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
    rgb = B.sample_equirect_bilinear(pano, u, v)
    py = np.clip(B.harmonize_facade(rgb), 0, 255)
    out["pipeline_tile_shape"] = list(py.shape)
    if py.shape == stored.shape:
        out["mean_abs_diff_atlas_vs_pipeline"] = round(float(np.abs(py - stored).mean()), 3)
        out["max_abs_diff_atlas_vs_pipeline"] = round(float(np.abs(py - stored).max()), 1)
        out["_pipeline_tile"] = py
    return out


def detect_glyph_boxes_auto(upr: np.ndarray) -> dict[str, Any]:
    """Connected-component check of the phone-glyph boxes in upright coords."""
    r, g, b = upr[..., 0], upr[..., 1], upr[..., 2]
    lum = _lum(upr)
    whitish = (lum > 125) & (np.abs(r - b) < 55) & (b > r * 0.72)
    m = np.zeros_like(whitish)
    m[20:63, :] = whitish[20:63, :]
    H, W = m.shape
    seen = np.zeros_like(m, bool)
    from collections import deque

    comps: list[tuple[int, int, int, int, int]] = []
    for y in range(H):
        for x in range(W):
            if m[y, x] and not seen[y, x]:
                q = deque([(y, x)])
                seen[y, x] = True
                xs, ys = [], []
                while q:
                    cy, cx = q.popleft()
                    xs.append(cx)
                    ys.append(cy)
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = cy + dy, cx + dx
                        if 0 <= ny < H and 0 <= nx < W and m[ny, nx] and not seen[ny, nx]:
                            seen[ny, nx] = True
                            q.append((ny, nx))
                if len(xs) >= 20:
                    comps.append((min(xs), min(ys), max(xs), max(ys), len(xs)))
    # phone 62785548: components with x1 <= 125; phone 6212739: components 140 <= x0 <= 222
    left = [c for c in comps if c[2] <= 125 and c[1] >= 24 and c[3] <= 53 and c[4] >= 25]
    right = [c for c in comps if 140 <= c[0] <= 218 and c[1] >= 40 and c[3] <= 62 and c[4] >= 25]
    boxes: dict[str, Any] = {"components_total": len(comps)}
    if left:
        boxes["phone_62785548_auto"] = [min(c[0] for c in left), min(c[1] for c in left), max(c[2] for c in left), max(c[3] for c in left)]
        boxes["phone_62785548_digit_components"] = sorted(left)
    if right:
        boxes["phone_6212739_auto"] = [min(c[0] for c in right), min(c[1] for c in right), max(c[2] for c in right), max(c[3] for c in right)]
        boxes["phone_6212739_digit_components"] = sorted(right)
    return boxes


def brown_mask(a: np.ndarray) -> np.ndarray:
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    l = _lum(a)
    return (r - b >= 12) & (r >= g * 0.97) & (l < 138) & (b < r * 0.92)


def blue_mask(a: np.ndarray) -> np.ndarray:
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    l = _lum(a)
    return (b - r >= 20) & (l > 30) & (l < 185)


def lab_stats(a: np.ndarray) -> np.ndarray:
    """sRGB (0..255) -> CIE-Lab (D65) simple conversion for ΔE."""
    x = np.clip(a, 0, 255) / 255.0
    x = np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)
    M = np.array(
        [[0.4124564, 0.3575761, 0.1804375],
         [0.2126729, 0.7151522, 0.0721750],
         [0.0193339, 0.1191920, 0.9503041]]
    )
    xyz = x @ M.T
    xyz = xyz / np.array([0.95047, 1.0, 1.08883])
    f = np.where(xyz > 0.008856, np.cbrt(xyz), 7.787 * xyz + 16.0 / 116.0)
    L = 116 * f[..., 1] - 16
    a_ = 500 * (f[..., 0] - f[..., 1])
    b_ = 200 * (f[..., 1] - f[..., 2])
    return np.stack([L, a_, b_], axis=-1)


def evaluate(before_stored: np.ndarray, after_stored: np.ndarray, mask_upr: np.ndarray) -> dict[str, Any]:
    b_u = _upright(before_stored)
    a_u = _upright(after_stored)
    H, W = b_u.shape[:2]
    diff = np.abs(a_u - b_u).max(axis=2)
    changed = diff > 0.5
    ys, xs = np.where(changed)

    glyph_mod = {}
    glyph_maxdiff = {}
    for name, (x0, y0, x1, y1) in GLYPH_BOXES.items():
        glyph_mod[name] = int(changed[y0 : y1 + 1, x0 : x1 + 1].sum())
        glyph_maxdiff[name] = round(float(diff[y0 : y1 + 1, x0 : x1 + 1].max()), 3)

    # Leading "6" of 62785548: upright cols computed from s=1.0800..1.0416 & window
    w = B.WALL_RAYCAST_WINDOW_OVERRIDES[(TARGET_FID, TARGET_EDGE)]
    px_per_s = W / (w[1] - w[0])
    six_cols = [round((w[1] - 1.0800) * px_per_s - 0.5, 2), round((w[1] - 1.0416) * px_per_s - 0.5, 2)]
    six_margin_px = round((w[1] - 1.0800) * px_per_s, 2)

    # Brown pixel metrics
    band = np.zeros((H, W), bool)
    band[POLE_ROWS[0] : POLE_ROWS[1], 108:162] = True
    for name, (x0, y0, x1, y1) in GLYPH_BOXES.items():
        band[y0 : y1 + 1, x0 : x1 + 1] = False
    brown_b = brown_mask(b_u)
    brown_a = brown_mask(a_u)
    n_before_band = int((brown_b & band).sum())
    n_after_band = int((brown_a & band).sum())
    n_before_mask = int((brown_b & mask_upr).sum())
    n_after_mask = int((brown_a & mask_upr).sum())

    # Blue-fascia color match: fill blue rows vs clean blue reference & anchors
    blue_rows = np.zeros((H, W), bool)
    for y in range(BLUE_ZONE_FIRST_ROW + 1, POLE_ROWS[1]):
        row = np.where(mask_upr[y])[0]
        if len(row):
            blue_rows[y, row[0] : row[-1] + 1] = True
    prot_skip = np.zeros((H, W), bool)
    for (x0, y0, x1, y1) in GLYPH_BOXES.values():
        prot_skip[max(y0 - 2, 0) : min(y1 + 2, H - 1) + 1, max(x0 - 2, 0) : min(x1 + 2, W - 1) + 1] = True
    clean_blue = blue_mask(a_u) & (~mask_upr) & (~prot_skip)
    clean_blue[:, 108:162] = False
    clean_blue[: BLUE_ZONE_FIRST_ROW + 1, :] = False
    clean_blue[POLE_ROWS[1] :, :] = False
    fill_rgb = a_u[blue_rows].mean(axis=0)
    clean_rgb = a_u[clean_blue].mean(axis=0)
    lab_fill = lab_stats(a_u[blue_rows][None, :, :])[0].mean(axis=0)
    lab_clean = lab_stats(a_u[clean_blue][None, :, :])[0].mean(axis=0)
    de = float(np.linalg.norm(lab_fill - lab_clean))
    # per-row fill mean vs clean blue fascia anchor pixels (same row, <=10 px each side)
    row_ref_delta = []
    for y in range(BLUE_ZONE_FIRST_ROW + 1, POLE_ROWS[1]):
        xs_row = np.where(mask_upr[y])[0]
        if not len(xs_row):
            continue
        xl_r, xr_r = xs_row[0], xs_row[-1]
        f_px = a_u[y, xl_r : xr_r + 1]
        ref_cols = [x for x in list(range(max(0, xl_r - 10), xl_r)) + list(range(xr_r + 1, min(W, xr_r + 11)))
                    if not prot_skip[y, x]]
        if len(ref_cols) < 4:
            continue
        ref_px = a_u[y, ref_cols]
        row_ref_delta.append(float(np.abs(f_px.mean(axis=0) - ref_px.mean(axis=0)).mean()))
    # high-frequency grain statistics
    def hf_std(img: np.ndarray, m: np.ndarray) -> float:
        gr = img.mean(axis=2)
        p = np.pad(gr, 1, mode="edge")
        bl = sliding_window_view(p, (3, 3)).mean(axis=(2, 3))
        return float((gr - bl)[m].std())
    hf_fill = hf_std(a_u, blue_rows)
    hf_clean = hf_std(a_u, clean_blue)
    # gradient continuity
    def mean_abs_dx(img: np.ndarray, m: np.ndarray) -> float:
        gr = img.mean(axis=2)
        dx = np.abs(np.diff(gr, axis=1))
        mm = m[:, 1:] & m[:, :-1]
        return float(dx[mm].mean()) if mm.any() else 0.0
    dx_fill = mean_abs_dx(a_u, blue_rows)
    dx_clean = mean_abs_dx(a_u, clean_blue)

    # Production post metrics before / after (stored orientation = what pipeline sees)
    pm_b = B.post_pixel_metrics(before_stored.astype(np.float32))
    pm_a = B.post_pixel_metrics(after_stored.astype(np.float32))
    # Standalone q85 WebP decode proxy
    def dec_q85(img: np.ndarray) -> dict[str, Any]:
        buf = io.BytesIO()
        Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(buf, "WEBP", quality=85, method=4)
        arr = np.asarray(Image.open(io.BytesIO(buf.getvalue())).convert("RGB"), dtype=np.float32)
        pm = B.post_pixel_metrics(arr)
        return {
            "bytes": len(buf.getvalue()),
            "nsharp": round(float(pm["nsharp"]), 3),
            "dark": round(float(pm["dark"]), 4),
            "sky": round(float(pm["sky"]), 4),
            "foliage_v2": round(float(pm["foliage"]), 4),
            "black_border_frac": round(float(pm["black_border_frac"]), 4),
            "defect_detector_flags": list(pm["defect_detector_flags"]),
        }
    d_b = dec_q85(before_stored)
    d_a = dec_q85(after_stored)

    # Wave-10 score is computed from PRE-harmonise raw stats + dist + cos_inc: unchanged.
    gates = {
        "changed_pixels": int(changed.sum()),
        "changed_bbox_upright": [int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())] if len(xs) else None,
        "zero_changes_phone_62785548_bbox": glyph_mod["phone_62785548"] == 0,
        "zero_changes_phone_6212739_bbox": glyph_mod["phone_6212739"] == 0,
        "zero_changes_luoyang_bearing_bbox": glyph_mod["luoyang_bearing"] == 0,
        "brown_reduction_in_band_pct": round(100.0 * (1.0 - n_after_band / max(n_before_band, 1)), 2),
        "brown_reduction_in_mask_pct": round(100.0 * (1.0 - n_after_mask / max(n_before_mask, 1)), 2),
        "brown_reduction_ge_95pct": bool(n_before_band > 0 and (1.0 - n_after_band / n_before_band) >= 0.95),
        "post_ns_dark_le_0.28": bool(float(pm_a["dark"]) <= 0.28),
        "post_nsharp_ge_40": bool(float(pm_a["nsharp"]) >= 40.0),
        "decoded_dark_le_0.30": bool(float(d_a["dark"]) <= 0.30),
        "decoded_nsharp_ge_40": bool(float(d_a["nsharp"]) >= 40.0),
        "decoded_sky_le_0.24": bool(float(d_a["sky"]) <= 0.24),
        "decoded_foliage_le_0.16": bool(float(d_a["foliage_v2"]) <= 0.16),
        "zero_detector_flags": bool(len(pm_a["defect_detector_flags"]) == 0 and len(d_a["defect_detector_flags"]) == 0),
    }

    return {
        "pixel_evidence": {
            "changed_pixels": int(changed.sum()),
            "changed_bbox_upright": [int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())] if len(xs) else None,
            "changed_inside_glyph_boxes": glyph_mod,
            "max_abs_diff_inside_glyph_boxes": glyph_maxdiff,
            "leading6_upright_cols": six_cols,
            "leading6_left_margin_px_unchanged": six_margin_px,
            "six_bbox_changed_px": int(changed[24:53, 3:18].sum()),
        },
        "brown_metrics": {
            "definition": "brown = (r-b>=12) & (r>=g*0.97) & (grey<138) & (b<r*0.92), upright frame",
            "band_window_upright": "rows 0..63, cols 108..161 (glyph bboxes excluded)",
            "brown_px_before_band": n_before_band,
            "brown_px_after_band": n_after_band,
            "brown_px_before_in_mask": n_before_mask,
            "brown_px_after_in_mask": n_after_mask,
            "after_brown_locations_upright": [[int(x), int(y)] for y, x in zip(*np.where(brown_a & band))][:30],
        },
        "blue_fascia_color_match": {
            "fill_blue_rows_mean_rgb_after": [round(float(v), 2) for v in fill_rgb],
            "clean_fascia_mean_rgb": [round(float(v), 2) for v in clean_rgb],
            "fill_vs_clean_delta_rgb": [round(float(f - c), 2) for f, c in zip(fill_rgb, clean_rgb)],
            "fill_vs_clean_lab_delta_e": round(de, 2),
            "per_row_fill_vs_adjacent_10px_mean_abs_rgb": round(float(np.mean(row_ref_delta)), 2) if row_ref_delta else None,
            "per_row_fill_vs_adjacent_10px_max_abs_rgb": round(float(np.max(row_ref_delta)), 2) if row_ref_delta else None,
            "fill_mean_rgb_before": [round(float(v), 2) for v in b_u[mask_upr].mean(axis=0)],
            "fill_mean_rgb_after": [round(float(v), 2) for v in a_u[mask_upr].mean(axis=0)],
            "fill_blue_grain_hf_std": round(hf_fill, 2),
            "clean_fascia_grain_hf_std": round(hf_clean, 2),
            "fill_mean_abs_dx": round(dx_fill, 2),
            "clean_fascia_mean_abs_dx": round(dx_clean, 2),
        },
        "post_metrics_before_stored": {
            "nsharp": round(float(pm_b["nsharp"]), 3),
            "dark": round(float(pm_b["dark"]), 4),
            "sky": round(float(pm_b["sky"]), 4),
            "foliage_v2": round(float(pm_b["foliage"]), 4),
            "black_border_frac": round(float(pm_b["black_border_frac"]), 4),
            "defect_detector_flags": list(pm_b["defect_detector_flags"]),
        },
        "post_metrics_after_stored": {
            "nsharp": round(float(pm_a["nsharp"]), 3),
            "dark": round(float(pm_a["dark"]), 4),
            "sky": round(float(pm_a["sky"]), 4),
            "foliage_v2": round(float(pm_a["foliage"]), 4),
            "black_border_frac": round(float(pm_a["black_border_frac"]), 4),
            "defect_detector_flags": list(pm_a["defect_detector_flags"]),
        },
        "decoded_q85_before": d_b,
        "decoded_q85_after": d_a,
        "gates": gates,
        "gate_pass": bool(
            all(
                v
                for k, v in gates.items()
                if isinstance(v, bool)
            )
        ),
    }


def _font(size: int = 14):
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def _u8(a: np.ndarray) -> Image.Image:
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))


def render_sheets(before_stored: np.ndarray, after_stored: np.ndarray, mask_upr: np.ndarray) -> dict[str, str]:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    b_u = _upright(before_stored)
    a_u = _upright(after_stored)
    bim = _u8(b_u)
    aim = _u8(a_u)
    out: dict[str, str] = {}

    def pair(crop: tuple[int, int, int, int], scale: int, title: str, resample, tag: str) -> str:
        w = (crop[2] - crop[0]) * scale
        h = (crop[3] - crop[1]) * scale
        lh = 20
        sheet = Image.new("RGB", (w * 2 + 14, h + lh * 2 + 10), (20, 22, 26))
        sheet.paste(bim.crop(crop).resize((w, h), resample), (4, 4))
        sheet.paste(aim.crop(crop).resize((w, h), resample), (w + 10, 4))
        d = ImageDraw.Draw(sheet)
        d.text((4, h + 8), f"BEFORE (current atlas tile 44) | {title}", fill=(235, 235, 235), font=_font(13))
        d.text((w + 10, h + 8), f"AFTER (Wave-11 pole-stub inpaint) | {title}", fill=(235, 235, 235), font=_font(13))
        p = OUT_DIR / tag
        sheet.save(p, "PNG")
        out[tag] = str(p)
        return str(p)

    pair((0, 0, 372, 268), 2, "full tile upright 2x", Image.LANCZOS, "01_full_tile_before_after_2x.png")
    pair((0, 0, 210, 130), 4, "Shot-17 framing cols 0-210 rows 0-130, 4x", Image.LANCZOS, "02_shotframe_before_after_4x.png")
    pair((100, 0, 170, 100), 8, "pole zone cols 100-170 rows 0-100, 8x nearest", Image.NEAREST, "03_pole_zone_before_after_8x.png")
    pair((112, 12, 156, 44), 12, "box->fascia transition cols 112-156 rows 12-44, 12x nearest", Image.NEAREST, "04_transition_before_after_12x.png")
    pair((0, 12, 140, 62), 7, "phone 62785548 cols 0-140 rows 12-62, 7x nearest", Image.NEAREST, "05_phone62785548_before_after_7x.png")
    pair((80, 160, 175, 268), 6, "red sign bottom cheng cols 80-175 rows 160-268, 6x lanczos", Image.LANCZOS, "06_redsign_cheng_before_after_6x.png")
    pair((140, 16, 240, 70), 7, "phone 6212739 cols 140-240 rows 16-70, 7x nearest", Image.NEAREST, "07_phone6212739_before_after_7x.png")

    # Mask overlay (before, 4x nearest, cols 104..164 rows 0..72)
    crop = (104, 0, 164, 72)
    z = 8
    w = (crop[2] - crop[0]) * z
    h = (crop[3] - crop[1]) * z
    base = bim.crop(crop).resize((w, h), Image.NEAREST).convert("RGB")
    ov = np.asarray(base, dtype=np.float32)
    m = mask_upr[crop[1] : crop[3], crop[0] : crop[2]]
    m_big = np.repeat(np.repeat(m, z, axis=0), z, axis=1)
    ov[m_big] = 0.55 * ov[m_big] + 0.45 * np.array([255.0, 40.0, 200.0])
    hi = Image.fromarray(np.clip(ov, 0, 255).astype(np.uint8))
    d = ImageDraw.Draw(hi)
    for gname, (x0, y0, x1, y1) in GLYPH_BOXES.items():
        if y1 >= crop[1] and y0 < crop[3] and x1 >= crop[0] and x0 < crop[2]:
            d.rectangle(
                [(max(x0, crop[0]) - crop[0]) * z, (max(y0, crop[1]) - crop[1]) * z,
                 (min(x1, crop[2] - 1) - crop[0]) * z, (min(y1, crop[3] - 1) - crop[1]) * z],
                outline=(0, 255, 0), width=2,
            )
    p = OUT_DIR / "08_pole_mask_overlay_before_8x.png"
    hi.save(p, "PNG")
    out["08_pole_mask_overlay_before_8x.png"] = str(p)

    # Full upright after tile (1x, exact pixel output for downstream inspection)
    p = OUT_DIR / "09_after_tile_upright_1x.png"
    aim.save(p, "PNG")
    out["09_after_tile_upright_1x.png"] = str(p)
    p = OUT_DIR / "10_after_tile_stored_1x.png"
    _u8(after_stored).save(p, "PNG")
    out["10_after_tile_stored_1x.png"] = str(p)
    return out


def mask_spans_report(mask_upr: np.ndarray) -> dict[str, Any]:
    spans = []
    for y in range(mask_upr.shape[0]):
        xs = np.where(mask_upr[y])[0]
        if len(xs):
            spans.append([int(y), int(xs[0]), int(xs[-1])])
    return {
        "rows_touched": [spans[0][0], spans[-1][0]] if spans else None,
        "total_mask_pixels": int(mask_upr.sum()),
        "col_range": [min(s[1] for s in spans), max(s[2] for s in spans)] if spans else None,
        "spans_by_row": spans,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--skip-pipeline-check", action="store_true")
    args = ap.parse_args(argv)
    t0 = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    prod = extract_production_tile()
    stored = prod["_stored"]
    pipe = None if args.skip_pipeline_check else verify_atlas_tile_matches_pipeline(stored)

    auto_boxes = detect_glyph_boxes_auto(_upright(stored))

    # ---- Run helper on the production atlas tile ----
    after_stored, mask_upr = inpaint_bld01587_pole_stub(stored, return_mask=True)
    ev = evaluate(stored, after_stored, mask_upr)

    # ---- Also run on the pre-WebP pipeline harmonized tile (exact bake input) ----
    pipe_ev = None
    if pipe and "_pipeline_tile" in pipe:
        py = pipe["_pipeline_tile"]
        py_after, py_mask = inpaint_bld01587_pole_stub(py, return_mask=True)
        pipe_ev = evaluate(py, py_after, py_mask)
        pipe_ev["mask_pixels"] = int(py_mask.sum())
        pipe_ev["mask_spans"] = mask_spans_report(py_mask)
        pipe_ev["identical_mask_to_atlas_tile"] = bool(np.array_equal(py_mask, mask_upr))

    sheets = render_sheets(stored, after_stored, mask_upr)
    span_info = mask_spans_report(mask_upr)

    # Insertion hook snippet for W6
    helper_src_lines = []
    src = Path(__file__).read_text(encoding="utf-8").splitlines()
    start = next(i for i, ln in enumerate(src) if ln.startswith("def inpaint_bld01587_pole_stub("))
    end = next(i for i, ln in enumerate(src[start + 1 :], start + 1) if ln.startswith("# ---") or ln.startswith("def _upright"))
    helper_src_lines = src[start:end]

    report = {
        "script": str(Path(__file__).resolve()),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "task": "Wave-11 bld_01587:1 (tile 44, Shot 17 17-P2-1) blue-fascia pole-stub inpaint",
        "coordinate_frames": {
            "stored_atlas_frame": (
                "raycast_wall/harmonize_facade output [268,372,3]; s_min at x=0, s_max at x=371; "
                "atlas packs this array as-is. Production helper takes and returns this frame."
            ),
            "viewer_upright_frame": (
                "tile[:, ::-1, :] (x_u = 371 - x_stored); all measurements and the mask spans in this report "
                "are upright. buildingBuilder.appendRealFacadeWall swaps u0<->u1 (double-flip contract) so the "
                "rendered wall is un-mirrored; the inpaint never touches yaw/UV math."
            ),
            "y_to_row": "row = (6.26 - y)/7.90*268 for the current window (-0.100, 1.093, -1.64, 6.26)",
        },
        "insertion_hook": {
            "file": "tools/streetview-pipeline/build_facade_atlases.py",
            "function": "_evaluate_candidate",
            "after_line": "img = harmonize_facade(rgb)",
            "before_line": "post = post_pixel_metrics(img)",
            "code": (
                "    img = harmonize_facade(rgb)\n"
                "    if (wall.fid, wall.edge_index) == (\"bld_01587\", 1):\n"
                "        img = inpaint_bld01587_pole_stub(img)\n"
                "    post = post_pixel_metrics(img)"
            ),
            "note": (
                "Put inpaint_bld01587_pole_stub() (pure numpy, below) at module level in "
                "build_facade_atlases.py. The hook runs on the harmonized float tile BEFORE the post-harmonise "
                "gates and BEFORE atlas packing, so post_pixel_metrics/decoded QA and the WebP atlas all see "
                "the inpainted pixels. img is in stored orientation; helper mirrors internally."
            ),
        },
        "helper_source": "\n".join(helper_src_lines),
        "production_tile": {k: v for k, v in prod.items() if not k.startswith("_")},
        "auto_glyph_boxes_upright": auto_boxes,
        "glyph_boxes_used_upright": {k: list(v) for k, v in GLYPH_BOXES.items()},
        "pipeline_render_check": {k: v for k, v in (pipe or {}).items() if not k.startswith("_")},
        "mask": span_info,
        "evaluation_atlas_tile": ev,
        "evaluation_pipeline_tile": pipe_ev,
        "visual_outputs": sheets,
        "reproduction": {
            "verification_on_pipeline_tile_matches": (
                pipe_ev is not None
                and pipe_ev["gate_pass"]
                and pipe_ev["pixel_evidence"]["changed_pixels"] > 0
                and pipe_ev["pixel_evidence"]["changed_inside_glyph_boxes"]
                == {"phone_62785548": 0, "phone_6212739": 0, "luoyang_bearing": 0}
            ),
            "atlas_tile_gate_pass": ev["gate_pass"],
        },
        "audit_elapsed_s": round(time.time() - t0, 1),
    }
    REPORT_JSON.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    pe = ev["pixel_evidence"]
    bm = ev["brown_metrics"]
    cm = ev["blue_fascia_color_match"]
    print(f"[wave11] tile {stored.shape} atlas={prod['atlas_path']} pixels={prod['pixels_rect']}")
    if pipe:
        print(
            f"[wave11] pipeline render check: out={pipe['out_w']}x{pipe['out_h']} window={pipe['override_window']} "
            f"mean_abs_diff_atlas_vs_pipeline={pipe.get('mean_abs_diff_atlas_vs_pipeline')}"
        )
    print(f"[wave11] auto glyph boxes: {auto_boxes.get('phone_62785548_auto')} {auto_boxes.get('phone_6212739_auto')}")
    print(f"[wave11] mask: rows {span_info['rows_touched']} cols {span_info['col_range']} pixels={span_info['total_mask_pixels']}")
    print(f"[wave11] changed={pe['changed_pixels']} bbox={pe['changed_bbox_upright']} glyph_mod={pe['changed_inside_glyph_boxes']}")
    print(f"[wave11] leading6 cols={pe['leading6_upright_cols']} margin_px={pe['leading6_left_margin_px_unchanged']} changed_in_6_bbox={pe['six_bbox_changed_px']}")
    print(f"[wave11] brown band {bm['brown_px_before_band']} -> {bm['brown_px_after_band']} (={ev['gates']['brown_reduction_in_band_pct']}% reduction); in-mask {bm['brown_px_before_in_mask']} -> {bm['brown_px_after_in_mask']}")
    print(f"[wave11] color match: fill_rgb={cm['fill_blue_rows_mean_rgb_after']} clean={cm['clean_fascia_mean_rgb']} dE={cm['fill_vs_clean_lab_delta_e']} row_ref_delta_mean_abs={cm['per_row_fill_vs_adjacent_10px_mean_abs_rgb']} hf_std={cm['fill_blue_grain_hf_std']}/{cm['clean_fascia_grain_hf_std']} |dx|={cm['fill_mean_abs_dx']}/{cm['clean_fascia_mean_abs_dx']}")
    print(f"[wave11] post before: {ev['post_metrics_before_stored']}")
    print(f"[wave11] post after : {ev['post_metrics_after_stored']}")
    print(f"[wave11] decoded q85 after: {ev['decoded_q85_after']}")
    print(f"[wave11] gates: { {k: v for k, v in ev['gates'].items() if isinstance(v, bool)} }  PASS={ev['gate_pass']}")
    if pipe_ev:
        print(f"[wave11] pipeline-tile gate_pass={pipe_ev['gate_pass']} changed={pipe_ev['pixel_evidence']['changed_pixels']} mask_identical={pipe_ev['identical_mask_to_atlas_tile']}")
    print(f"[wave11] wrote {REPORT_JSON} ({REPORT_JSON.stat().st_size} B) in {report['audit_elapsed_s']}s")
    print(f"[wave11] sheets: {json.dumps(sheets, ensure_ascii=False)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
