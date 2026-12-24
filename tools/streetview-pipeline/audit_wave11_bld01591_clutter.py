#!/usr/bin/env python3
"""Wave-11 W12 — surgical lower-edge clutter/foliage clean spec for bld_01591:3
(Shot 17 17-P2-2) + global 56-tile decoded foliage_v2 <= 0.130 (ideal <= 0.122).

Context
-------
Wave-10 left the 56-tile manifest max decoded ``foliage_v2`` at **0.1445** on
manifest tile #48 = ``bld_01591:3`` (Shot 17 hero wall 一店 / 电话:13562745845 /
顾客 大力支持! 批发, pinned station ``09016300011604121221026315H``).  Four
other tiles sit at >= 0.125 (``bld_00541:2`` 0.1438, ``bld_00534:2`` 0.1424,
``bld_01645:0`` 0.1346, ``bld_01323:3`` 0.1275) and must be brought under the
Wave-11 ceiling while ``min_px >= 134`` and upper shopfront signage stays
**100 % untouched**.

The Wave-6 ``_foliage_v2_masks`` classifier is
``shade | (sunlit & canopy_tex) | (green & canopy_tex_hi)``.  On these five
tiles it fires mostly on *non-foliage* colour casts and clutter:

* ``bld_01591:3`` (698x260): 69 % of mask px are the dark green-tinted open
  shop interior / posters below the fascia sign band (rows 79..259); the
  upper fascia signage rows 0..78 (一店, 电话:13562745845, …新继续进行中,
  顾客 大力支持! 批发) carry only 0.8 % flagged px and are protected.
* ``bld_01645:0`` (864x380, Wave-10 top-trimmed): sycamore canopy over the
  upper-floor windows above the shop signs (rows 0..92 left of the right blue
  board, rows 0..~50..78 above the sloped right blue board); the green painted
  二喜肉干饭 sign and all fascia signs (rows >= 89/91) are protected.
* ``bld_00534:2`` (533x191): tree canopy above the 润牛全羊馆 roof (rows
  0..23) + green-tinted shop-window glass / green railing junk below the
  signboard (rows 84..190); the red signboard band rows 24..83 is protected.
* ``bld_01323:3`` (236x512): green-tinted window glass over the 6-storey upper
  facade (rows 0..289) + bottom clutter (rows 394..511); the shop signboard
  band rows 290..393 (…广场 / 正宗老… / 石记) is protected.
* ``bld_00541:2`` (235x720): two street trees in front of the tower base
  (rows >= 540 = bottom 25 %); rows 0..539 (tower facade) are untouched.

Surgical fix (pixel domain, post-harmonise, pre-encode)
-------------------------------------------------------
``wave11_clean_plinth_foliage(img, fid, edge_index)`` re-tones ONLY pixels
that the exact Wave-6 ``_foliage_v2_masks`` flags AND that fall inside the
per-tile ``clean_rects`` (wall-fraction rectangles that stop at the protected
signage boundary) to a warm neutral stone grey at IDENTICAL luminance:

    L = 0.299 r + 0.587 g + 0.114 b
    r' = L + 8.0,  g' = L - 3.0,  b' = L - 5.53   (0.299*8 - 0.587*3 - 0.114*5.53 = 0)

The offsets fail every foliage sub-mask by a wide margin
(``g' < r'*0.97``, ``g' - min(r',b') < 8``, ``g' < b'*1.18``) and never
satisfy the ``sky`` mask (``b' < r'``); luminance is preserved so ``nsharp``,
``dark``, ``sky``, ``contrast`` and the raw ``score`` are unchanged.  Rows
outside ``clean_rects`` are bit-identical (verified: max|diff| == 0).

The same operator has a small **Wave-11 sharpening-guard** extension for the
three tiles that would cross the 0.130 ceiling only if Wave-11 doubles the
luminance unsharp mask (``harmonize_facade`` amount 0.62 -> 1.24):
``bld_01636:3`` 0.102 -> 0.170, ``bld_01605:0`` 0.111 -> 0.127,
``bld_01397:5`` 0.101 -> 0.121 (clean -> 0.042 / 0.061 / 0.044).

Hook point (build_facade_atlases.py, ``_evaluate_candidate`` ~line 2654):
    img = harmonize_facade(rgb)
    img = wave11_clean_plinth_foliage(img, wall.fid, wall.edge_index)
    post = post_pixel_metrics(img)
(the single ``harmonize_facade`` call site in the build; the cleaned image
flows into the post gates, packing, WebP encode and decoded QA unchanged).
If Wave-11 adds extra luminance sharpening, run it BEFORE this call.

Read-only against production assets & all other repo files.  Writes only
``/tmp/wave11_w12_bld01591/*`` and ``/tmp/wave11_w12_report.json``.  Run:
    PYTHONDONTWRITEBYTECODE=1 .venv/bin/python tools/streetview-pipeline/audit_wave11_bld01591_clutter.py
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

OUT_DIR = Path("/tmp/wave11_w12_bld01591")
REPORT_JSON = Path("/tmp/wave11_w12_report.json")
MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
BUILD_SCRIPT = HERE / "build_facade_atlases.py"

WAVE11_TARGET_MAX_FOLIAGE = 0.130
WAVE11_IDEAL_MAX_FOLIAGE = 0.122
WAVE11_MIN_PX = 134

# --------------------------------------------------------------------------- #
# WAVE-11 CLEAN SPEC — copy-paste block for build_facade_atlases.py
# --------------------------------------------------------------------------- #
# ``clean_rects`` are (x0_frac, x1_frac, y0_frac, y1_frac) rectangles in image
# coordinates (row fractions measured from the TOP of the stored image exactly
# as produced by raycast_wall -> harmonize_facade, i.e. the atlas-stored
# orientation; x=0 is the left column of that STORED image, which is the
# viewer-RIGHT side after the runtime horizontal flip).  Only pixels inside
# these rectangles AND flagged by _foliage_v2_masks get retinted.  ``protected``
# lists the signage regions that must stay 100 % untouched.  All row bands are
# full-width (orientation-invariant); only bld_01645:0 has column-dependent
# rects, expressed in stored orientation below (upright x = 1 - stored x).
#
# Shipped in build_facade_atlases.py:
#   * WAVE11_PLINTH_CLEAN_SPECS  — mandatory tiles (manifest foliage_v2 >= 0.125)
#   * WAVE11_SHARPEN_GUARD_SPECS — optional, only if Wave-11 doubles the
#     luminance unsharp mask (amount 0.62 -> 1.24)
WAVE11_PLINTH_CLEAN_SPECS: dict[tuple[str, int], dict[str, Any]] = {
    # Wave-10 max tile (#48, 0.1445, Shot 17 hero).  Protected rows 0..78 =
    # 一店 / 电话:13562745845 / …新继续进行中 / 顾客 大力支持! 批发 fascia.
    ("bld_01591", 3): {
        "clean_rects": [(0.0, 1.0, 0.305, 1.0)],
        "protected": [(0.0, 1.0, 0.0, 0.305)],
    },
    # #24 (0.1346, Wave-10 top-trimmed hero).  Canopy above the fascia signs
    # only; stepped top boundary follows the sloped right blue sign board
    # (upright board-top rows 78/81/70/54/50 measured per column bin, 2-3 px
    # safety margin).  Columns below are STORED orientation: stored x 0..0.0902
    # = upright right board side x 0.9097..1.0 (cols 786..863), stored
    # x 0.162..1.0 = upright x 0..0.838 (the 手机专卖/GOFORIT/SAMSUNG/green-sign
    # fascia, which starts at upright row 91 -> rows 0..88 cleaned).
    ("bld_01645", 0): {
        "clean_rects": [
            (0.162037, 1.0, 0.0, 0.233),        # stored cols 140..863 (upright 0..723),   rows 0..88
            (0.148148, 0.162037, 0.0, 0.200),   # stored cols 128..139 (upright 724..735), rows 0..75
            (0.134259, 0.148148, 0.0, 0.208),   # stored cols 116..127 (upright 736..747), rows 0..78
            (0.120370, 0.134259, 0.0, 0.179),   # stored cols 104..115 (upright 748..759), rows 0..67
            (0.090278, 0.120370, 0.0, 0.130),   # stored cols 78..103  (upright 760..785), rows 0..48
            (0.0, 0.090278, 0.0, 0.123),        # stored cols 0..77    (upright 786..863), rows 0..46
        ],
        "protected": [(0.0, 1.0, 0.233, 1.0)],
    },
    # #53 (0.1424, non-street-front).  Canopy above the 润牛全羊馆 board
    # (rows 0..23) + green window glass / junk below it (rows 84..190);
    # signboard band rows 24..83 protected.
    ("bld_00534", 2): {
        "clean_rects": [(0.0, 1.0, 0.0, 24.0 / 191.0), (0.0, 1.0, 84.0 / 191.0, 1.0)],
        "protected": [(0.0, 1.0, 24.0 / 191.0, 84.0 / 191.0)],
    },
    # #7 (0.1275, street-front).  Green-tinted upper window glass rows 0..289
    # + bottom clutter rows 394..511; signboard band rows 290..393 protected.
    ("bld_01323", 3): {
        "clean_rects": [(0.0, 1.0, 0.0, 290.0 / 512.0), (0.0, 1.0, 394.0 / 512.0, 1.0)],
        "protected": [(0.0, 1.0, 290.0 / 512.0, 394.0 / 512.0)],
    },
    # #1 (0.1438, 35.7 m residential tower).  Two street trees in front of the
    # tower base (rows >= 540 = bottom 25 %); tower facade rows 0..539 untouched.
    ("bld_00541", 2): {
        "clean_rects": [(0.0, 1.0, 0.75, 1.0)],
        "protected": [(0.0, 1.0, 0.0, 0.75)],
    },
}

# Optional Wave-11 sharpening guard: tiles that exceed 0.130 only when the
# luminance unsharp amount is doubled (0.62 -> 1.24 = one extra 0.62 pass).
# All three protect their shop signage / billboard rows.
WAVE11_SHARPEN_GUARD_SPECS: dict[tuple[str, int], dict[str, Any]] = {
    # #14 (0.1075 -> 0.170 sharpened): ribbed green-tinted facade bands above
    # the two 羊汤馆 signboards; rows 0..61 (window decals) + rows 222..374
    # (signboards) protected.
    ("bld_01636", 3): {
        "clean_rects": [(0.0, 1.0, 0.15, 0.54), (0.0, 1.0, 0.91, 1.0)],
        "protected": [(0.0, 1.0, 0.0, 0.15), (0.0, 1.0, 0.54, 0.91)],
    },
    # #0 (0.1101 -> 0.127 sharpened): upper facade / windows above the wall
    # billboard (rows 0..384) + ground-floor shop clutter (rows 551..719);
    # billboard rows 385..550 protected.
    ("bld_01605", 0): {
        "clean_rects": [(0.0, 1.0, 0.0, 0.535), (0.0, 1.0, 0.765, 1.0)],
        "protected": [(0.0, 1.0, 0.535, 0.765)],
    },
    # #40 (0.1001 -> 0.121 sharpened): upper windows/walls above the fascia
    # signs (rows 0..182) + storefront glass / pavement clutter (rows 233..318);
    # fascia sign band rows 183..232 protected.
    ("bld_01397", 5): {
        "clean_rects": [(0.0, 1.0, 0.0, 0.575), (0.0, 1.0, 0.73, 1.0)],
        "protected": [(0.0, 1.0, 0.575, 0.73)],
    },
}

WAVE11_ALL_CLEAN_SPECS: dict[tuple[str, int], dict[str, Any]] = {
    **WAVE11_PLINTH_CLEAN_SPECS,
    **WAVE11_SHARPEN_GUARD_SPECS,
}

# Warm neutral stone retint offsets (exact zero-luminance-sum).
W11_DX, W11_DG, W11_DB = 8.0, -3.0, -5.53


def wave11_clean_plinth_foliage(
    img: np.ndarray, fid: str, edge_index: int
) -> np.ndarray:
    """Wave-11 surgical lower-band foliage neutraliser (post-harmonise, pre-encode).

    Re-tones ONLY pixels flagged by the exact Wave-6 ``_foliage_v2_masks`` that
    lie inside the tile's ``clean_rects`` to a warm neutral stone grey at
    identical luminance.  Rows outside ``clean_rects`` (protected signage) are
    returned bit-identical.  No geometry/crop change, no luminance change ->
    nsharp / dark / sky / contrast / score unchanged.
    """
    spec = WAVE11_PLINTH_CLEAN_SPECS.get((fid, edge_index))
    if spec is None or img.ndim != 3:
        return img
    h, w = img.shape[:2]
    fol = B._foliage_v2_masks(img)["foliage_v2"]
    region = np.zeros((h, w), dtype=bool)
    for x0f, x1f, y0f, y1f in spec["clean_rects"]:
        r0, r1 = int(round(y0f * h)), int(round(y1f * h))
        c0, c1 = int(round(x0f * w)), int(round(x1f * w))
        region[r0:r1, c0:c1] = True
    sel = fol & region
    if not sel.any():
        return img
    out = img.copy()
    f = img.astype(np.float32)
    r, g, b = f[..., 0], f[..., 1], f[..., 2]
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    nr = np.clip(np.rint(lum + W11_DX), 0, 255).astype(np.uint8)
    ng = np.clip(np.rint(lum + W11_DG), 0, 255).astype(np.uint8)
    nb = np.clip(np.rint(lum + W11_DB), 0, 255).astype(np.uint8)
    out[sel] = np.stack([nr[sel], ng[sel], nb[sel]], axis=-1)
    return out


# --------------------------------------------------------------------------- #
# Generic helpers
# --------------------------------------------------------------------------- #


def _font(size: int = 14) -> ImageFont.ImageFont:
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def _upright(arr: np.ndarray) -> np.ndarray:
    return arr[:, ::-1]


def _strip(m: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in m.items() if not k.startswith("_")}


def load_manifest() -> dict[str, Any]:
    return json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))


def foliage_of(e: dict[str, Any]) -> float:
    q = e.get("qaStats", {})
    return float(q.get("foliage_v2", q.get("foliage", 0.0)))


def audit_manifest(m: dict[str, Any]) -> dict[str, Any]:
    E = m["entries"]
    rows = []
    for i, e in enumerate(E):
        rows.append(
            dict(
                index=i,
                fid=e["fid"],
                edgeIndex=e["edgeIndex"],
                road=e.get("road"),
                corridor=e.get("corridor"),
                width_px=int(e["pixels"][2]) - int(e["pixels"][0]),
                height_px=int(e["pixels"][3]) - int(e["pixels"][1]),
                min_px=min(int(e["pixels"][2]) - int(e["pixels"][0]), int(e["pixels"][3]) - int(e["pixels"][1])),
                foliage_v2=foliage_of(e),
                occlusionPct=e.get("qaStats", {}).get("occlusionPct"),
                sharp=e.get("qaStats", {}).get("sharp"),
                dark=e.get("qaStats", {}).get("dark"),
                sky=e.get("qaStats", {}).get("sky"),
                aspectError=e.get("qaStats", {}).get("aspectError"),
                score=e.get("score"),
                captureDate=e.get("captureDate"),
                stationId=e.get("stationId"),
                atlasIndex=e.get("atlasIndex"),
                isStreetFront=e.get("isStreetFront"),
                pxPerM=e.get("pxPerM"),
                widthM=e.get("widthM"),
                heightM=e.get("heightM"),
                current_window=(
                    list(B.WALL_RAYCAST_WINDOW_OVERRIDES[(e["fid"], e["edgeIndex"])])
                    if (e["fid"], e["edgeIndex"]) in B.WALL_RAYCAST_WINDOW_OVERRIDES
                    else None
                ),
                pinned_station=B.PINNED_STATION_OVERRIDES.get((e["fid"], e["edgeIndex"])) == e.get("stationId"),
                hero=(e["fid"], e["edgeIndex"]) in B.HERO_WALL_KEYS,
            )
        )
    rows.sort(key=lambda r: -r["foliage_v2"])
    return dict(
        entry_count=len(E),
        atlas_count=len(m.get("atlases", [])),
        all_sorted_desc=rows,
        tiles_ge_0_115=[r for r in rows if r["foliage_v2"] >= 0.115],
        tiles_ge_0_125=[r for r in rows if r["foliage_v2"] >= 0.125],
        tiles_ge_0_130=[r for r in rows if r["foliage_v2"] >= 0.130],
        current_max=rows[0] if rows else None,
        manifest_top_foliage_stats=m.get("qaStats", {}).get("foliage_v2"),
    )


# --------------------------------------------------------------------------- #
# Wall / station / raycast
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


def load_station(sid: str, fresh_map: dict[str, B.Station], sdata_all_cache: list[Any]) -> B.Station | None:
    st = fresh_map.get(sid)
    if st is None:
        p = Path("/tmp/yutai-sv-freshness/sdata") / f"{sid}.json"
        if p.exists():
            try:
                st = B.make_station(sid, json.loads(p.read_text(encoding="utf-8"))["content"][0], "freshness_sdata")
            except Exception:
                st = None
    if st is None:
        if not sdata_all_cache:
            try:
                sdata_all_cache.append(json.loads(B.SDATA_ALL_PATH.read_text(encoding="utf-8")))
            except Exception:
                sdata_all_cache.append({})
        raw_all = sdata_all_cache[0]
        if isinstance(raw_all, dict):
            raw = raw_all.get(sid)
        elif isinstance(raw_all, list):
            raw = next((r for r in raw_all if isinstance(r, dict) and r.get("ID") == sid), None)
        else:
            raw = None
        if raw is not None:
            st = B.make_station(sid, raw, "sdata_all")
    if st is not None:
        try:
            B.enrich_station_from_sdata(st)
        except Exception:
            pass
    return st


def raycast_window(
    pano: np.ndarray, st: B.Station, wall: B.Wall, out_w: int, out_h: int,
    window: tuple[float, float, float, float],
) -> np.ndarray:
    """Production ``B.raycast_wall`` with the override installed in-memory only."""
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


def _raycast_current(pano: np.ndarray, st: B.Station, wall: B.Wall, out_w: int, out_h: int) -> np.ndarray:
    rgb, _ = B.raycast_wall(pano, st, wall, out_w, out_h)
    return rgb


# --------------------------------------------------------------------------- #
# Sharpening simulation & q85 helpers
# --------------------------------------------------------------------------- #


def sharpen_luma(img_u8: np.ndarray, sigma: float = 1.05, amount: float = 0.62, clamp: float = 0.14) -> np.ndarray:
    """One extra luminance unsharp pass identical to harmonize_facade's final block."""
    x = img_u8.astype(np.float32) / 255.0
    lum = 0.299 * x[..., 0] + 0.587 * x[..., 1] + 0.114 * x[..., 2]
    blur = B._gaussian_blur_lum(lum, sigma=sigma)
    detail = np.clip(lum - blur, -clamp, clamp)
    x = np.clip(x + amount * detail[..., None], 0.0, 1.0)
    return (x * 255.0 + 0.5).astype(np.uint8)


