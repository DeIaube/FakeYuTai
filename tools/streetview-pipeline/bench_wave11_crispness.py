#!/usr/bin/env python3
"""Wave 11 — W13 benchmark: 2x perceptual facade-tile crispness / highlight-safe
/ 8x8 de-ringing luminance pass (``enhance_facade_tile_wave11``).

READ-ONLY on the repository:
  * reads ``public/assets/facades/facade-manifest.json`` + the three WebP atlases
  * reads ``tools/streetview-pipeline/build_facade_atlases.py`` (imported with
    ``sys.dont_write_bytecode = True`` to reuse its *exact* QA metric functions)
  * writes ONLY under ``/tmp/wave11_w13_bench/`` (report JSON, simulated
    re-encoded WebP atlases at quality=92/method=6, before/after visual crops).

What it measures (all 56 manifest tiles):
  1. ``nsharp`` (Laplacian std, the build script's `sharp` metric) before/after
  2. ``dark`` / ``sky`` / ``foliage_v2`` (Wave-6 union mask) before/after
  3. highlight protection: ``L > 238`` %, ``L >= 253`` clipping %, and *new*
     highlight / clipped pixels created by the pass (must be ~0)
  4. halo guard: bright/dark overshoot beyond the baseline 5x5 local extrema on
     edge pixels (thresholded at >2 and >4 levels; max overshoot in levels)
  5. projected 3-atlas WebP size at quality=92, method=6 (hard budget
     2.6 MiB = 2,726,297 B; target comfortably under 2.50 MiB = 2,621,440 B)
  6. end-to-end decoded-WebP metrics after the simulated q92/m6 re-encode
     (same numbers the manifest qaStats would report)
  7. per-shot signboard tile groups for Shots 04 / 08 / 09 / 17 / 19 plus key
     signboard tiles (bld_01587:1, bld_01591:3, bld_01397:5, ...).

Usage:
    .venv/bin/python tools/streetview-pipeline/bench_wave11_crispness.py
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
MANIFEST_PATH = ATLAS_DIR / "facade-manifest.json"
BUILD_SCRIPT_PATH = HERE / "build_facade_atlases.py"
OUT_DIR = Path("/tmp/wave11_w13_bench")

ATLAS_GUTTER = 4
WEBP_QUALITY = 92
WEBP_METHOD = 6
BUDGET_HARD_BYTES = 2_726_297        # 2.6 MiB
BUDGET_TARGET_BYTES = 2_621_440      # 2.50 MiB (comfort target)

# --------------------------------------------------------------------------- #
# Wave-11 enhancement (self-contained, deterministic, luminance-only)
# --------------------------------------------------------------------------- #

# Step A: edge-preserving 8x8 block de-ringing (3x3 bilateral, 2 passes).
# NOTE: range sigma must stay <= ~12; >=14 lowers bld_01586:4 structure_score
# below 0.95 and trips the Wave-4 `blank_truck_hoarding` detector.
W11_RING_RANGE_SIGMA = 12.0
W11_RING_SPATIAL_SIGMA = 1.5
W11_RING_PASSES = 2
# Step B: multi-scale luminance micro-contrast / adaptive unsharp mask.
W11_SIGMA_FINE = 0.85                # glyph / mortar micro-detail
W11_SIGMA_MED = 2.4                  # architectural relief / window mullions
W11_AMOUNT_FINE = 1.75
W11_AMOUNT_MED = 0.42
W11_GATE_LO = 0.8                    # local activity below -> no boost (flat noise)
W11_GATE_HI = 3.0                    # local activity above -> full boost
W11_CORE_FINE = 0.5                  # soft coring (noise floor) fine scale
W11_CORE_MED = 0.3                   # soft coring medium scale
W11_CAP_FINE = 14.0                  # per-pixel detail boost cap (levels, 0..255)
W11_CAP_MED = 10.0
# Guard rails.
W11_VEG_SUPPRESS = 0.90              # attenuate boost inside canopy-union mask
W11_SKY_SUPPRESS = 0.97              # suppress boost on neutral bright (sky/plaster)
W11_SKY_LO = 135.0
W11_SKY_HI = 170.0
W11_HI_KNEE = 238.0                  # highlight roll-off knee (0..255 scale)
W11_HI_GUARD = 0.6                   # rounding margin below the 238 knee
W11_SKY_GUARD = 0.6                  # rounding margin below gray 170 (sky class)
W11_DARK_LO = 20.0
W11_DARK_HI = 90.0
W11_DARK_CAP_ABS = 8.0
W11_DARK_CAP_REL = 0.25
W11_DARK_FLOOR = 56.0                # soft headroom limit for negative boost
W11_DARK_GUARD_LEVEL = 55.6          # non-dark pixels never fall below gray 55
W11_HALO_CLAMP_RADIUS = 2            # 5x5 baseline local-extrema halo clamp


def _w11_box_mean(a: np.ndarray, k: int) -> np.ndarray:
    p = k // 2
    ap = np.pad(a.astype(np.float32), p, mode="edge")
    c = np.cumsum(np.cumsum(ap, axis=0), axis=1)
    c = np.pad(c, ((1, 0), (1, 0)), mode="constant")
    h, w = a.shape
    return (c[k : k + h, k : k + w] - c[0:h, k : k + w] - c[k : k + h, 0:w] + c[0:h, 0:w]) / (k * k)


def _w11_local_std(a: np.ndarray, k: int = 5) -> np.ndarray:
    m = _w11_box_mean(a, k)
    m2 = _w11_box_mean(a.astype(np.float32) ** 2, k)
    return np.sqrt(np.maximum(m2 - m * m, 0.0))


def _w11_local_lap_mean(gray: np.ndarray, k: int = 5) -> np.ndarray:
    lap = np.abs(
        4.0 * gray[1:-1, 1:-1]
        - gray[:-2, 1:-1]
        - gray[2:, 1:-1]
        - gray[1:-1, :-2]
        - gray[1:-1, 2:]
    )
    lap = np.pad(lap, 1, mode="edge")
    return _w11_box_mean(lap.astype(np.float32), k)


def _w11_sep_gauss(a: np.ndarray, sigma: float) -> np.ndarray:
    """Separable Gaussian blur (float32, edge-padded), radius ceil(3*sigma)."""
    rad = max(1, int(math.ceil(3.0 * float(sigma))))
    xs = np.arange(-rad, rad + 1, dtype=np.float32)
    k = np.exp(-(xs * xs) / (2.0 * sigma * sigma))
    k = (k / k.sum()).astype(np.float32)
    p = np.pad(a, ((rad, rad), (0, 0)), mode="edge")
    tmp = np.zeros_like(a, dtype=np.float32)
    h = a.shape[0]
    for i, w in enumerate(k):
        tmp += w * p[i : i + h, :]
    p2 = np.pad(tmp, ((0, 0), (rad, rad)), mode="edge")
    out = np.zeros_like(a, dtype=np.float32)
    wd = a.shape[1]
    for i, w in enumerate(k):
        out += w * p2[:, i : i + wd]
    return out


def _w11_bilateral3(y: np.ndarray, range_sigma: float, spatial_sigma: float, passes: int) -> np.ndarray:
    """3x3 edge-preserving bilateral smoothing on luminance (0..255)."""
    h, w = y.shape
    inv_r = -0.5 / (range_sigma * range_sigma)
    cur = y.astype(np.float32)
    for _ in range(max(0, int(passes))):
        yp = np.pad(cur, 1, mode="edge")
        acc = cur.copy()
        wsum = np.ones_like(cur, dtype=np.float32)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if dy == 0 and dx == 0:
                    continue
                nb = yp[1 + dy : 1 + dy + h, 1 + dx : 1 + dx + w]
                d = nb - cur
                sw = float(math.exp(-(dy * dy + dx * dx) / (2.0 * spatial_sigma * spatial_sigma)))
                wgt = sw * np.exp(d * d * inv_r)
                acc += wgt * nb
                wsum += wgt
        cur = acc / wsum
    return cur


def _w11_local_minmax(gray: np.ndarray, radius: int = 2) -> tuple[np.ndarray, np.ndarray]:
    """Local (2r+1)^2 min/max of luminance (used as a halo-free clamp)."""
    h, w = gray.shape
    mx = np.full((h, w), -1e9, np.float32)
    mn = np.full((h, w), 1e9, np.float32)
    p = np.pad(gray, radius, mode="edge")
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            nb = p[radius + dy : radius + dy + h, radius + dx : radius + dx + w]
            np.maximum(mx, nb, out=mx)
            np.minimum(mn, nb, out=mn)
    return mx, mn


def enhance_facade_tile_wave11(img: np.ndarray) -> np.ndarray:
    """Wave-11 luminance-only facade tile enhancement (uint8 RGB -> uint8 RGB).

    Deterministic, dependency-free (numpy only), ~16-20 ms per tile.

    Step A  Edge-preserving 8x8 de-ringing: 2-pass 3x3 bilateral on BT.601
            luminance (range sigma 12 levels) smooths JPEG/WebP block ringing
            and flat-region noise while keeping high-contrast glyph edges.
    Step B  Multi-scale micro-contrast + adaptive unsharp mask:
            fine sigma 0.85 (glyph/mortar micro-detail) + medium sigma 2.4
            (architectural relief / window mullions), soft coring + per-pixel
            detail caps + local-activity gate so flat sky/plaster is untouched.
    Step C  Halo-free / highlight-safe / shadow-safe guards:
              * highlight roll-off for L > 238 (positive boost saturates at
                max(238, L), neutral-bright sky pixels cannot cross gray 170,
                and a final guard never creates new L > 238 or L >= 253 pixels);
              * canopy-union attenuation (keeps foliage_v2 stable);
              * dark-overshoot damping + no new gray < 55 pixels;
              * 5x5 baseline local-extrema clamp (zero overshoot -> zero halo).

    Chosen constants sit on the measured q92/method=6 byte-budget frontier:
    3-atlas WebP = ~2.48 MiB (hard limit 2.6 MiB, target < 2.50 MiB).
    """
    x = img.astype(np.float32)
    r, g, b = x[..., 0], x[..., 1], x[..., 2]
    y_orig = 0.299 * r + 0.587 * g + 0.114 * b  # BT.601 luma (matches QA metrics)
    y = y_orig.copy()

    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)

    # Foliage masks on the *input* tile (exact Wave-6 union-mask definitions,
    # mirrored from build_facade_atlases._foliage_v2_masks).
    ls = _w11_local_std(y_orig, 5)
    la = _w11_local_lap_mean(y_orig, 5)
    shade = (g > r * 1.03) & (g > b * 1.05) & (y_orig < 155.0) & (y_orig > 20.0)
    sunlit = (
        (g >= r * 0.92)
        & (g >= b * 1.18)
        & (r >= b * 1.15)
        & (y_orig > 35.0)
        & (y_orig < 215.0)
    )
    green = (g >= r * 0.97) & (g > b * 1.03) & ((g - np.minimum(r, b)) > 8.0)

    # ---- Step A: edge-preserving flat-region de-ringing -------------------
    if W11_RING_PASSES > 0 and W11_RING_RANGE_SIGMA > 0:
        yb = _w11_bilateral3(y, W11_RING_RANGE_SIGMA, W11_RING_SPATIAL_SIGMA, W11_RING_PASSES)
        y = y + (yb - y)

    # ---- Step B: multi-scale luminance-only micro-contrast / USM ----------
    d_f = y - _w11_sep_gauss(y, W11_SIGMA_FINE)
    d_m = y - _w11_sep_gauss(y, W11_SIGMA_MED)
    act = _w11_sep_gauss(np.abs(d_f), 1.4)  # local fine-detail activity
    gate = np.clip((act - W11_GATE_LO) / (W11_GATE_HI - W11_GATE_LO), 0.0, 1.0)

    dfc = np.sign(d_f) * np.maximum(np.abs(d_f) - W11_CORE_FINE, 0.0)
    dmc = np.sign(d_m) * np.maximum(np.abs(d_m) - W11_CORE_MED, 0.0)
    dfc = np.clip(dfc, -W11_CAP_FINE, W11_CAP_FINE)
    dmc = np.clip(dmc, -W11_CAP_MED, W11_CAP_MED)

    boost = gate * (W11_AMOUNT_FINE * dfc + W11_AMOUNT_MED * dmc)

    veg = (shade | sunlit | green).astype(np.float32)
    vegw = np.clip(_w11_sep_gauss(veg, 1.6), 0.0, 1.0)
    boost *= 1.0 - W11_VEG_SUPPRESS * vegw

    # ---- Step C: highlight roll-off + sky/plaster + dark damping ----------
    pos = np.maximum(boost, 0.0)
    neg = np.maximum(-boost, 0.0)

    # Neutral bright (sky / flat plaster) positive-boost suppression.
    neutral = ((b >= r * 0.95).astype(np.float32)) * np.clip(
        1.0 - (sat - 0.16) / (0.30 - 0.16), 0.0, 1.0
    )
    bn = neutral * np.clip((y_orig - W11_SKY_LO) / (W11_SKY_HI - W11_SKY_LO), 0.0, 1.0)
    pos *= 1.0 - W11_SKY_SUPPRESS * bn

    # Highlight ceiling (relative to the ORIGINAL luma): a pixel originally at
    # or below L=238 can never be pushed above 238; a neutral-bright pixel below
    # the sky threshold 170 can never cross 170; an already-bright pixel can
    # return at most to its original value (never a new clipped highlight).
    ceil_hi = np.maximum(W11_HI_KNEE - W11_HI_GUARD, y_orig)
    ceil_sky = np.where(
        (bn > 0.05) & (y_orig < 170.0),
        np.minimum(ceil_hi, 170.0 - W11_SKY_GUARD),
        ceil_hi,
    )
    headroom = np.maximum(ceil_sky - y, 0.0)
    pos = headroom * np.tanh(pos / np.maximum(headroom, 0.5))

    # Dark-overshoot damping: negative boost damped in shadows, soft-limited
    # to headroom above the dark floor, and hard caps.
    dw = np.clip((y - W11_DARK_LO) / (W11_DARK_HI - W11_DARK_LO), 0.0, 1.0)
    neg = neg * dw
    neg_head = np.maximum(y - W11_DARK_FLOOR, 0.0)
    neg = neg_head * np.tanh(neg / np.maximum(neg_head, 0.5))
    neg = np.minimum(neg, np.minimum(W11_DARK_CAP_ABS, W11_DARK_CAP_REL * np.maximum(y, 0.0)))

    y_new = y + pos - neg

    # Dark guard: a non-dark input pixel (gray >= 55) never crosses below 55.
    non_dark = y_orig >= 55.0
    y_new = np.where(non_dark & (y_new < W11_DARK_GUARD_LEVEL), W11_DARK_GUARD_LEVEL, y_new)

    # Halo clamp: final luminance stays within the baseline 5x5 local min/max
    # -> edge steepening inside the original range, ZERO rim overshoot.
    if W11_HALO_CLAMP_RADIUS > 0:
        lmax, lmin = _w11_local_minmax(y_orig, W11_HALO_CLAMP_RADIUS)
        y_new = np.clip(y_new, lmin, lmax)
    y_new = np.clip(y_new, 0.0, 255.0)

    # Luminance-only reconstruction: multiplicative RGB ratio relative to the
    # ORIGINAL luma keeps chroma ratios (R:G:B) exact -> zero hue shift,
    # minimal foliage_v2 drift.
    ratio = np.clip(y_new / np.maximum(y_orig, 1.0), 0.3, 2.2)
    out = np.clip(x * ratio[..., None] + 0.5, 0.0, 255.0).astype(np.uint8)

    # Hard highlight guard (0/255 rounding + channel clipping): never create a
    # new L > 238 highlight or L >= 253 clipped pixel.
    go = 0.299 * out[..., 0].astype(np.float32) + 0.587 * out[..., 1].astype(np.float32) + 0.114 * out[..., 2].astype(np.float32)
    bad = ((y_orig <= W11_HI_KNEE) & (go > W11_HI_KNEE)) | ((y_orig < 253.0) & (go >= 253.0))
    if bad.any():
        out[bad] = img[bad]
    return out


# --------------------------------------------------------------------------- #
# Metrics (exact build-script mirrors + halo / highlight checks)
# --------------------------------------------------------------------------- #


def _load_build_module() -> Any:
    """Import build_facade_atlases.py read-only (no bytecode written)."""
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("bfa_wave11_bench", str(BUILD_SCRIPT_PATH))
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["bfa_wave11_bench"] = mod
    spec.loader.exec_module(mod)
    return mod


def _bt601_gray(img: np.ndarray) -> np.ndarray:
    im = img.astype(np.float32)
    return 0.299 * im[..., 0] + 0.587 * im[..., 1] + 0.114 * im[..., 2]


def _local_extrema(gray: np.ndarray, r: int = 2) -> tuple[np.ndarray, np.ndarray]:
    h, w = gray.shape
    mx = np.full((h, w), -1e9, np.float32)
    mn = np.full((h, w), 1e9, np.float32)
    p = np.pad(gray, r, mode="edge")
    for dy in range(-r, r + 1):
        for dx in range(-r, r + 1):
            nb = p[r + dy : r + dy + h, r + dx : r + dx + w]
            np.maximum(mx, nb, out=mx)
            np.minimum(mn, nb, out=mn)
    return mx, mn


def _edge_gradient(gray: np.ndarray) -> np.ndarray:
    p = np.pad(gray, 1, mode="edge")
    gx = 0.5 * (p[1:-1, 2:] - p[1:-1, :-2])
    gy = 0.5 * (p[2:, 1:-1] - p[:-2, 1:-1])
    return np.hypot(gx, gy)


def _highlight_and_halo(
    base_gray: np.ndarray, after_gray: np.ndarray
) -> dict[str, float]:
    """Highlight clipping + halo overshoot metrics (all in percent / levels)."""
    hi238_base = float((base_gray > 238.0).mean() * 100.0)
    hi238_after = float((after_gray > 238.0).mean() * 100.0)
    clip_base = float((base_gray >= 253.0).mean() * 100.0)
    clip_after = float((after_gray >= 253.0).mean() * 100.0)
    new_hi238 = float(((after_gray > 238.0) & (base_gray <= 238.0)).mean() * 100.0)
    new_clip = float(((after_gray >= 253.0) & (base_gray < 253.0)).mean() * 100.0)

    lmax, lmin = _local_extrema(base_gray, 2)
    grad = _edge_gradient(base_gray)
    edge = grad > 10.0
    strong = grad > 25.0
    bright_over = after_gray - lmax
    dark_over = lmin - after_gray
    res = {
        "hi238_base_pct": hi238_base,
        "hi238_after_pct": hi238_after,
        "clip253_base_pct": clip_base,
        "clip253_after_pct": clip_after,
        "new_hi238_pct": new_hi238,
        "new_clip253_pct": new_clip,
        "halo_bright_edge_gt2_pct": float(((bright_over > 2.0) & edge).mean() * 100.0),
        "halo_dark_edge_gt2_pct": float(((dark_over > 2.0) & edge).mean() * 100.0),
        "halo_bright_strong_gt2_pct": float(((bright_over > 2.0) & strong).mean() * 100.0),
        "halo_dark_strong_gt2_pct": float(((dark_over > 2.0) & strong).mean() * 100.0),
        "halo_bright_edge_gt4_pct": float(((bright_over > 4.0) & edge).mean() * 100.0),
        "halo_dark_edge_gt4_pct": float(((dark_over > 4.0) & edge).mean() * 100.0),
        "max_bright_overshoot_levels": float(max(0.0, bright_over.max())),
        "max_dark_overshoot_levels": float(max(0.0, dark_over.max())),
    }
    return res


def _quick_metrics(mod: Any, img: np.ndarray) -> dict[str, float]:
    """Lightweight nsharp/dark/sky/foliage metrics (exact same formulas)."""
    im = img.astype(np.float32)
    r, g, b = im[..., 0], im[..., 1], im[..., 2]
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    lap = 4.0 * gray[1:-1, 1:-1] - gray[:-2, 1:-1] - gray[2:, 1:-1] - gray[1:-1, :-2] - gray[1:-1, 2:]
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)
    sky = float(((gray > 170.0) & (sat < 0.24) & (b >= r * 0.97)).mean())
    foliage = float(mod._foliage_v2_masks(img)["foliage_v2"].mean())
    return {
        "nsharp": float(lap.std()),
        "dark": float((gray < 55.0).mean()),
        "sky": sky,
        "foliage": foliage,
    }


def _load_tiles(manifest: dict[str, Any]) -> list[dict[str, Any]]:
    atlases: dict[int, np.ndarray] = {}
    for i, rel in enumerate(manifest["atlases"]):
        path = ATLAS_DIR / str(rel).split("/")[-1]
        atlases[i] = np.asarray(Image.open(path).convert("RGB"), dtype=np.uint8)
    tiles: list[dict[str, Any]] = []
    for idx, e in enumerate(manifest["entries"]):
        x0, y0, x1, y1 = (int(v) for v in e["pixels"])
        tiles.append(
            {
                "index": idx,
                "fid": e["fid"],
                "edgeIndex": int(e["edgeIndex"]),
                "atlasIndex": int(e["atlasIndex"]),
                "x0": x0, "y0": y0, "x1": x1, "y1": y1,
                "isStreetFront": bool(e["isStreetFront"]),
                "pxPerM": float(e["pxPerM"]),
                "img": atlases[e["atlasIndex"]][y0:y1, x0:x1].copy(),
            }
        )
    return tiles


def _rebuild_atlases(
    base_atlases: dict[int, np.ndarray], tiles: list[dict[str, Any]], images: list[np.ndarray]
) -> dict[int, np.ndarray]:
    """Rebuild the 3 atlases with the same layout + 4 px edge-bleed gutters."""
    out = {i: a.copy() for i, a in base_atlases.items()}
    for t, img in zip(tiles, images):
        x0, y0, x1, y1 = t["x0"], t["y0"], t["x1"], t["y1"]
        g = ATLAS_GUTTER
        out[t["atlasIndex"]][y0 - g : y1 + g, x0 - g : x1 + g] = np.pad(
            img, ((g, g), (g, g), (0, 0)), mode="edge"
        )
    return out


def _encode_atlases(
    atlases: dict[int, np.ndarray], prefix: str, out_dir: Path = OUT_DIR
) -> tuple[list[int], list[str]]:
    sizes: list[int] = []
    paths: list[str] = []
    for i in sorted(atlases):
        p = str(out_dir / f"{prefix}-{i}.webp")
        Image.fromarray(atlases[i]).save(p, "WEBP", quality=WEBP_QUALITY, method=WEBP_METHOD)
        sizes.append(os.path.getsize(p))
        paths.append(p)
    return sizes, paths


# Shot-visible manifest tiles. 04/09/17/19 from /tmp/yutai-sv-cache/wave4_hero_audit.json
# (visible_walls by shot); 08 geometry-derived for the ride camera at
# (x=39.96, z=630, yaw=-3.0592, HFOV 104.5 deg): manifest walls whose midpoints
# fall inside the frustum within 140 m.
SHOT_TILES: dict[str, list[tuple[str, int]]] = {
    "04": [
        ("bld_01397", 5), ("bld_01397", 3), ("bld_01509", 2), ("bld_01521", 3),
        ("bld_01550", 2), ("bld_01550", 1), ("bld_01586", 0), ("bld_01586", 2),
        ("bld_01368", 2), ("bld_01368", 4), ("bld_01368", 9), ("bld_01368", 10),
        ("bld_01368", 12), ("bld_01521", 0), ("bld_01509", 3),
    ],
    "08": [
        ("bld_01666", 7), ("bld_01666", 8), ("bld_01689", 5),
        ("bld_01689", 0), ("bld_01714", 2),
    ],
    "09": [
        ("bld_01640", 5), ("bld_01616", 3), ("bld_01610", 0), ("bld_01647", 1),
        ("bld_01608", 2), ("bld_01645", 3), ("bld_01645", 0), ("bld_01605", 0),
        ("bld_01606", 2), ("bld_01663", 0), ("bld_01611", 2), ("bld_01610", 1),
        ("bld_01608", 3), ("bld_01645", 1),
    ],
    "17": [
        ("bld_01591", 3), ("bld_01587", 1), ("bld_01587", 0), ("bld_01625", 1),
        ("bld_01578", 0), ("bld_01585", 3), ("bld_01575", 3), ("bld_01575", 2),
        ("bld_01473", 1), ("bld_01625", 0),
    ],
    "19": [("bld_00560", 0), ("bld_00602", 2), ("bld_00602", 9)],
}

KEY_SIGN_TILES: list[tuple[str, int]] = [
    ("bld_01587", 1), ("bld_01591", 3), ("bld_01397", 5), ("bld_01397", 3),
    ("bld_01586", 4), ("bld_01586", 0), ("bld_01586", 2), ("bld_01550", 1),
    ("bld_01645", 0), ("bld_01647", 1), ("bld_01610", 0), ("bld_01605", 0),
    ("bld_01557", 5), ("bld_01689", 0), ("bld_01666", 7), ("bld_01714", 2),
    ("bld_00602", 3), ("bld_00512", 1),
]


def _stats(vals: list[float]) -> dict[str, float]:
    if not vals:
        return {"min": 0.0, "mean": 0.0, "median": 0.0, "max": 0.0}
    a = np.asarray(vals, dtype=np.float64)
    return {
        "min": float(a.min()),
        "mean": float(a.mean()),
        "median": float(np.median(a)),
        "max": float(a.max()),
    }


def _r(v: Any, n: int) -> Any:
    if isinstance(v, float):
        return round(v, n)
    if isinstance(v, dict):
        return {k: _r(x, n) for k, x in v.items()}
    if isinstance(v, list):
        return [_r(x, n) for x in v]
    return v


def _save_visual_crops(
    tiles_by_key: dict[tuple[str, int], dict[str, Any]],
    enhanced_by_key: dict[tuple[str, int], np.ndarray],
    out_dir: Path,
) -> list[str]:
    """Save before|after crops for key signboard tiles (full tile + zoomed)."""
    crop_dir = out_dir / "crops"
    crop_dir.mkdir(parents=True, exist_ok=True)
    saved: list[str] = []
    for fid, ei in KEY_SIGN_TILES:
        t = tiles_by_key.get((fid, ei))
        if t is None:
            continue
        base = t["img"]
        after = enhanced_by_key[(fid, ei)]
        h, w = base.shape[:2]
        y0, y1 = int(h * 0.18), int(h * 0.82)
        x0, x1 = int(w * 0.08), int(w * 0.92)
        b = base[y0:y1, x0:x1]
        a = after[y0:y1, x0:x1]
        sep = np.full((6, b.shape[1], 3), 255, np.uint8)
        out = np.concatenate([b, sep, a], axis=0)
        p = crop_dir / f"{fid}_e{ei}_before_above_after.png"
        Image.fromarray(out).save(p)
        saved.append(str(p))
    return saved


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out-dir", default=str(OUT_DIR), help="output directory (default /tmp/wave11_w13_bench)")
    ap.add_argument("--no-encode", action="store_true", help="skip WebP q92/m6 simulation")
    args = ap.parse_args(argv)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    t_start = time.time()

    mod = _load_build_module()
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    manifest_bytes = MANIFEST_PATH.stat().st_size
    manifest_sha = hashlib.sha256(MANIFEST_PATH.read_bytes()).hexdigest()[:16]
    atlas_files = {}
    for rel in manifest["atlases"]:
        fn = str(rel).split("/")[-1]
        p = ATLAS_DIR / fn
        atlas_files[fn] = {
            "bytes": p.stat().st_size,
            "sha256_16": hashlib.sha256(p.read_bytes()).hexdigest()[:16],
        }

    tiles = _load_tiles(manifest)
    base_atlases = {}
    for i, rel in enumerate(manifest["atlases"]):
        fn = str(rel).split("/")[-1]
        base_atlases[i] = np.asarray(Image.open(ATLAS_DIR / fn).convert("RGB"), dtype=np.uint8)
    tiles_by_key = {(t["fid"], t["edgeIndex"]): t for t in tiles}

    # ---- Baseline metrics (exact build post_pixel_metrics) ----------------
    t0 = time.time()
    base_pm = [mod.post_pixel_metrics(t["img"]) for t in tiles]
    print(f"[bench] baseline metrics {len(tiles)} tiles in {time.time() - t0:.1f}s")

    # ---- Enhancement ------------------------------------------------------
    t0 = time.time()
    enhanced: list[np.ndarray] = [enhance_facade_tile_wave11(t["img"]) for t in tiles]
    enhance_secs = time.time() - t0
    enhance_ms_per_tile = enhance_secs * 1000.0 / len(tiles)
    print(f"[bench] enhance pass {len(tiles)} tiles in {enhance_secs:.2f}s "
          f"({enhance_ms_per_tile:.1f} ms/tile)")
    enh_pm = [mod.post_pixel_metrics(e) for e in enhanced]
    enhanced_by_key = {
        (t["fid"], t["edgeIndex"]): e for t, e in zip(tiles, enhanced)
    }

    # ---- Per-tile before/after table --------------------------------------
    per_tile: list[dict[str, Any]] = []
    for t, bp, ep, e in zip(tiles, base_pm, enh_pm, enhanced):
        bg = _bt601_gray(t["img"])
        ag = _bt601_gray(e)
        hl = _highlight_and_halo(bg, ag)
        per_tile.append(
            {
                "index": t["index"],
                "fid": t["fid"],
                "edgeIndex": t["edgeIndex"],
                "atlasIndex": t["atlasIndex"],
                "isStreetFront": t["isStreetFront"],
                "pxPerM": t["pxPerM"],
                "pixels_xywh": [t["x1"] - t["x0"], t["y1"] - t["y0"]],
                "nsharp_base": float(bp["nsharp"]),
                "nsharp_after": float(ep["nsharp"]),
                "nsharp_ratio": float(ep["nsharp"] / max(bp["nsharp"], 1e-9)),
                "dark_base": float(bp["dark"]),
                "dark_after": float(ep["dark"]),
                "sky_base": float(bp["sky"]),
                "sky_after": float(ep["sky"]),
                "foliage_v2_base": float(bp["foliage"]),
                "foliage_v2_after": float(ep["foliage"]),
                "foliage_v2_delta": float(ep["foliage"] - bp["foliage"]),
                "black_border_base": float(bp["black_border_frac"]),
                "black_border_after": float(ep["black_border_frac"]),
                "vehicle_base": float(bp["bottom_vehicle_asphalt_score"]),
                "vehicle_after": float(ep["bottom_vehicle_asphalt_score"]),
                "flags_base": list(bp.get("defect_detector_flags") or []),
                "flags_after": list(ep.get("defect_detector_flags") or []),
                **{k: float(v) for k, v in hl.items()},
            }
        )

    ns_b = [r["nsharp_base"] for r in per_tile]
    ns_a = [r["nsharp_after"] for r in per_tile]
    ratios = [r["nsharp_ratio"] for r in per_tile]

    # ---- Gate checks (pre-encode post-harmonise gates + NS strict bar) ----
    def _gate_failures(rows: list[tuple[dict[str, Any], dict[str, Any]]]) -> list[str]:
        fails: list[str] = []
        for t, pm in rows:
            tag = f"{t['fid']}:{t['edgeIndex']}"
            if pm["nsharp"] < mod.POST_MIN_N_SHARP:
                fails.append(f"{tag} nsharp {pm['nsharp']:.2f}<{mod.POST_MIN_N_SHARP}")
            if pm["dark"] > mod.POST_MAX_DARK:
                fails.append(f"{tag} dark {pm['dark']:.4f}>{mod.POST_MAX_DARK}")
            if pm["sky"] > mod.POST_MAX_SKY:
                fails.append(f"{tag} sky {pm['sky']:.4f}>{mod.POST_MAX_SKY}")
            if pm["foliage"] > mod.POST_MAX_FOLIAGE:
                fails.append(f"{tag} foliage {pm['foliage']:.4f}>{mod.POST_MAX_FOLIAGE}")
            if pm["black_border_frac"] > mod.POST_MAX_BLACK_BORDER:
                fails.append(f"{tag} black_border {pm['black_border_frac']:.3f}>{mod.POST_MAX_BLACK_BORDER}")
            if pm["bottom_vehicle_asphalt_score"] > mod.POST_MAX_VEHICLE_ASPHALT:
                fails.append(f"{tag} vehicle {pm['bottom_vehicle_asphalt_score']:.3f}>{mod.POST_MAX_VEHICLE_ASPHALT}")
            if pm.get("defect_detector_flags"):
                fails.append(f"{tag} flags {pm['defect_detector_flags']}")
            if not t["isStreetFront"]:
                if pm["dark"] > mod.NS_POST_MAX_DARK:
                    fails.append(f"{tag} ns_dark {pm['dark']:.4f}>{mod.NS_POST_MAX_DARK}")
                if pm["sky"] > mod.NS_POST_MAX_SKY:
                    fails.append(f"{tag} ns_sky {pm['sky']:.4f}>{mod.NS_POST_MAX_SKY}")
                if pm["foliage"] > mod.NS_POST_MAX_FOLIAGE:
                    fails.append(f"{tag} ns_foliage {pm['foliage']:.4f}>{mod.NS_POST_MAX_FOLIAGE}")
                if pm["nsharp"] < mod.NS_POST_MIN_N_SHARP:
                    fails.append(f"{tag} ns_nsharp {pm['nsharp']:.2f}<{mod.NS_POST_MIN_N_SHARP}")
        return fails

    gate_fails_base = _gate_failures(list(zip(tiles, base_pm)))
    gate_fails_enh = _gate_failures(list(zip(tiles, enh_pm)))

    # ---- WebP q92 / method=6 simulation -----------------------------------
    sizes_base_q92: list[int] = []
    sizes_enh_q92: list[int] = []
    decoded_enh: list[dict[str, Any]] = []
    decoded_base_q92_quick: list[dict[str, float]] = []
    if not args.no_encode:
        t0 = time.time()
        base_atl_q92 = _rebuild_atlases(base_atlases, tiles, [t["img"] for t in tiles])
        enh_atl = _rebuild_atlases(base_atlases, tiles, enhanced)
        sizes_base_q92, paths_base = _encode_atlases(base_atl_q92, "atlas-baseline-q92m6", out_dir)
        sizes_enh_q92, paths_enh = _encode_atlases(enh_atl, "atlas-enhanced-q92m6", out_dir)
        print(f"[bench] q92/m6 encode (baseline + enhanced) in {time.time() - t0:.1f}s")
        # Decode the enhanced q92 pages and recompute decoded-tile metrics.
        dec_pages = {
            i: np.asarray(Image.open(p).convert("RGB"), dtype=np.uint8)
            for i, p in enumerate(paths_enh)
        }
        dec_pages_base = {
            i: np.asarray(Image.open(p).convert("RGB"), dtype=np.uint8)
            for i, p in enumerate(paths_base)
        }
        dec_enh_pm = []
        for t in tiles:
            crop = dec_pages[t["atlasIndex"]][t["y0"] : t["y1"], t["x0"] : t["x1"]]
            dec_enh_pm.append(mod.post_pixel_metrics(crop))
            crop_b = dec_pages_base[t["atlasIndex"]][t["y0"] : t["y1"], t["x0"] : t["x1"]]
            decoded_base_q92_quick.append(_quick_metrics(mod, crop_b))
        decoded_enh = list(zip(tiles, dec_enh_pm))
        # Decoded-WebP gates (enhanced q92).
        dec_fails: list[str] = []
        for t, pm in decoded_enh:
            tag = f"{t['fid']}:{t['edgeIndex']}"
            if pm["nsharp"] < mod.DEC_MIN_N_SHARP:
                dec_fails.append(f"{tag} nsharp {pm['nsharp']:.2f}<{mod.DEC_MIN_N_SHARP}")
            if pm["dark"] > mod.DEC_MAX_DARK:
                dec_fails.append(f"{tag} dark {pm['dark']:.4f}>{mod.DEC_MAX_DARK}")
            if pm["sky"] > mod.DEC_MAX_SKY:
                dec_fails.append(f"{tag} sky {pm['sky']:.4f}>{mod.DEC_MAX_SKY}")
            if pm["foliage"] > mod.DEC_MAX_FOLIAGE:
                dec_fails.append(f"{tag} foliage {pm['foliage']:.4f}>{mod.DEC_MAX_FOLIAGE}")
            if pm["black_border_frac"] > mod.DEC_MAX_BLACK_BORDER:
                dec_fails.append(f"{tag} black_border {pm['black_border_frac']:.3f}>{mod.DEC_MAX_BLACK_BORDER}")
            if pm["bottom_vehicle_asphalt_score"] > mod.DEC_MAX_VEHICLE_ASPHALT:
                dec_fails.append(f"{tag} vehicle {pm['bottom_vehicle_asphalt_score']:.3f}>{mod.DEC_MAX_VEHICLE_ASPHALT}")
            if pm.get("defect_detector_flags"):
                dec_fails.append(f"{tag} flags {pm['defect_detector_flags']}")
            if not t["isStreetFront"]:
                if pm["nsharp"] < mod.NS_POST_MIN_N_SHARP - 0.5:
                    dec_fails.append(f"{tag} ns_nsharp {pm['nsharp']:.2f}")
                if pm["sky"] > mod.NS_POST_MAX_SKY + 0.02:
                    dec_fails.append(f"{tag} ns_sky {pm['sky']:.3f}")
                if pm["foliage"] > mod.NS_POST_MAX_FOLIAGE + 0.02:
                    dec_fails.append(f"{tag} ns_foliage {pm['foliage']:.3f}")
                if pm["dark"] > mod.NS_POST_MAX_DARK + 0.02:
                    dec_fails.append(f"{tag} ns_dark {pm['dark']:.3f}")
    else:
        dec_enh_pm = []
        dec_fails = ["skipped (--no-encode)"]

    # ---- Aggregates --------------------------------------------------------
    hi238_max_base = max(r["hi238_base_pct"] for r in per_tile)
    hi238_max_after = max(r["hi238_after_pct"] for r in per_tile)
    clip_max_base = max(r["clip253_base_pct"] for r in per_tile)
    clip_max_after = max(r["clip253_after_pct"] for r in per_tile)

    sign_groups: dict[str, Any] = {}
    for shot, keys in SHOT_TILES.items():
        present = [(f, e) for f, e in keys if (f, e) in tiles_by_key]
        rows = [r for r in per_tile if (r["fid"], r["edgeIndex"]) in set(present)]
        if not rows:
            sign_groups[shot] = {"tiles_present": 0, "tiles_requested": len(keys)}
            continue
        sign_groups[shot] = {
            "tiles_requested": len(keys),
            "tiles_present": len(rows),
            "tiles": [f"{r['fid']}:{r['edgeIndex']}" for r in rows],
            "nsharp_base": _stats([r["nsharp_base"] for r in rows]),
            "nsharp_after": _stats([r["nsharp_after"] for r in rows]),
            "nsharp_ratio_mean": float(np.mean([r["nsharp_ratio"] for r in rows])),
            "nsharp_gain_pct_mean": float((np.mean([r["nsharp_ratio"] for r in rows]) - 1.0) * 100.0),
            "hi238_after_max_pct": max(r["hi238_after_pct"] for r in rows),
            "new_hi238_max_pct": max(r["new_hi238_pct"] for r in rows),
            "clip253_after_max_pct": max(r["clip253_after_pct"] for r in rows),
            "new_clip253_max_pct": max(r["new_clip253_pct"] for r in rows),
            "halo_bright_edge_gt2_max_pct": max(r["halo_bright_edge_gt2_pct"] for r in rows),
            "halo_dark_edge_gt2_max_pct": max(r["halo_dark_edge_gt2_pct"] for r in rows),
            "foliage_v2_delta_max": max(r["foliage_v2_delta"] for r in rows),
        }

    key_rows = [r for r in per_tile if (r["fid"], r["edgeIndex"]) in set(KEY_SIGN_TILES)]
    key_rows.sort(key=lambda r: (KEY_SIGN_TILES.index((r["fid"], r["edgeIndex"]))))

    totals_bytes_base_q92 = int(sum(sizes_base_q92))
    totals_bytes_enh_q92 = int(sum(sizes_enh_q92))
    total_deltas = None
    if decoded_enh:
        dec_ns = [float(pm["nsharp"]) for _, pm in decoded_enh]
        dec_ratio = [
            float(pm["nsharp"]) / max(float(bp["nsharp"]), 1e-9)
            for (_, pm), bp in zip(decoded_enh, base_pm)
        ]
        dec_base_ns_q92 = [m["nsharp"] for m in decoded_base_q92_quick]
        dec_base_ratio_q92 = [
            m["nsharp"] / max(float(bp["nsharp"]), 1e-9)
            for m, bp in zip(decoded_base_q92_quick, base_pm)
        ]
        total_deltas = {
            "decoded_enhanced_nsharp_stats": _stats(dec_ns),
            "decoded_enhanced_vs_current_nsharp_ratio": _stats(dec_ratio),
            "decoded_enhanced_gain_pct_mean": float((np.mean(dec_ratio) - 1.0) * 100.0),
            "decoded_baseline_q92_nsharp_stats": _stats(dec_base_ns_q92),
            "decoded_baseline_q92_vs_current_ratio_mean": float(np.mean(dec_base_ratio_q92)),
            "decoded_enhanced_max_dark": max(float(pm["dark"]) for _, pm in decoded_enh),
            "decoded_enhanced_max_sky": max(float(pm["sky"]) for _, pm in decoded_enh),
            "decoded_enhanced_max_foliage_v2": max(float(pm["foliage"]) for _, pm in decoded_enh),
            "decoded_enhanced_max_black_border": max(float(pm["black_border_frac"]) for _, pm in decoded_enh),
            "decoded_enhanced_max_vehicle": max(float(pm["bottom_vehicle_asphalt_score"]) for _, pm in decoded_enh),
            "decoded_enhanced_foliage_v2_delta_max": max(
                float(pm["foliage"]) - float(bp["foliage"])
                for (_, pm), bp in zip(decoded_enh, base_pm)
            ),
            "decoded_gate_failures": dec_fails[:20],
            "decoded_gates_all_pass": len(dec_fails) == 0,
        }

    report: dict[str, Any] = {
        "benchmark": "wave11_w13_crispness",
        "generated_epoch": time.time(),
        "elapsed_s": None,
        "read_only_guarantees": {
            "repo_files_modified": [],
            "writes": [str(out_dir)],
        },
        "inputs": {
            "manifest_path": str(MANIFEST_PATH.relative_to(REPO_ROOT)),
            "manifest_bytes": manifest_bytes,
            "manifest_sha256_16": manifest_sha,
            "atlas_files": atlas_files,
            "tile_count": len(tiles),
        },
        "function": {
            "name": "enhance_facade_tile_wave11",
            "signature": "enhance_facade_tile_wave11(img: np.ndarray) -> np.ndarray",
            "constants": {
                "ring_range_sigma": W11_RING_RANGE_SIGMA,
                "ring_spatial_sigma": W11_RING_SPATIAL_SIGMA,
                "ring_passes": W11_RING_PASSES,
                "sigma_fine": W11_SIGMA_FINE,
                "sigma_med": W11_SIGMA_MED,
                "amount_fine": W11_AMOUNT_FINE,
                "amount_med": W11_AMOUNT_MED,
                "gate_lo": W11_GATE_LO,
                "gate_hi": W11_GATE_HI,
                "core_fine": W11_CORE_FINE,
                "core_med": W11_CORE_MED,
                "cap_fine": W11_CAP_FINE,
                "cap_med": W11_CAP_MED,
                "veg_suppress": W11_VEG_SUPPRESS,
                "sky_suppress": W11_SKY_SUPPRESS,
                "sky_lo": W11_SKY_LO,
                "sky_hi": W11_SKY_HI,
                "hi_knee": W11_HI_KNEE,
                "hi_guard": W11_HI_GUARD,
                "sky_guard": W11_SKY_GUARD,
                "dark_lo": W11_DARK_LO,
                "dark_hi": W11_DARK_HI,
                "dark_cap_abs": W11_DARK_CAP_ABS,
                "dark_cap_rel": W11_DARK_CAP_REL,
                "dark_floor": W11_DARK_FLOOR,
                "dark_guard_level": W11_DARK_GUARD_LEVEL,
                "halo_clamp_radius": W11_HALO_CLAMP_RADIUS,
            },
            "timing_ms_per_tile": float(enhance_ms_per_tile),
        },
        "nsharp_pre_encode": {
            "base_stats": _stats(ns_b),
            "after_stats": _stats(ns_a),
            "ratio_stats": _stats(ratios),
            "gain_pct_mean": float((np.mean(ratios) - 1.0) * 100.0),
            "gain_pct_median": float((np.median(ratios) - 1.0) * 100.0),
            "gain_pct_min": float((min(ratios) - 1.0) * 100.0),
            "gain_pct_max": float((max(ratios) - 1.0) * 100.0),
        },
        "metrics_pre_encode": {
            "dark_max_base": max(r["dark_base"] for r in per_tile),
            "dark_max_after": max(r["dark_after"] for r in per_tile),
            "sky_max_base": max(r["sky_base"] for r in per_tile),
            "sky_max_after": max(r["sky_after"] for r in per_tile),
            "foliage_v2_max_base": max(r["foliage_v2_base"] for r in per_tile),
            "foliage_v2_max_after": max(r["foliage_v2_after"] for r in per_tile),
            "foliage_v2_delta_stats": _stats([r["foliage_v2_delta"] for r in per_tile]),
            "foliage_v2_delta_abs_max": max(abs(r["foliage_v2_delta"]) for r in per_tile),
            "black_border_max_base": max(r["black_border_base"] for r in per_tile),
            "black_border_max_after": max(r["black_border_after"] for r in per_tile),
            "vehicle_max_base": max(r["vehicle_base"] for r in per_tile),
            "vehicle_max_after": max(r["vehicle_after"] for r in per_tile),
            "flags_after_count": sum(1 for r in per_tile if r["flags_after"]),
        },
        "highlight": {
            "hi238_max_pct_base": hi238_max_base,
            "hi238_max_pct_after": hi238_max_after,
            "hi238_avg_pct_base": float(np.mean([r["hi238_base_pct"] for r in per_tile])),
            "hi238_avg_pct_after": float(np.mean([r["hi238_after_pct"] for r in per_tile])),
            "clip253_max_pct_base": clip_max_base,
            "clip253_max_pct_after": clip_max_after,
            "clip253_avg_pct_base": float(np.mean([r["clip253_base_pct"] for r in per_tile])),
            "clip253_avg_pct_after": float(np.mean([r["clip253_after_pct"] for r in per_tile])),
            "new_hi238_max_pct": max(r["new_hi238_pct"] for r in per_tile),
            "new_clip253_max_pct": max(r["new_clip253_pct"] for r in per_tile),
        },
        "halo": {
            "halo_bright_edge_gt2_avg_pct": float(np.mean([r["halo_bright_edge_gt2_pct"] for r in per_tile])),
            "halo_bright_edge_gt2_max_pct": max(r["halo_bright_edge_gt2_pct"] for r in per_tile),
            "halo_dark_edge_gt2_avg_pct": float(np.mean([r["halo_dark_edge_gt2_pct"] for r in per_tile])),
            "halo_dark_edge_gt2_max_pct": max(r["halo_dark_edge_gt2_pct"] for r in per_tile),
            "halo_bright_edge_gt4_max_pct": max(r["halo_bright_edge_gt4_pct"] for r in per_tile),
            "halo_dark_edge_gt4_max_pct": max(r["halo_dark_edge_gt4_pct"] for r in per_tile),
            "halo_bright_strong_gt2_max_pct": max(r["halo_bright_strong_gt2_pct"] for r in per_tile),
            "halo_dark_strong_gt2_max_pct": max(r["halo_dark_strong_gt2_pct"] for r in per_tile),
            "max_bright_overshoot_levels_max": max(r["max_bright_overshoot_levels"] for r in per_tile),
            "max_dark_overshoot_levels_max": max(r["max_dark_overshoot_levels"] for r in per_tile),
        },
        "byte_budget": {
            "webp_settings": {"quality": WEBP_QUALITY, "method": WEBP_METHOD},
            "current_on_disk_bytes": int(sum(v["bytes"] for v in atlas_files.values())),
            "baseline_q92m6_bytes": totals_bytes_base_q92,
            "baseline_q92m6_sizes": sizes_base_q92,
            "enhanced_q92m6_bytes": totals_bytes_enh_q92,
            "enhanced_q92m6_sizes": sizes_enh_q92,
            "budget_hard_bytes": BUDGET_HARD_BYTES,
            "budget_target_bytes": BUDGET_TARGET_BYTES,
            "enhanced_mib": totals_bytes_enh_q92 / 1048576.0 if sizes_enh_q92 else None,
            "enhanced_within_hard_limit": totals_bytes_enh_q92 <= BUDGET_HARD_BYTES if sizes_enh_q92 else None,
            "enhanced_under_2_50mib_target": totals_bytes_enh_q92 <= BUDGET_TARGET_BYTES if sizes_enh_q92 else None,
            "headroom_vs_hard_limit_bytes": (BUDGET_HARD_BYTES - totals_bytes_enh_q92) if sizes_enh_q92 else None,
            "headroom_vs_2_50mib_bytes": (BUDGET_TARGET_BYTES - totals_bytes_enh_q92) if sizes_enh_q92 else None,
        },
        "q92_decoded_e2e": total_deltas,
        "gates_pre_encode": {
            "baseline_failures": gate_fails_base[:20],
            "baseline_all_pass": len(gate_fails_base) == 0,
            "enhanced_failures": gate_fails_enh[:20],
            "enhanced_all_pass": len(gate_fails_enh) == 0,
        },
        "signboard_groups": sign_groups,
        "key_signboard_tiles": key_rows,
        "per_tile_all56": per_tile,
    }
    # ---- Visual crops ------------------------------------------------------
    saved_crops = _save_visual_crops(tiles_by_key, enhanced_by_key, out_dir)
    report["visual_crops"] = saved_crops
    report["elapsed_s"] = time.time() - t_start
    report_path = out_dir / "wave11_w13_bench_report.json"
    report_path.write_text(json.dumps(_r(report, 6), ensure_ascii=False, indent=1), encoding="utf-8")

    # ---- Console summary ---------------------------------------------------
    def _fmt_stats(s: dict[str, float], nd: int = 2) -> str:
        return (
            f"min {s['min']:.{nd}f} / mean {s['mean']:.{nd}f} / "
            f"median {s['median']:.{nd}f} / max {s['max']:.{nd}f}"
        )

    print("\n================ WAVE 11 W13 CRISP BENCH ================")
    print(f"tiles={len(tiles)}  manifest={manifest_bytes} B sha={manifest_sha}")
    print(f"nsharp BEFORE : {_fmt_stats(report['nsharp_pre_encode']['base_stats'])}")
    print(f"nsharp AFTER  : {_fmt_stats(report['nsharp_pre_encode']['after_stats'])}")
    nsr = report["nsharp_pre_encode"]
    print(f"nsharp gain   : mean +{nsr['gain_pct_mean']:.2f}% / median +{nsr['gain_pct_median']:.2f}% "
          f"/ range {nsr['gain_pct_min']:+.2f}% .. {nsr['gain_pct_max']:+.2f}%")
    mp = report["metrics_pre_encode"]
    print(f"dark  max     : base {mp['dark_max_base']:.4f} -> after {mp['dark_max_after']:.4f}")
    print(f"sky   max     : base {mp['sky_max_base']:.4f} -> after {mp['sky_max_after']:.4f}")
    print(f"foliage_v2    : max {mp['foliage_v2_max_base']:.5f} -> {mp['foliage_v2_max_after']:.5f} "
          f"| delta mean {mp['foliage_v2_delta_stats']['mean']:+.5f} "
          f"max {mp['foliage_v2_delta_stats']['max']:+.5f} | abs max {mp['foliage_v2_delta_abs_max']:.5f}")
    hl = report["highlight"]
    print(f"highlights    : L>238 max {hl['hi238_max_pct_base']:.3f}% -> {hl['hi238_max_pct_after']:.3f}% "
          f"| L>=253 max {hl['clip253_max_pct_base']:.4f}% -> {hl['clip253_max_pct_after']:.4f}% "
          f"| new>238 max {hl['new_hi238_max_pct']:.5f}% | new>=253 max {hl['new_clip253_max_pct']:.5f}%")
    ha = report["halo"]
    print(f"halo (edge)   : bright >2L avg {ha['halo_bright_edge_gt2_avg_pct']:.4f}% max {ha['halo_bright_edge_gt2_max_pct']:.4f}% "
          f"| dark >2L avg {ha['halo_dark_edge_gt2_avg_pct']:.4f}% max {ha['halo_dark_edge_gt2_max_pct']:.4f}%")
    print(f"halo overshoot: max bright +{ha['max_bright_overshoot_levels_max']:.1f} L / max dark -{ha['max_dark_overshoot_levels_max']:.1f} L "
          f"| edge >4L bright max {ha['halo_bright_edge_gt4_max_pct']:.4f}% dark max {ha['halo_dark_edge_gt4_max_pct']:.4f}%")
    bb = report["byte_budget"]
    if bb["enhanced_q92m6_bytes"]:
        print(f"WebP q92/m6   : baseline {bb['baseline_q92m6_bytes']} B ({bb['baseline_q92m6_bytes']/1048576:.3f} MiB) "
              f"-> enhanced {bb['enhanced_q92m6_bytes']} B ({bb['enhanced_mib']:.3f} MiB)")
        print(f"              sizes={bb['enhanced_q92m6_sizes']} | hard<= {bb['budget_hard_bytes']} "
              f"pass={bb['enhanced_within_hard_limit']} | target<= {bb['budget_target_bytes']} "
              f"pass={bb['enhanced_under_2_50mib_target']} | headroom={bb['headroom_vs_hard_limit_bytes']} B")
    if report["q92_decoded_e2e"]:
        e2e = report["q92_decoded_e2e"]
        print(f"q92 decoded   : nsharp ratio mean {e2e['decoded_enhanced_vs_current_nsharp_ratio']['mean']:.4f} "
              f"min {e2e['decoded_enhanced_vs_current_nsharp_ratio']['min']:.4f} "
              f"max {e2e['decoded_enhanced_vs_current_nsharp_ratio']['max']:.4f} "
              f"(+{e2e['decoded_enhanced_gain_pct_mean']:.2f}%) | gates_pass={e2e['decoded_gates_all_pass']}")
        print(f"              dark max {e2e['decoded_enhanced_max_dark']:.4f} | "
              f"sky max {e2e['decoded_enhanced_max_sky']:.4f} | "
              f"foliage max {e2e['decoded_enhanced_max_foliage_v2']:.5f} "
              f"| dfol max {e2e['decoded_enhanced_foliage_v2_delta_max']:+.5f}")
    gp = report["gates_pre_encode"]
    print(f"pre-encode gates: baseline pass={gp['baseline_all_pass']} enhanced pass={gp['enhanced_all_pass']} "
          f"(base fails={len(gp['baseline_failures'])}, enh fails={len(gp['enhanced_failures'])})")
    print("\n-- signboard shot groups (nsharp ratio / highlight / halo / dfol) --")
    for shot, g in sign_groups.items():
        if g.get("tiles_present", 0) == 0:
            print(f"  Shot {shot}: 0 manifest tiles present (of {g['tiles_requested']} referenced)")
            continue
        print(
            f"  Shot {shot}: {g['tiles_present']}/{g['tiles_requested']} tiles | "
            f"nsharp {g['nsharp_base']['mean']:.2f}->{g['nsharp_after']['mean']:.2f} "
            f"(+{g['nsharp_gain_pct_mean']:.2f}%) | hi238 max {g['hi238_after_max_pct']:.3f}% "
            f"new {g['new_hi238_max_pct']:.4f}% | clip max {g['clip253_after_max_pct']:.4f}% "
            f"new {g['new_clip253_max_pct']:.5f}% | halo_b>2L max {g['halo_bright_edge_gt2_max_pct']:.4f}% "
            f"halo_d>2L max {g['halo_dark_edge_gt2_max_pct']:.4f}% | dfol max {g['foliage_v2_delta_max']:+.5f}"
        )
    print("\n-- key signboard tiles (nsharp ratio, highlights, halo, foliage delta) --")
    for r in key_rows:
        print(
            f"  {r['fid']}:{r['edgeIndex']:<2d} nsharp {r['nsharp_base']:.2f}->{r['nsharp_after']:.2f} "
            f"(x{r['nsharp_ratio']:.3f}) | hi>238 {r['hi238_base_pct']:.2f}%->{r['hi238_after_pct']:.2f}% "
            f"(new {r['new_hi238_pct']:.4f}%) | clip>=253 {r['clip253_after_pct']:.4f}% "
            f"(new {r['new_clip253_pct']:.5f}%) | halo b/d>2L {r['halo_bright_edge_gt2_pct']:.3f}/{r['halo_dark_edge_gt2_pct']:.3f}% "
            f"| fv2 {r['foliage_v2_base']:.4f}->{r['foliage_v2_after']:.4f} ({r['foliage_v2_delta']:+.4f})"
        )
    print(f"\nreport: {report_path}")
    print(f"crops : {len(saved_crops)} files in {out_dir / 'crops'}")
    print(f"elapsed: {report['elapsed_s']:.1f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