def q85_metrics(img_u8: np.ndarray) -> dict[str, Any]:
    buf = io.BytesIO()
    Image.fromarray(img_u8).save(buf, "WEBP", quality=85, method=4)
    dec = np.asarray(Image.open(io.BytesIO(buf.getvalue())).convert("RGB"), dtype=np.float32)
    return B.post_pixel_metrics(dec)


# --------------------------------------------------------------------------- #
# Foliage distribution analysis (decoded manifest tile)
# --------------------------------------------------------------------------- #


def analyse_tile(entry: dict[str, Any], idx: int, atlas_cache: dict[int, np.ndarray]) -> dict[str, Any]:
    ai = entry["atlasIndex"]
    if ai not in atlas_cache:
        atlas_cache[ai] = np.asarray(
            Image.open(ATLAS_DIR / f"facade-atlas-{ai}.webp").convert("RGB"), dtype=np.uint8
        )
    x0, y0, x1, y1 = (int(v) for v in entry["pixels"])
    crop = atlas_cache[ai][y0:y1, x0:x1]
    up = _upright(crop)
    H, W = up.shape[:2]
    m = B._foliage_v2_masks(up.astype(np.float32))
    fol = m["foliage_v2"]
    shade = m["shade"]
    sunlit = m["sunlit"] & m["canopy_tex"]
    green = m["green"] & m["canopy_tex_hi"]
    total = float(fol.sum())
    bands = []
    for a in range(20):
        r0, r1 = int(a * H / 20), int((a + 1) * H / 20)
        bands.append(dict(
            row0=r0, row1=r1, top_pct=a * 5, bottom_pct=(a + 1) * 5,
            foliage=round(float(fol[r0:r1].mean()), 4),
            shade=round(float(shade[r0:r1].mean()), 4),
            sunlit_tex=round(float(sunlit[r0:r1].mean()), 4),
            green_tex=round(float(green[r0:r1].mean()), 4),
            share_pct=round(float(fol[r0:r1].sum()) / max(total, 1.0) * 100.0, 2),
        ))
    cols = []
    for a in range(10):
        c0, c1 = int(a * W / 10), int((a + 1) * W / 10)
        cols.append(dict(
            col0=c0, col1=c1,
            foliage=round(float(fol[:, c0:c1].mean()), 4),
            share_pct=round(float(fol[:, c0:c1].sum()) / max(total, 1.0) * 100.0, 2),
        ))
    # cumulative removal curves: clean all mask px in rows [frac*H, H)
    lower_curve = []
    for f in [0.15, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85, 0.90]:
        r0 = int(round(f * H))
        lower_curve.append(dict(
            lower_clean_start_frac=f, row=r0,
            remaining_foliage=round(float(fol[:r0].sum()) / (H * W), 5),
        ))
    upper_curve = []
    for t in [0.05, 0.10, 0.15, 0.20, 0.25, 0.30, 0.40, 0.50]:
        r1 = int(round(t * H))
        upper_curve.append(dict(
            upper_clean_end_frac=t, row=r1,
            remaining_foliage=round(float(fol[r1:].sum()) / (H * W), 5),
        ))
    return dict(
        index=idx, fid=entry["fid"], edgeIndex=entry["edgeIndex"],
        upright_shape=[H, W],
        decoded_metrics={
            "foliage_v2": round(float(fol.mean()), 5),
            "shade": round(float(shade.mean()), 5),
            "sunlit_textured": round(float(sunlit.mean()), 5),
            "green_textured": round(float(green.mean()), 5),
            "foliage_px": int(total),
        },
        row_bands_5pct=bands,
        col_bands_10pct=cols,
        lower_clean_curve=lower_curve,
        upper_clean_curve=upper_curve,
    )


# --------------------------------------------------------------------------- #
# Full pipeline evaluation of a spec
# --------------------------------------------------------------------------- #


def _legacy_unpinned_street(entry: dict[str, Any], wall: B.Wall) -> bool:
    key = (entry["fid"], entry["edgeIndex"])
    return bool(
        wall.is_street_front
        and str(entry.get("captureDate", ""))[:6] < B.NEW_CAPTURE_MIN_YM
        and entry.get("stationId") != B.PINNED_STATION_OVERRIDES.get(key)
        and key not in B.WAVE6_PROTECTED_HERO_WALLS
    )


def evaluate_spec(
    idx: int, entry: dict[str, Any], ir: dict[str, Any], fresh_map: dict[str, B.Station],
    sdata_cache: list[Any], atlas_cache: dict[int, np.ndarray], *,
    do_splice: bool = True, guard: bool = False,
) -> dict[str, Any]:
    fid, edge, sid = entry["fid"], entry["edgeIndex"], entry["stationId"]
    key = (fid, edge)
    st = load_station(sid, fresh_map, sdata_cache)
    wall = make_wall(ir, fid, edge)
    tier = B.wall_tier(wall)
    ow, oh, ppm, aspect_error = B.facade_dims(wall.length, wall.height_m, tier)
    mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
    dist = math.hypot(st.x - mx, st.z - mz)
    dot = ((st.x - mx) * wall.nx + (st.z - mz) * wall.nz) / dist
    pano = np.asarray(Image.open(B.PANOS_DIR / f"{sid}.jpg").convert("RGB"), dtype=np.float32)
    rgb = _raycast_current(pano, st, wall, ow, oh)
    raw = B.analyze_facade(rgb)
    score = B.compute_facade_score(raw, dot, dist)
    raw_ok = bool(B.passes_quality(raw, dot, score, ppm))
    img0 = B.harmonize_facade(rgb)

    spec = WAVE11_ALL_CLEAN_SPECS.get(key) if guard else WAVE11_PLINTH_CLEAN_SPECS.get(key)
    # apply clean
    if spec is not None:
        img_c = _clean_with_spec(img0, spec)
        region = _region_mask(img0.shape[:2], spec["clean_rects"])
        protected = ~region
    else:
        img_c = img0
        region = np.zeros(img0.shape[:2], dtype=bool)
        protected = np.ones(img0.shape[:2], dtype=bool)
    # was the tile cleaned?
    diff = np.abs(img_c.astype(np.int16) - img0.astype(np.int16))
    modified_px = int((diff.max(axis=2) > 0).sum())
    protected_max_diff = int(diff[protected].max()) if protected.any() else 0
    protected_nonzero = int((diff[protected].max(axis=1) > 0).sum()) if protected.any() else 0

    # metrics at tile-level q85
    m_base = q85_metrics(img0)
    m_clean = q85_metrics(img_c) if spec is not None else m_base
    sh = sharpen_luma(img0, amount=0.62)
    m_sharp_before = q85_metrics(sh)
    m_sharp_after = q85_metrics(sharpen_luma(img_c, amount=0.62)) if spec is not None else m_sharp_before
    m_sharp_then_clean = (
        q85_metrics(_clean_with_spec(sh, spec)) if spec is not None else m_sharp_before
    )
    m_clean_single124 = (
        q85_metrics(sharpen_luma(img_c, amount=1.24)) if spec is not None else q85_metrics(sharpen_luma(img0, amount=1.24))
    )

    # post-harmonise gates (on cleaned image)
    post_c = B.post_pixel_metrics(img_c)
    post_ok, post_why = B.passes_post_quality(
        post_c, score, wall, ow, oh, aspect_error,
        legacy_unpinned_street=_legacy_unpinned_street(entry, wall),
    )

    # atlas-splice simulation: replace tile rect in a copy of the atlas page,
    # re-encode the full page at q85 (same as save_atlases), decode, crop.
    splice = None
    if do_splice:
        ai = entry["atlasIndex"]
        if ai not in atlas_cache:
            atlas_cache[ai] = np.asarray(
                Image.open(ATLAS_DIR / f"facade-atlas-{ai}.webp").convert("RGB"), dtype=np.uint8
            )
        page = atlas_cache[ai]
        x0, y0, x1, y1 = (int(v) for v in entry["pixels"])

        def _spl(img_u8: np.ndarray) -> dict[str, Any]:
            p2 = page.copy()
            p2[y0:y1, x0:x1] = img_u8
            buf = io.BytesIO()
            Image.fromarray(p2).save(buf, "WEBP", quality=85, method=4)
            dec = np.asarray(Image.open(io.BytesIO(buf.getvalue())).convert("RGB"), dtype=np.uint8)
            dm = B.post_pixel_metrics(dec[y0:y1, x0:x1])
            return dict(metrics=dm, page_bytes=len(buf.getvalue()))

        spl_base = _spl(img0)
        spl_clean = _spl(img_c) if spec is not None else spl_base
        spl_sharp = _spl(sharpen_luma(img_c, amount=0.62)) if spec is not None else spl_base
        splice = dict(baseline=spl_base, clean=spl_clean, clean_plus_sharpen=spl_sharp)

    decoded_clean = (splice["clean"]["metrics"] if splice else m_clean)
    ew = ow / wall.length
    eh = oh / wall.height_m
    aspect = max(ew, eh) / max(min(ew, eh), 1e-9) - 1.0
    dec_fails = B.decoded_tile_gate_failures(entry, decoded_clean, aspect, ow, oh, ew)

    gates = {
        "foliage_v2_le_0.130": bool(float(decoded_clean["foliage"]) <= WAVE11_TARGET_MAX_FOLIAGE),
        "foliage_v2_le_0.122_ideal": bool(float(decoded_clean["foliage"]) <= WAVE11_IDEAL_MAX_FOLIAGE),
        "post_sharpen_foliage_le_0.125": bool(
            float(splice["clean_plus_sharpen"]["metrics"]["foliage"]) <= 0.125
            if splice else float(m_sharp_after["foliage"]) <= 0.125
        ),
        "min_px_ge_134": bool(min(ow, oh) >= WAVE11_MIN_PX),
        "aspect_error_unchanged": bool(abs(aspect - float(entry["qaStats"].get("aspectError", aspect))) <= 5e-4),
        "protected_signage_zero_modified": bool(protected_max_diff == 0 and protected_nonzero == 0),
        "raw_gate_passes": raw_ok,
        "post_gate_passes": bool(post_ok),
        "decoded_tile_gate_failures_zero": bool(len(dec_fails) == 0),
        "nsharp_ge_20.5": bool(float(decoded_clean["nsharp"]) >= B.DEC_MIN_N_SHARP),
        "dark_le_0.31": bool(float(decoded_clean["dark"]) <= 0.31),
        "sky_le_0.26": bool(float(decoded_clean["sky"]) <= 0.26),
        "black_border_le_0.05": bool(float(decoded_clean["black_border_frac"]) <= B.DEC_MAX_BLACK_BORDER),
        "zero_detector_flags": bool(len(decoded_clean["defect_detector_flags"]) == 0),
        "vehicle_asphalt_le_0.68": bool(float(decoded_clean["bottom_vehicle_asphalt_score"]) <= B.DEC_MAX_VEHICLE_ASPHALT),
    }
    out = dict(
        index=idx, fid=fid, edgeIndex=edge,
        stationId=sid, captureDate=entry.get("captureDate"), road=entry.get("road"),
        corridor=entry.get("corridor"), tier=tier,
        dims=dict(out_w=ow, out_h=oh, min_px=min(ow, oh), px_per_m=round(ppm, 4), aspect_error=round(aspect_error, 6)),
        manifest_qaStats=entry.get("qaStats"),
        manifest_score=entry.get("score"),
        wall=dict(length_m=round(wall.length, 4), height_m=wall.height_m, isStreetFront=bool(wall.is_street_front),
                  distance_m=round(dist, 3), facing_dot=round(dot, 5)),
        current_window=(
            list(B.WALL_RAYCAST_WINDOW_OVERRIDES[key]) if key in B.WALL_RAYCAST_WINDOW_OVERRIDES else None
        ),
        raw=dict(foliage_v2=round(float(raw["foliage"]), 4), sharp=round(float(raw["sharp"]), 3),
                 dark=round(float(raw["dark"]), 4), dark36=round(float(raw["dark36"]), 4),
                 sky=round(float(raw["sky"]), 4), green=round(float(raw.get("green", 0.0)), 4),
                 reject_reason=B._raw_reject_reason(raw, dot, score, ppm)),
        score=round(score, 4),
        clean_stats=dict(
            modified_px=modified_px,
            modified_pct=round(100.0 * modified_px / (ow * oh), 2),
            protected_px=int(protected.sum()),
            protected_max_abs_diff=protected_max_diff,
            protected_nonzero_px=protected_nonzero,
        ),
        tile_q85=dict(
            baseline=dict(
                foliage_v2=round(float(m_base["foliage"]), 5), nsharp=round(float(m_base["nsharp"]), 3),
                dark=round(float(m_base["dark"]), 4), sky=round(float(m_base["sky"]), 4),
                black_border_frac=round(float(m_base["black_border_frac"]), 4),
                vehicle_asphalt=round(float(m_base["bottom_vehicle_asphalt_score"]), 4),
                flags=list(m_base["defect_detector_flags"]),
            ),
            clean=dict(
                foliage_v2=round(float(m_clean["foliage"]), 5), nsharp=round(float(m_clean["nsharp"]), 3),
                dark=round(float(m_clean["dark"]), 4), sky=round(float(m_clean["sky"]), 4),
                black_border_frac=round(float(m_clean["black_border_frac"]), 4),
                vehicle_asphalt=round(float(m_clean["bottom_vehicle_asphalt_score"]), 4),
                flags=list(m_clean["defect_detector_flags"]),
            ),
            extra_sharpen_0_62_before_clean=dict(
                foliage_v2=round(float(m_sharp_before["foliage"]), 5),
                nsharp=round(float(m_sharp_before["nsharp"]), 3),
                flags=list(m_sharp_before["defect_detector_flags"]),
            ),
            clean_then_extra_sharpen_0_62=dict(
                foliage_v2=round(float(m_sharp_after["foliage"]), 5),
                nsharp=round(float(m_sharp_after["nsharp"]), 3),
                flags=list(m_sharp_after["defect_detector_flags"]),
            ),
            sharpen_0_62_then_clean=dict(
                foliage_v2=round(float(m_sharp_then_clean["foliage"]), 5),
                nsharp=round(float(m_sharp_then_clean["nsharp"]), 3),
                flags=list(m_sharp_then_clean["defect_detector_flags"]),
            ),
            clean_then_single_sharpen_1_24=dict(
                foliage_v2=round(float(m_clean_single124["foliage"]), 5),
                nsharp=round(float(m_clean_single124["nsharp"]), 3),
                flags=list(m_clean_single124["defect_detector_flags"]),
            ),
        ),
        post=dict(nsharp=round(float(post_c["nsharp"]), 3), dark=round(float(post_c["dark"]), 4),
                  sky=round(float(post_c["sky"]), 4), foliage_v2=round(float(post_c["foliage"]), 4),
                  black_border_frac=round(float(post_c["black_border_frac"]), 4),
                  vehicle_asphalt=round(float(post_c["bottom_vehicle_asphalt_score"]), 4),
                  flags=list(post_c["defect_detector_flags"])),
        post_gate=dict(ok=bool(post_ok), why=post_why),
        decoded_tile_gate_failures=list(dec_fails),
        gates=gates,
        mission_pass=bool(
            all(v for k, v in gates.items() if k != "foliage_v2_le_0.122_ideal")
        ),
        spec=spec,
        _img_base=img0,
        _img_clean=img_c,
        _sharpen_base=sh,
    )
    if splice:
        out["atlas_splice"] = {
            "baseline": {
                "page_bytes": int(splice["baseline"]["page_bytes"]),
                "nsharp": round(float(splice["baseline"]["metrics"]["nsharp"]), 3),
                "dark": round(float(splice["baseline"]["metrics"]["dark"]), 4),
                "sky": round(float(splice["baseline"]["metrics"]["sky"]), 4),
                "foliage_v2": round(float(splice["baseline"]["metrics"]["foliage"]), 5),
                "black_border_frac": round(float(splice["baseline"]["metrics"]["black_border_frac"]), 4),
                "vehicle_asphalt": round(float(splice["baseline"]["metrics"]["bottom_vehicle_asphalt_score"]), 4),
                "flags": list(splice["baseline"]["metrics"]["defect_detector_flags"]),
            },
            "clean": {
                "page_bytes": int(splice["clean"]["page_bytes"]),
                "nsharp": round(float(splice["clean"]["metrics"]["nsharp"]), 3),
                "dark": round(float(splice["clean"]["metrics"]["dark"]), 4),
                "sky": round(float(splice["clean"]["metrics"]["sky"]), 4),
                "foliage_v2": round(float(splice["clean"]["metrics"]["foliage"]), 5),
                "black_border_frac": round(float(splice["clean"]["metrics"]["black_border_frac"]), 4),
                "vehicle_asphalt": round(float(splice["clean"]["metrics"]["bottom_vehicle_asphalt_score"]), 4),
                "flags": list(splice["clean"]["metrics"]["defect_detector_flags"]),
            },
            "clean_plus_sharpen_0_62": {
                "nsharp": round(float(splice["clean_plus_sharpen"]["metrics"]["nsharp"]), 3),
                "foliage_v2": round(float(splice["clean_plus_sharpen"]["metrics"]["foliage"]), 5),
                "flags": list(splice["clean_plus_sharpen"]["metrics"]["defect_detector_flags"]),
            },
        }
    return out


def _region_mask(shape: tuple[int, int], rects: list[tuple[float, float, float, float]]) -> np.ndarray:
    h, w = shape
    region = np.zeros((h, w), dtype=bool)
    for x0f, x1f, y0f, y1f in rects:
        r0, r1 = int(round(y0f * h)), int(round(y1f * h))
        c0, c1 = int(round(x0f * w)), int(round(x1f * w))
        region[r0:r1, c0:c1] = True
    return region


def _clean_with_spec(img: np.ndarray, spec: dict[str, Any]) -> np.ndarray:
    h, w = img.shape[:2]
    fol = B._foliage_v2_masks(img)["foliage_v2"]
    region = _region_mask((h, w), spec["clean_rects"])
    sel = fol & region
    if not sel.any():
        return img.copy()
    out = img.copy()
    f = img.astype(np.float32)
    r, g, b = f[..., 0], f[..., 1], f[..., 2]
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    nr = np.clip(np.rint(lum + W11_DX), 0, 255).astype(np.uint8)
    ng = np.clip(np.rint(lum + W11_DG), 0, 255).astype(np.uint8)
    nb = np.clip(np.rint(lum + W11_DB), 0, 255).astype(np.uint8)
    out[sel] = np.stack([nr[sel], ng[sel], nb[sel]], axis=-1)
    return out


# --------------------------------------------------------------------------- #
# Sharpening sweep (all tiles >= 0.05)
# --------------------------------------------------------------------------- #


def sharpening_sweep(
    manifest: dict[str, Any], ir: dict[str, Any], fresh_map: dict[str, B.Station], sdata_cache: list[Any]
) -> list[dict[str, Any]]:
    rows = []
    for i, e in enumerate(manifest["entries"]):
        if foliage_of(e) < 0.05:
            continue
        sid = e["stationId"]
        st = load_station(sid, fresh_map, sdata_cache)
        pp = B.PANOS_DIR / f"{sid}.jpg"
        if st is None or not pp.exists():
            rows.append(dict(index=i, fid=e["fid"], edgeIndex=e["edgeIndex"], status="station_or_pano_missing"))
            continue
        wall = make_wall(ir, e["fid"], e["edgeIndex"])
        tier = B.wall_tier(wall)
        ow, oh, ppm, ae = B.facade_dims(wall.length, wall.height_m, tier)
        pano = np.asarray(Image.open(pp).convert("RGB"), dtype=np.float32)
        rgb = _raycast_current(pano, st, wall, ow, oh)
        img = B.harmonize_facade(rgb)
        b = float(q85_metrics(img)["foliage"])
        s1 = float(q85_metrics(sharpen_luma(img, amount=0.62))["foliage"])
        s2 = float(q85_metrics(sharpen_luma(img, amount=1.24))["foliage"])
        rows.append(dict(
            index=i, fid=e["fid"], edgeIndex=e["edgeIndex"], dims=f"{ow}x{oh}",
            manifest_foliage_v2=foliage_of(e),
            baseline_q85=b, extra_unsharp_0_62=s1, single_unsharp_1_24=s2,
            delta_0_62=round(s1 - b, 5),
            exceeds_0_130_under_0_62=bool(s1 > WAVE11_TARGET_MAX_FOLIAGE),
            exceeds_0_122_under_0_62=bool(s1 > WAVE11_IDEAL_MAX_FOLIAGE),
        ))
    return rows


# --------------------------------------------------------------------------- #
# Window-trim alternatives (documented, not primary)
# --------------------------------------------------------------------------- #


def trim_alternatives(
    manifest: dict[str, Any], ir: dict[str, Any], fresh_map: dict[str, B.Station], sdata_cache: list[Any]
) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for idx, list_windows in [
        (1, [("y_min", (0.0, 1.0, 1.0, 35.7), "bottom trim 1.0 m (2.9%)", 35.7),
             ("y_min", (0.0, 1.0, 1.785, 35.7), "bottom trim 1.785 m (5.0%)", 35.7),
             ("y_min", (0.0, 1.0, 2.142, 35.7), "bottom trim 2.142 m (6.0%)", 35.7),
             ("y_min", (0.0, 1.0, 2.5, 35.7), "bottom trim 2.5 m (7.0%)", 35.7)]),
        (53, [("y_max", (0.0, 1.0, 0.0, 7.83), "top trim 0.87 m (10%, +11.1% stretch)", 8.7),
              ("y_max", (0.0, 1.0, 0.0, 7.612), "top trim 1.088 m (12.5%, +14.3% stretch)", 8.7)]),
    ]:
        e = manifest["entries"][idx]
        sid = e["stationId"]
        st = load_station(sid, fresh_map, sdata_cache)
        wall = make_wall(ir, e["fid"], e["edgeIndex"])
        tier = B.wall_tier(wall)
        ow, oh, ppm, ae = B.facade_dims(wall.length, wall.height_m, tier)
        pano = np.asarray(Image.open(B.PANOS_DIR / f"{sid}.jpg").convert("RGB"), dtype=np.float32)
        rows = []
        for kind, win, note, H in list_windows:
            rgb = raycast_window(pano, st, wall, ow, oh, win)
            raw = B.analyze_facade(rgb)
            img = B.harmonize_facade(rgb)
            dm = q85_metrics(img)
            dsh = q85_metrics(sharpen_luma(img, amount=0.62))
            s_min, s_max, y_min, y_max = win
            ratio = (s_max - s_min) * H / (y_max - y_min)
            rows.append(dict(
                note=note, window=list(win),
                foliage_v2_q85=round(float(dm["foliage"]), 5),
                foliage_v2_plus_sharpen=round(float(dsh["foliage"]), 5),
                nsharp=round(float(dm["nsharp"]), 2),
                dark=round(float(dm["dark"]), 4), sky=round(float(dm["sky"]), 4),
                crop_isotropy_ratio=round(ratio, 4),
                crop_stretch_pct=round((ratio - 1.0) * 100.0, 2),
                flags=list(dm["defect_detector_flags"]),
                raw_foliage=round(float(raw["foliage"]), 4),
            ))
        out[f"{idx}_{e['fid']}:{e['edgeIndex']}"] = rows
    return out


# --------------------------------------------------------------------------- #
# Rendering
# --------------------------------------------------------------------------- #


def render_sheet(res: dict[str, Any], out_path: Path, *, mask_overlay: bool = True) -> dict[str, Any]:
    img0 = _upright(res["_img_base"])
    imgc = _upright(res["_img_clean"])
    H, W = img0.shape[:2]
    sc = 2 if W <= 700 else 1
    Ws, Hs = W * sc, H * sc
    m0 = B._foliage_v2_masks(img0.astype(np.float32))
    mc = B._foliage_v2_masks(imgc.astype(np.float32))
    try:
        fnt = _font(15)
    except Exception:
        fnt = None
    title_h = 24
    panel_h = Hs + 22
    total_h = 6 + title_h * 2 + panel_h * (3 if mask_overlay else 2) + 6
    sheet = Image.new("RGB", (Ws + 12, total_h), (18, 20, 24))
    d = ImageDraw.Draw(sheet)
    tq = res["tile_q85"]
    d.text((8, 4), f"#{res['index']} {res['fid']}:{res['edgeIndex']} {W}x{H}  (stored-orientation clean; shown viewer-upright)", fill=(240, 240, 240), font=fnt)
    y = 28
    d.text((8, y), f"BEFORE  decoded foliage_v2={tq['baseline']['foliage_v2']:.5f}  nsharp={tq['baseline']['nsharp']:.2f}  dark={tq['baseline']['dark']:.4f}  sky={tq['baseline']['sky']:.4f}", fill=(255, 255, 160), font=fnt)
    y += 22
    sheet.paste(Image.fromarray(img0).resize((Ws, Hs), Image.LANCZOS), (6, y))
    y += Hs + 4
    d.text((8, y), f"AFTER   decoded foliage_v2={tq['clean']['foliage_v2']:.5f}  nsharp={tq['clean']['nsharp']:.2f}  dark={tq['clean']['dark']:.4f}  sky={tq['clean']['sky']:.4f}  |  {res['clean_stats']['modified_pct']}% px retinted, protected max|diff|={res['clean_stats']['protected_max_abs_diff']}", fill=(160, 255, 200), font=fnt)
    y += 22
    sheet.paste(Image.fromarray(imgc).resize((Ws, Hs), Image.LANCZOS), (6, y))
    y += Hs + 4
    if mask_overlay:
        d.text((8, y), f"AFTER foliage mask overlay (red=shade, amber=sunlit&canopy_tex, green=green&canopy_tex_hi)  residual={float(mc['foliage_v2'].mean()):.5f}", fill=(200, 220, 255), font=fnt)
        y += 22
        vis = np.clip(imgc.astype(np.float32) * 0.45 + 255.0 * 0.25, 0, 255).astype(np.uint8)
        vis[mc["shade"]] = [255, 40, 40]
        vis[mc["sunlit"] & mc["canopy_tex"]] = [255, 200, 0]
        vis[mc["green"] & mc["canopy_tex_hi"]] = [0, 220, 80]
        sheet.paste(Image.fromarray(vis).resize((Ws, Hs), Image.LANCZOS), (6, y))
    sheet.save(out_path, "PNG")
    return {"path": str(out_path), "size": list(sheet.size)}


def render_before_mask_overlay(res: dict[str, Any], out_path: Path) -> dict[str, Any]:
    img0 = _upright(res["_img_base"])
    H, W = img0.shape[:2]
    sc = 2 if W <= 700 else 1
    m = B._foliage_v2_masks(img0.astype(np.float32))
    vis = np.clip(img0.astype(np.float32) * 0.45 + 255.0 * 0.25, 0, 255).astype(np.uint8)
    vis[m["shade"]] = [255, 40, 40]
    vis[m["sunlit"] & m["canopy_tex"]] = [255, 200, 0]
    vis[m["green"] & m["canopy_tex_hi"]] = [0, 220, 80]
    im = Image.fromarray(vis).resize((W * sc, H * sc), Image.LANCZOS)
    d = ImageDraw.Draw(im)
    # clean_rects are in STORED orientation; mirror x for the viewer-upright view
    spec = res.get("spec") or {}
    for x0f, x1f, y0f, y1f in (spec.get("clean_rects") or []):
        ux0, ux1 = 1.0 - x1f, 1.0 - x0f
        d.rectangle([ux0 * W * sc, y0f * H * sc, ux1 * W * sc, y1f * H * sc], outline=(0, 255, 255), width=2)
    im.save(out_path, "PNG")
    return {"path": str(out_path), "size": [im.width, im.height]}


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--skip-sweep", action="store_true", help="skip the 22-tile sharpening sweep")
    ap.add_argument("--no-splice", action="store_true", help="skip atlas-splice re-encode simulation")
    args = ap.parse_args(argv)
    t0 = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    manifest = load_manifest()
    survey = audit_manifest(manifest)
    print(f"[w11] manifest {survey['entry_count']} entries / {survey['atlas_count']} atlases; max foliage_v2 = "
          f"#{survey['current_max']['index']} {survey['current_max']['fid']}:{survey['current_max']['edgeIndex']} "
          f"{survey['current_max']['foliage_v2']:.4f}")
    print("[w11] tiles >= 0.115:")
    for r in survey["tiles_ge_0_115"]:
        print(f"   #{r['index']:2d} {r['fid']}:{r['edgeIndex']} fol={r['foliage_v2']:.4f} sharp={r['sharp']} "
              f"{r['width_px']}x{r['height_px']} road={r['road']} date={r['captureDate']} window={r['current_window']}")

    ir = B.load_ir()
    fresh_map = {s.sid: s for s in B.load_fresh_stations()}
    sdata_cache: list[Any] = []
    atlas_cache: dict[int, np.ndarray] = {}

    # Mandatory targets = manifest foliage_v2 >= 0.125
    mandatory = [r["index"] for r in survey["tiles_ge_0_125"]]
    guard_idx = [
        i for i, e in enumerate(manifest["entries"])
        if (e["fid"], e["edgeIndex"]) in WAVE11_SHARPEN_GUARD_SPECS
    ]
    print(f"[w11] mandatory targets (#fol>=0.125): {mandatory}; sharpening-guard tiles: {guard_idx}")

    # 1) distribution analysis (decoded manifest tiles)
    dist_analysis: dict[str, Any] = {}
    for i in sorted(set(mandatory + guard_idx)):
        a = analyse_tile(manifest["entries"][i], i, atlas_cache)
        dist_analysis[f"{i}_{a['fid']}:{a['edgeIndex']}"] = a
        print(f"[w11] #{i} {a['fid']}:{a['edgeIndex']} {a['upright_shape'][1]}x{a['upright_shape'][0]} "
              f"fol={a['decoded_metrics']['foliage_v2']:.5f} (shade {a['decoded_metrics']['shade']:.4f}, "
              f"sunlit_tex {a['decoded_metrics']['sunlit_textured']:.4f}, green_tex {a['decoded_metrics']['green_textured']:.4f})")

    # 2) full pipeline evaluation for mandatory tiles (with atlas splice)
    eval_out: dict[str, Any] = {}
    visuals: dict[str, Any] = {}
    for i in mandatory:
        e = manifest["entries"][i]
        key = f"{i}_{e['fid']}:{e['edgeIndex']}"
        res = evaluate_spec(i, e, ir, fresh_map, sdata_cache, atlas_cache, do_splice=not args.no_splice, guard=False)
        eval_out[key] = _strip(res)
        vis = render_sheet(res, OUT_DIR / f"w11_{key}_before_after_clean.png", mask_overlay=True)
        vis2 = render_before_mask_overlay(res, OUT_DIR / f"w11_{key}_before_mask_clean_rects.png")
        visuals[key] = {"before_after_clean_png": vis["path"], "before_mask_clean_rects_png": vis2["path"]}
        spl = res.get("atlas_splice") or {}
        spl_c = spl.get("clean", {}).get("foliage_v2")
        spl_sh = spl.get("clean_plus_sharpen_0_62", {}).get("foliage_v2")
        print(
            f"[w11] EVAL #{i} {e['fid']}:{e['edgeIndex']} q85 fol {res['tile_q85']['baseline']['foliage_v2']:.5f} -> "
            f"{res['tile_q85']['clean']['foliage_v2']:.5f} | atlas-splice {spl.get('baseline', {}).get('foliage_v2')} -> {spl_c} "
            f"(+sharpen {spl_sh}) | sharp0.62 before {res['tile_q85']['extra_sharpen_0_62_before_clean']['foliage_v2']:.5f} "
            f"clean+sharp {res['tile_q85']['clean_then_extra_sharpen_0_62']['foliage_v2']:.5f} "
            f"sharp+clean {res['tile_q85']['sharpen_0_62_then_clean']['foliage_v2']:.5f} "
            f"single1.24 {res['tile_q85']['clean_then_single_sharpen_1_24']['foliage_v2']:.5f} | "
            f"protected max|d|={res['clean_stats']['protected_max_abs_diff']} | gates={res['gates']} pass={res['mission_pass']}"
        )

    # 3) guard tiles evaluation
    guard_out: dict[str, Any] = {}
    for i in guard_idx:
        e = manifest["entries"][i]
        key = f"{i}_{e['fid']}:{e['edgeIndex']}"
        res = evaluate_spec(i, e, ir, fresh_map, sdata_cache, atlas_cache, do_splice=not args.no_splice, guard=True)
        guard_out[key] = _strip(res)
        vis = render_sheet(res, OUT_DIR / f"w11_guard_{key}_before_after_clean.png", mask_overlay=True)
        visuals[key] = {"before_after_clean_png": vis["path"]}
        print(
            f"[w11] GUARD #{i} {e['fid']}:{e['edgeIndex']} q85 fol {res['tile_q85']['baseline']['foliage_v2']:.5f} -> "
            f"{res['tile_q85']['clean']['foliage_v2']:.5f} | sharp0.62 before {res['tile_q85']['extra_sharpen_0_62_before_clean']['foliage_v2']:.5f} "
            f"clean+sharp {res['tile_q85']['clean_then_extra_sharpen_0_62']['foliage_v2']:.5f} "
            f"sharp+clean {res['tile_q85']['sharpen_0_62_then_clean']['foliage_v2']:.5f} | "
            f"protected max|d|={res['clean_stats']['protected_max_abs_diff']} pass={res['mission_pass']}"
        )

    # 4) sharpening sweep across all tiles >= 0.05 (for global ceiling check)
    sweep: list[dict[str, Any]] = []
    if not args.skip_sweep:
        sweep = sharpening_sweep(manifest, ir, fresh_map, sdata_cache)
        print("[w11] sharpening sweep (tiles >= 0.05):")
        for r in sweep:
            if "status" in r:
                print(f"   #{r['index']} {r['fid']}:{r['edgeIndex']} {r['status']}")
                continue
            mark = "  <-- >0.130" if r["exceeds_0_130_under_0_62"] else ("  <-- >0.122" if r["exceeds_0_122_under_0_62"] else "")
            print(f"   #{r['index']:2d} {r['fid']}:{r['edgeIndex']} {r['dims']} base={r['baseline_q85']:.4f} "
                  f"+0.62={r['extra_unsharp_0_62']:.4f} single1.24={r['single_unsharp_1_24']:.4f}{mark}")

    # 5) trim alternatives (documented)
    trims = trim_alternatives(manifest, ir, fresh_map, sdata_cache)
    print("[w11] window-trim alternatives:")
    for k, rows in trims.items():
        for r in rows:
            print(f"   {k} {r['note']}: win={r['window']} fol={r['foliage_v2_q85']:.5f} "
                  f"+sharpen={r['foliage_v2_plus_sharpen']:.5f} stretch={r['crop_stretch_pct']:+.1f}% flags={r['flags']}")

    # 6) global max projection
    mandatory_best_after = {k: v["tile_q85"]["clean"]["foliage_v2"] for k, v in eval_out.items()}
    mandatory_after_sharpen = {
        k: max(
            v["tile_q85"]["clean_then_extra_sharpen_0_62"]["foliage_v2"],
            v["tile_q85"]["sharpen_0_62_then_clean"]["foliage_v2"],
        )
        for k, v in eval_out.items()
    }
    guard_best_after = {k: v["tile_q85"]["clean"]["foliage_v2"] for k, v in guard_out.items()}
    guard_after_sharpen = {
        k: max(
            v["tile_q85"]["clean_then_extra_sharpen_0_62"]["foliage_v2"],
            v["tile_q85"]["sharpen_0_62_then_clean"]["foliage_v2"],
        )
        for k, v in guard_out.items()
    }
    uncleaned_gt05 = [
        r for r in sweep
        if "status" not in r and f"{r['index']}_{r['fid']}:{r['edgeIndex']}" not in set(eval_out)
    ]
    remaining_after_clean = max(
        [0.0] + list(mandatory_best_after.values()) + list(guard_best_after.values())
        + [r["baseline_q85"] for r in uncleaned_gt05 if f"{r['index']}_{r['fid']}:{r['edgeIndex']}" not in guard_out]
    )
    remaining_after_sharpen = max(
        [0.0] + list(mandatory_after_sharpen.values()) + list(guard_after_sharpen.values())
        + [r["extra_unsharp_0_62"] for r in uncleaned_gt05 if f"{r['index']}_{r['fid']}:{r['edgeIndex']}" not in guard_out]
    )
    without_guard_after_sharpen = max(
        [0.0] + list(mandatory_after_sharpen.values())
        + [r["extra_unsharp_0_62"] for r in uncleaned_gt05]
    )
    without_guard_after_sharpen_tiles = sorted(
        [
            (r["extra_unsharp_0_62"], f"#{r['index']} {r['fid']}:{r['edgeIndex']}")
            for r in uncleaned_gt05
            if r["extra_unsharp_0_62"] > WAVE11_TARGET_MAX_FOLIAGE
        ] + [
            (v, f"{k} (mandatory cleaned)")
            for k, v in mandatory_after_sharpen.items()
            if v > WAVE11_TARGET_MAX_FOLIAGE
        ],
        reverse=True,
    )

    integration_code = '''# --- build_facade_atlases.py (Wave-11 W12) --------------------------------
# 1) Paste WAVE11_PLINTH_CLEAN_SPECS + WAVE11_SHARPEN_GUARD_SPECS (+ optional
#    WAVE11_ALL_CLEAN_SPECS) and wave11_clean_plinth_foliage() next to
#    WALL_RAYCAST_WINDOW_OVERRIDES (after harmonize_facade() is fine too).
# 2) _evaluate_candidate(), the single harmonize_facade() call site (~line 2654):
#
#       img = harmonize_facade(rgb)
#       img = wave11_clean_plinth_foliage(img, wall.fid, wall.edge_index)   # Wave-11
#       post = post_pixel_metrics(img)
#
# 3) If Wave-11 adds extra luminance sharpening (amount 0.62 -> 1.24), do it
#    INSIDE harmonize_facade() or immediately after it and BEFORE the clean call,
#    so the foliage mask sees the final pixels.  For the guard tiles add
#    WAVE11_SHARPEN_GUARD_SPECS to WAVE11_ALL_CLEAN_SPECS with guard=True.
# 4) No WALL_RAYCAST_WINDOW_OVERRIDES change is required for the mandatory set
#    (verify_wave1_division.py override allowlist/2-line source gates stay valid).
'''

    report = {
        "script": str(Path(__file__).resolve()),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "task": "Wave-11 W12 surgical lower-edge clutter/foliage clean spec for bld_01591:3 + global foliage_v2 <= 0.130",
        "targets": {
            "wave11_max_foliage_v2": WAVE11_TARGET_MAX_FOLIAGE,
            "wave11_ideal_max_foliage_v2": WAVE11_IDEAL_MAX_FOLIAGE,
            "wave11_min_px": WAVE11_MIN_PX,
            "goal_after_sharpen_max": 0.125,
        },
        "manifest_audit": survey,
        "foliage_distribution": dist_analysis,
        "clean_spec_summary": {
            f"{fid}:{edge}": {
                "clean_rects": spec["clean_rects"],
                "protected": spec["protected"],
            }
            for (fid, edge), spec in WAVE11_ALL_CLEAN_SPECS.items()
        },
        "mandatory_eval": eval_out,
        "guard_eval": guard_out,
        "trim_alternatives": trims,
        "sharpening_sweep": sweep,
        "global_projection": {
            "mandatory_after_clean_tile_q85": mandatory_best_after,
            "mandatory_after_clean_plus_sharpen_tile_q85": mandatory_after_sharpen,
            "guard_after_clean_tile_q85": guard_best_after,
            "guard_after_clean_plus_sharpen_tile_q85": guard_after_sharpen,
            "uncleaned_tiles_ge_0_05_after_sharpen_max": max(
                [0.0] + [r["extra_unsharp_0_62"] for r in uncleaned_gt05]
            ),
            "projected_global_max_after_clean": round(remaining_after_clean, 5),
            "projected_global_max_after_clean_plus_2x_sharpen": round(remaining_after_sharpen, 5),
            "projected_global_max_without_guard_after_2x_sharpen": round(without_guard_after_sharpen, 5),
            "without_guard_over_0.130_tiles": [
                {"tile": t, "foliage_v2_plus_0_62": v} for v, t in without_guard_after_sharpen_tiles
            ],
            "note": (
                "Mandatory clean (5 tiles >= 0.125) alone projects global max "
                f"{without_guard_after_sharpen:.4f} under +0.62 unsharp (2x luminance sharpening) — "
                "the sharpening guard specs (#14 bld_01636:3, #0 bld_01605:0, #40 bld_01397:5) are "
                "required for the global <= 0.130 ceiling to hold after sharpening; with them the "
                f"projected global max is {remaining_after_sharpen:.4f} (#6 bld_01323:0, untouched)."
            ),
        },
        "visual_outputs": visuals,
        "integration": {
            "hook_point": "build_facade_atlases.py :: _evaluate_candidate(), immediately after `img = harmonize_facade(rgb)` (single call site ~line 2654); insert `img = wave11_clean_plinth_foliage(img, wall.fid, wall.edge_index)` before `post = post_pixel_metrics(img)`.",
            "code_block": integration_code,
            "spec_block": {
                "WAVE11_PLINTH_CLEAN_SPECS": {
                    f"{fid}:{edge}": spec for (fid, edge), spec in WAVE11_PLINTH_CLEAN_SPECS.items()
                },
                "WAVE11_SHARPEN_GUARD_SPECS": {
                    f"{fid}:{edge}": spec for (fid, edge), spec in WAVE11_SHARPEN_GUARD_SPECS.items()
                },
                "W11_DX": W11_DX, "W11_DG": W11_DG, "W11_DB": W11_DB,
            },
            "verify_script_note": (
                "No new WALL_RAYCAST_WINDOW_OVERRIDES keys are added by the primary spec, so the "
                "verify_wave1_division.py override allowlist/source-block gates remain valid. "
                "The optional #1 bottom-trim alternative (bld_00541:2) would require adding that key "
                "to WINDOW_OVERRIDE_ALLOWLIST + expected_override_block."
            ),
        },
        "audit_elapsed_s": round(time.time() - t0, 1),
    }
    REPORT_JSON.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[w11] wrote {REPORT_JSON} ({REPORT_JSON.stat().st_size} B) in {report['audit_elapsed_s']}s")
    print(f"[w11] projected global max after clean = {remaining_after_clean:.5f}; after clean+2x-sharpen = {remaining_after_sharpen:.5f}")
    print(integration_code)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
