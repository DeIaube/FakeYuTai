#!/usr/bin/env python3
"""Wave 5 Subtask 5A-1 — Hero storefront frustum & clean-capture recovery audit.

Resident Specialist W1 under GEMINI-C-Mgr-1 (read-only audit; no subagents).

Writes ONLY:
  * this script
  * /tmp/yutai-sv-cache/wave5_hero_audit.json
  * /tmp/yutai-sv-cache/wave5_hero_crops/  (scratch rectified PNG crops/sheets)

What is audited
---------------
1.  Current camera poses for Shots 04, 09, 17, 18, 19; every camera-visible
    building edge in hero streetfront Shots 09, 17, 18 (facing + frustum +
    footprint LOS, distance <= 120 m; candidate station search <= 65/80 m).
2.  Current 229-entry Wave-4 manifest protected crisp hero walls (complete key
    list with stationSid + pxPerM) and any station drift vs Wave-4 hero audit.
3.  Shot 17 P1-A ``bld_01578``: ALL edges across ALL cached newest-epoch 2016
    stations within 65 m (crop-by-crop at 44 px/m), exact Shot-17 camera-facing
    edge(s), and whether a clean real facade exists.
4.  Shot 17 ``bld_01585`` e0/e1/e3 vs protected e2: all candidates + clean
    vertical/horizontal sub-window tests.
5.  Shot 17 ``bld_01587:1`` (洛阳轴承): alternate stations + vertical base
    extension / left-band horizontal inset tests (same exact raycast yaw math).
6.  Shot 09 ``bld_01616`` all edges within 80 m + the W9 "clean" station
    20257355H + vertical/horizontal sub-window tests; neighbouring Shot-09
    camera-facing buildings; ``bld_01645:1`` / ``bld_01645:3`` visibility.
7.  Every other camera-visible non-manifest wall in Shots 09/17/18 with
    pipeline-passing candidates, to catch hero-visible walls left behind in
    Wave-4 ``unpacked_accepted = 31``.

The raycast projection uses build_facade_atlases.raycast_wall unchanged for
all regular crops; window-profile tests copy the exact same theta/image_yaw/u/v
math and only adjust the wall's s/y sampling window.  Scratch PNGs are flipped
horizontally for text legibility only (atlas storage stays viewer-mirrored).

Usage
-----
    .venv/bin/python tools/streetview-pipeline/audit_wave5_hero_shots.py
"""

from __future__ import annotations

import json
import math
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
for p in (str(HERE), str(REPO_ROOT / "tools" / "map-compiler")):
    if p not in sys.path:
        sys.path.insert(0, p)

import build_facade_atlases as B  # noqa: E402

# --------------------------------------------------------------------------- #
# Paths
# --------------------------------------------------------------------------- #

FRESH_LATEST_PATH = Path("/tmp/yutai-sv-freshness/latest_yutai_stations.json")
FRESH_SDATA_DIR = Path("/tmp/yutai-sv-freshness/sdata")
CACHE_SDATA_DIR = Path("/tmp/yutai-sv-cache/sdata")
PANOS_DIR = Path("/tmp/yutai-sv-cache/panos")
MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
ATLAS_DIR = REPO_ROOT / "public" / "assets" / "facades"
DENYLIST_PATH = HERE / "facade_denylist.json"
WAVE4_HERO_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave4_hero_audit.json")
WAVE4_TILE_AUDIT_PATH = Path("/tmp/yutai-sv-cache/wave4_tile_audit.json")
BUILD_REPORT_PATH = Path("/tmp/yutai-sv-cache/build-report.json")
REPORT_PATH = Path("/tmp/yutai-sv-cache/wave5_hero_audit.json")
CROPS_DIR = Path("/tmp/yutai-sv-cache/wave5_hero_crops")

# --------------------------------------------------------------------------- #
# Camera poses (scripts/robot-cyclist.mjs; identical to Wave-4 verified poses)
# --------------------------------------------------------------------------- #

ASPECT = 1280.0 / 720.0
VFOV_DEG = 72.0
HFOV_DEG = math.degrees(2.0 * math.atan(math.tan(math.radians(VFOV_DEG / 2.0)) * ASPECT))
EYE_HEIGHT = 1.52

SHOTS: dict[str, dict[str, Any]] = {
    "04": dict(file="04_huling2_streetscape.png", title="湖陵二路商业街景 · 南行", kind="ride", x=27.17, z=475.0, yaw=-3.0596),
    "09": dict(file="09_yuxin1_commercial_signs.png", title="鱼新一路东行 · 沿街店招与骑楼立面", kind="ride", x=120.0, z=648.63, yaw=-1.4847),
    "17": dict(file="17_yuxin1_real_shopfronts.png", title="鱼新一路实景商铺 · 百度街景立面", kind="ride", x=364.0, z=628.0, yaw=-1.05),
    "18": dict(file="18_sinopec_school_gate.png", title="中石化易捷加油站 & 谷亭镇建设小学门楼", kind="free", pos=(427.0, 4.0, 623.73), lookAt=(463.75, 3.65, 607.94)),
    "19": dict(file="19_huling2_2021_streetscape.png", title="孝贤大道 / 湖陵二路北段 · 2021-07 实景立面", kind="ride", x=-18.66, z=-175.39, yaw=0.0713),
}
SHOT_ORDER = ["04", "09", "17", "18", "19"]

# Shot-09 adjacent camera-facing buildings explicitly requested by the brief.
SHOT09_ADJACENT_FIDS = [
    "bld_01615", "bld_01617", "bld_01611", "bld_01609", "bld_01608",
    "bld_01607", "bld_01605", "bld_01640", "bld_01610", "bld_01647", "bld_01645",
]

# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def camera_pose(shot: dict[str, Any]) -> dict[str, Any]:
    if shot["kind"] == "ride":
        yaw = float(shot["yaw"])
        pos = (float(shot["x"]), EYE_HEIGHT, float(shot["z"]))
        fwd = (-math.sin(yaw), 0.0, -math.cos(yaw))
        right = (math.cos(yaw), 0.0, -math.sin(yaw))
        up = (0.0, 1.0, 0.0)
        look_at = None
    else:
        pos = tuple(float(v) for v in shot["pos"])
        look_at = tuple(float(v) for v in shot["lookAt"])
        fx, fy, fz = (look_at[0] - pos[0], look_at[1] - pos[1], look_at[2] - pos[2])
        L = math.sqrt(fx * fx + fy * fy + fz * fz)
        fwd = (fx / L, fy / L, fz / L)
        rx, ry, rz = -fz, 0.0, fx
        RL = math.hypot(rx, rz)
        right = (rx / RL, ry / RL, rz / RL)
        up = (
            right[1] * fwd[2] - right[2] * fwd[1],
            right[2] * fwd[0] - right[0] * fwd[2],
            right[0] * fwd[1] - right[1] * fwd[0],
        )
    return dict(
        kind=shot["kind"],
        pos=[round(v, 3) for v in pos],
        lookAt=list(look_at) if look_at else None,
        yaw=round(float(shot.get("yaw", 0.0)), 4),
        forward=[round(v, 6) for v in fwd],
        right=[round(v, 6) for v in right],
        up=[round(v, 6) for v in up],
        fov_v_deg=VFOV_DEG,
        fov_h_deg=round(HFOV_DEG, 2),
        aspect=ASPECT,
    )


def validate_pano_file(path: Path) -> bool:
    if not path.exists() or path.stat().st_size < 100_000:
        return False
    try:
        with Image.open(path) as im:
            if im.format != "JPEG" or im.size != (B.PANO_W, B.PANO_H):
                return False
        return True
    except Exception:
        return False


def load_cache_sdata(sid: str) -> dict[str, Any] | None:
    for base in (FRESH_SDATA_DIR, CACHE_SDATA_DIR):
        p = base / f"{sid}.json"
        if not p.exists():
            continue
        try:
            j = _read_json(p)
            c = j.get("content")
            if isinstance(c, list) and c and isinstance(c[0], dict):
                return c[0]
            if isinstance(c, dict):
                return c
        except Exception:
            pass
    return None


def load_station_pool(ir: dict[str, Any]) -> list[B.Station]:
    cached = {p.stem for p in PANOS_DIR.glob("*.jpg") if validate_pano_file(p)}
    latest = B.load_fresh_stations() or []
    latest_sids = {s.sid for s in latest}
    extra = B.load_extra_fresh_stations(ir, latest_sids)
    pool: dict[str, B.Station] = {}
    for st in latest + extra:
        if st.sid in cached and st.sid not in pool:
            B.enrich_station_from_sdata(st)
            if st.timeline_ok:
                pool[st.sid] = st
    for sid in sorted(cached - set(pool)):
        raw = load_cache_sdata(sid)
        if raw is None:
            continue
        try:
            st = B.make_station(sid, raw, "cached_extra")
            B.enrich_station_from_sdata(st)
            if st.timeline_ok:
                pool[sid] = st
        except Exception:
            pass
    return list(pool.values())


def build_all_edges(ir: dict[str, Any]) -> dict[tuple[str, int], B.Wall]:
    """Every IR building edge with its real length (including < MIN_WALL_LEN)."""
    edges: dict[tuple[str, int], B.Wall] = {}
    for b in ir["buildings"]:
        if b.get("landmark_override_id"):
            continue
        fp = b.get("footprint") or []
        n = len(fp)
        if n < 3:
            continue
        area2 = 0.5 * sum(fp[i][0] * fp[(i + 1) % n][1] - fp[(i + 1) % n][0] * fp[i][1] for i in range(n))
        sfe_by_idx = {int(e["edge_index"]): e for e in (b.get("street_front_edges") or [])}
        for i in range(n):
            ax, az = fp[i]
            bx, bz = fp[(i + 1) % n]
            L = math.hypot(bx - ax, bz - az)
            if L <= 1e-6:
                continue
            tx, tz = (bx - ax) / L, (bz - az) / L
            nx, nz = (tz, -tx) if area2 > 0 else (-tz, tx)
            sfe = sfe_by_idx.get(i)
            edges[(b["fid"], i)] = B.Wall(
                fid=b["fid"],
                edge_index=i,
                ax=float(ax), az=float(az), bx=float(bx), bz=float(bz),
                length=float(L), tx=float(tx), tz=float(tz), nx=float(nx), nz=float(nz),
                facing_deg=math.degrees(math.atan2(nx, -nz)) % 360.0,
                height_m=float(b.get("height_m") or 3.0),
                archetype=str(b.get("archetype") or ""),
                road_name=str(sfe.get("road_name") or "") if sfe else "",
                is_street_front=sfe is not None,
            )
    return edges


def wall_visible_in_shot(
    wall: B.Wall, pose: dict[str, Any], polys: list[Any], fids: list[str], tree: Any,
    max_dist: float = 120.0,
) -> dict[str, Any] | None:
    pos, fwd, right, up = pose["pos"], pose["forward"], pose["right"], pose["up"]
    tanh = math.tan(math.radians(HFOV_DEG / 2.0))
    tanv = math.tan(math.radians(VFOV_DEG / 2.0))
    mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
    facing_dot = (pos[0] - mx) * wall.nx + (pos[2] - mz) * wall.nz
    if facing_dot <= 0.05:
        return None
    n_vis = 0
    xs: list[float] = []
    ys: list[float] = []
    d_min = 1e9
    for sf in (0.08, 0.25, 0.42, 0.58, 0.75, 0.92):
        for hf in (0.1, 0.28, 0.5, 0.72, 0.9):
            y = wall.height_m * hf
            wx = wall.ax + wall.tx * wall.length * sf
            wz = wall.az + wall.tz * wall.length * sf
            rx, ry, rz = wx - pos[0], y - pos[1], wz - pos[2]
            d = math.hypot(rx, rz)
            if d > max_dist:
                continue
            cz = rx * fwd[0] + ry * fwd[1] + rz * fwd[2]
            if cz <= 0.5:
                continue
            cx = rx * right[0] + ry * right[1] + rz * right[2]
            cy = rx * up[0] + ry * up[1] + rz * up[2]
            ndcx = cx / (cz * tanh)
            ndcy = cy / (cz * tanv)
            if abs(ndcx) > 1.04 or abs(ndcy) > 1.04:
                continue
            if B.line_blocked(pos[0], pos[2], wx, wz, wall.fid, polys, fids, tree):
                continue
            n_vis += 1
            d_min = min(d_min, d)
            xs.append((ndcx + 1.0) * 640.0)
            ys.append((1.0 - ndcy) * 360.0)
    if n_vis < 1:
        return None
    x0, x1 = max(0.0, min(xs)), min(1280.0, max(xs))
    y0, y1 = max(0.0, min(ys)), min(720.0, max(ys))
    return dict(
        facing_dot=round(facing_dot, 2),
        visible_samples=n_vis,
        min_dist_m=round(d_min, 2),
        bbox_px=[round(x0, 1), round(y0, 1), round(x1, 1), round(y1, 1)],
        bbox_area_px2=round(max(0.0, x1 - x0) * max(0.0, y1 - y0), 1),
    )


def extract_manifest_crop(entry: dict[str, Any], atlas_cache: dict[int, Image.Image]) -> Image.Image:
    ai = int(entry["atlasIndex"])
    if ai not in atlas_cache:
        atlas_cache[ai] = Image.open(ATLAS_DIR / f"facade-atlas-{ai}.webp").convert("RGB")
    x0, y0, x1, y1 = entry["pixels"]
    im = atlas_cache[ai].crop((int(x0), int(y0), int(x1), int(y1)))
    return im.transpose(Image.FLIP_LEFT_RIGHT)


def _font(size: int = 13):
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def make_sheet(rows: list[tuple[str, Image.Image]], path: Path, cols: int = 3, cell_w: int = 400, cell_h: int = 320) -> None:
    if not rows:
        return
    rr = (len(rows) + cols - 1) // cols
    W = cols * cell_w
    H = rr * (cell_h + 26) + 6
    sheet = Image.new("RGB", (W, H), (28, 30, 34))
    draw = ImageDraw.Draw(sheet)
    font = _font(12)
    for i, (label, im) in enumerate(rows):
        im2 = im.copy()
        im2.thumbnail((cell_w - 8, cell_h - 8), Image.LANCZOS)
        cx = (i % cols) * cell_w
        cy = (i // cols) * (cell_h + 26) + 20
        sheet.paste(im2, (cx + (cell_w - im2.width) // 2, cy + (cell_h - im2.height) // 2))
        draw.text((cx + 3, cy - 17), label[:78], fill=(238, 240, 244), font=font)
    path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(path, "JPEG", quality=86)


def raycast_wall_window(
    pano: np.ndarray, st: B.Station, wall: B.Wall, out_w: int, out_h: int,
    s0: float = 0.0, s1: float = 1.0, y0: float = 0.0, y1: float | None = None,
) -> tuple[np.ndarray, float]:
    """Same exact projection math as build_facade_atlases.raycast_wall, with an
    optional horizontal (s0..s1) and vertical (y0..y1 metres) sampling window.
    NEVER changes the yaw/u/v math; used only for scratch sub-crop audits."""
    if y1 is None:
        y1 = wall.height_m
    h_img, w_img = pano.shape[:2]
    s_frac = s0 + (np.arange(out_w, dtype=np.float32) + 0.5) / out_w * (s1 - s0)
    s = s_frac * wall.length
    y = y1 - (np.arange(out_h, dtype=np.float32) + 0.5) / out_h * (y1 - y0)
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
    # COUPLED DOUBLE-FLIP YAW CONTRACT — identical to raycast_wall.
    theta = np.degrees(np.arctan2(dx, -dz))
    image_yaw = theta - (st.heading - 90.0)
    u = (0.5 + image_yaw / 360.0) * w_img
    v = (0.5 - elev / 180.0) * h_img
    rgb = B.sample_equirect_bilinear(pano, u, v)
    return rgb, float(elev.min())


def window_dims(wall: B.Wall, s0: float, s1: float, y0: float, y1: float, ppm: float = 44.0) -> tuple[int, int, float]:
    w_m = wall.length * (s1 - s0)
    h_m = y1 - y0
    scale = min(ppm, 864.0 / max(w_m, 1e-6), 720.0 / max(h_m, 1e-6))
    return max(16, int(round(w_m * scale))), max(16, int(round(h_m * scale))), scale


def eval_pipeline_candidate(
    wall: B.Wall, st: B.Station, tier: str, polys: list[Any], fids: list[str], tree: Any,
    max_dist: float = 80.0,
) -> dict[str, Any] | None:
    mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
    d = math.hypot(st.x - mx, st.z - mz)
    if d > max_dist or d < 1e-6:
        return None
    dot = ((st.x - mx) * wall.nx + (st.z - mz) * wall.nz) / d
    if dot <= 0.05:
        return None
    mid_clear = not B.line_blocked(st.x, st.z, mx, mz, wall.fid, polys, fids, tree)
    vis = B.wall_vis_fraction(wall, st, polys, fids, tree) if mid_clear else 0.0
    pw, ph, ppm, aspect = B.facade_dims(wall.length, wall.height_m, tier)
    pano = None
    try:
        pano = np.asarray(Image.open(PANOS_DIR / f"{st.sid}.jpg").convert("RGB"), dtype=np.float32)
    except Exception:
        return None
    rgb, _ = B.raycast_wall(pano, st, wall, pw, ph)
    raw = B.analyze_facade(rgb)
    score = B.compute_facade_score(raw, dot, d)
    geom_ok = dot > B.DOT_MIN_LOS and mid_clear and vis >= 0.34
    passes_raw = bool(geom_ok and B.passes_quality(raw, dot, score, ppm))
    img = B.harmonize_facade(rgb)
    post = B.post_pixel_metrics(img)
    if passes_raw:
        passes_post, post_reason = B.passes_post_quality(post, score, wall, pw, ph, aspect)
    else:
        passes_post, post_reason = False, "raw_gate_or_geometry"
    dims_gate_ok = bool(min(pw, ph) >= B.FACADE_MIN_PX and aspect <= B.MAX_ASPECT_ERROR)
    ppm_floor_ok = bool(
        ppm >= B.MIN_PPM_ALL + 0.05
        and (wall.is_street_front or ppm >= B.MIN_PPM_NON_STREET + 0.05)
    )
    eligible_length = bool(wall.length >= B.MIN_WALL_LEN)
    passes_full = bool(passes_post and dims_gate_ok and ppm_floor_ok and eligible_length)
    full_gate_reasons: list[str] = []
    if not eligible_length:
        full_gate_reasons.append(f"length {wall.length:.2f}<{B.MIN_WALL_LEN}")
    if not dims_gate_ok:
        full_gate_reasons.append("dims/aspect")
    if not ppm_floor_ok:
        full_gate_reasons.append(
            f"ppm {ppm:.2f}<{B.MIN_PPM_NON_STREET if not wall.is_street_front else B.MIN_PPM_ALL}"
        )
    if not passes_post:
        full_gate_reasons.append(str(post_reason))
    return dict(
        stationId=st.sid,
        captureDate=st.date,
        road=st.road,
        station_x=round(st.x, 2),
        station_z=round(st.z, 2),
        distance_m=round(d, 2),
        cos_incidence=round(dot, 4),
        view_angle_deg=round(math.degrees(math.acos(max(-1.0, min(1.0, dot)))), 1),
        mid_clear=mid_clear,
        vis_fraction=round(vis, 3),
        is_pipeline_candidate=geom_ok,
        pipeline_tier=tier,
        pipeline_dims=[pw, ph],
        pipeline_px_per_m=round(ppm, 2),
        raw_stats={k: round(float(v), 4) for k, v in raw.items()},
        score=round(score, 3),
        passes_raw_gate=passes_raw,
        post_stats={
            k: (bool(v) if isinstance(v, bool) else round(float(v), 4) if isinstance(v, (int, float)) else v)
            for k, v in post.items()
        },
        passes_post_gate=bool(passes_post),
        post_gate_reason=str(post_reason),
        dims_gate_ok=dims_gate_ok,
        ppm_floor_ok=ppm_floor_ok,
        eligible_length=eligible_length,
        passes_full_pipeline_gates=passes_full,
        full_gate_reasons=full_gate_reasons,
        _rgb=rgb,
    )


def render_visual_crop(
    wall: B.Wall, st: B.Station, path: Path, s0: float = 0.0, s1: float = 1.0,
    y0: float = 0.0, y1: float | None = None, ppm: float = 44.0,
    pano: np.ndarray | None = None,
) -> tuple[Path, dict[str, Any]]:
    if y1 is None:
        y1 = wall.height_m
    ow, oh, scale = window_dims(wall, s0, s1, y0, y1, ppm)
    if pano is None:
        pano = np.asarray(Image.open(PANOS_DIR / f"{st.sid}.jpg").convert("RGB"), dtype=np.float32)
    rgb, min_elev = raycast_wall_window(pano, st, wall, ow, oh, s0=s0, s1=s1, y0=y0, y1=y1)
    raw = B.analyze_facade(rgb)
    img = B.harmonize_facade(rgb)
    post = B.post_pixel_metrics(img)
    im = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)).transpose(Image.FLIP_LEFT_RIGHT)
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path, "PNG")
    return path, dict(
        dims=[ow, oh],
        px_per_m=round(scale, 2),
        raw_stats={k: round(float(v), 4) for k, v in raw.items()},
        post_stats={
            k: (bool(v) if isinstance(v, bool) else round(float(v), 4) if isinstance(v, (int, float)) else v)
            for k, v in post.items()
        },
        min_elev=round(min_elev, 2),
    )


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def main() -> int:
    t0 = datetime.now(timezone.utc)
    for sub in ("manifest", "deep", "windows", "adjacent", "visible_nonmanifest"):
        (CROPS_DIR / sub).mkdir(parents=True, exist_ok=True)

    print("[wave5] loading inputs", flush=True)
    ir = B.load_ir()
    manifest = _read_json(MANIFEST_PATH)
    entries = manifest.get("entries", [])
    mby: dict[tuple[str, int], dict[str, Any]] = {(str(e["fid"]), int(e["edgeIndex"])): e for e in entries}
    denylist = _read_json(DENYLIST_PATH) if DENYLIST_PATH.exists() else {}
    wave4_hero = _read_json(WAVE4_HERO_AUDIT_PATH) if WAVE4_HERO_AUDIT_PATH.exists() else {}
    wave4_tile_audit = _read_json(WAVE4_TILE_AUDIT_PATH) if WAVE4_TILE_AUDIT_PATH.exists() else {}
    build_report = _read_json(BUILD_REPORT_PATH) if BUILD_REPORT_PATH.exists() else {}
    edges = build_all_edges(ir)
    polys, fids, tree = B.build_building_index(ir)
    poses = {k: camera_pose(v) for k, v in SHOTS.items()}
    pano_paths = sorted(PANOS_DIR.glob("*.jpg")) if PANOS_DIR.exists() else []
    with ThreadPoolExecutor(max_workers=16) as ex:
        valid_flags = list(ex.map(validate_pano_file, pano_paths))
    valid_pano_sids = {p.stem for p, ok in zip(pano_paths, valid_flags) if ok}
    pool = load_station_pool(ir)
    print(f"[cache] panos={len(pano_paths)} valid={len(valid_pano_sids)} pool={len(pool)} manifest={len(entries)}", flush=True)

    # ------------------------------------------------------------------ #
    # 1. Shot visibility for every edge (facing + frustum + LOS)
    # ------------------------------------------------------------------ #
    shot_visible: dict[str, dict[tuple[str, int], dict[str, Any]]] = {k: {} for k in SHOT_ORDER}
    for sk in SHOT_ORDER:
        pose = poses[sk]
        for key, w in edges.items():
            v = wall_visible_in_shot(w, pose, polys, fids, tree)
            if v is not None:
                shot_visible[sk][key] = v
    for sk in SHOT_ORDER:
        n_man = sum(1 for key in shot_visible[sk] if key in mby)
        print(f"[shots] Shot {sk}: visible edges={len(shot_visible[sk])} (manifest={n_man})", flush=True)

    # ------------------------------------------------------------------ #
    # 2. Protected crisp hero walls — current manifest state
    # ------------------------------------------------------------------ #
    atlas_cache: dict[int, Image.Image] = {}
    wave4_protected = wave4_hero.get("protected_crisp_walls", [])
    protected_keys: list[tuple[str, int]] = []
    for p in wave4_protected:
        key = (p["fid"], int(p["edgeIndex"]))
        if key not in protected_keys:
            protected_keys.append(key)
    # Add any currently-visible manifest walls in Shots 04/09/17/18/19 that are
    # not in the Wave-4 non-protected defect list (so the list stays complete).
    non_protected_w4 = {
        (p["fid"], int(p["edgeIndex"])) for p in wave4_hero.get("non_protected_visible_manifest_walls", [])
    }
    extra_visible_manifest: list[tuple[str, int]] = []
    for sk in SHOT_ORDER:
        for key in shot_visible[sk]:
            if key in mby and key not in protected_keys and key not in non_protected_w4:
                if key not in extra_visible_manifest:
                    extra_visible_manifest.append(key)
    print(f"[protected] wave4 keys={len(protected_keys)} new visible manifest={len(extra_visible_manifest)}", flush=True)

    protected_walls: list[dict[str, Any]] = []
    for key in protected_keys + extra_visible_manifest:
        e = mby.get(key)
        if e is None:
            print(f"[warn] protected key {key} absent from current manifest", flush=True)
            continue
        im = extract_manifest_crop(e, atlas_cache)
        crop_rel = f"manifest/{key[0]}_e{key[1]}_a{e.get('atlasIndex')}.png"
        crop_path = CROPS_DIR / crop_rel
        im.save(crop_path, "PNG")
        shots_info = {sk: shot_visible[sk][key] for sk in SHOT_ORDER if key in shot_visible[sk]}
        w4p = next((p for p in wave4_protected if (p["fid"], p["edgeIndex"]) == key), None)
        changed = bool(w4p and w4p.get("stationId") != e.get("stationId"))
        protected_walls.append(
            dict(
                key=f"{key[0]}:{key[1]}",
                fid=key[0],
                edgeIndex=key[1],
                label=(w4p or {}).get("label"),
                stationSid=e.get("stationId"),
                captureDate=e.get("captureDate"),
                pxPerM=e.get("pxPerM"),
                score=e.get("score"),
                pixels=e.get("pixels"),
                widthM=e.get("widthM"),
                heightM=e.get("heightM"),
                atlasIndex=e.get("atlasIndex"),
                qaStats=e.get("qaStats"),
                shots_visible=sorted(shots_info.keys()),
                per_shot_visibility={sk: shots_info[sk] for sk in sorted(shots_info)},
                crop_png=str(crop_path),
                wave4_station_sid=(w4p or {}).get("stationId"),
                wave4_score=(w4p or {}).get("score"),
                station_changed_since_wave4=changed,
                protection_status=(
                    "PROTECTED" if key in [(p["fid"], p["edgeIndex"]) for p in wave4_protected] else "EXTRA_VISIBLE_MANIFEST"
                ),
            )
        )

    # ------------------------------------------------------------------ #
    # 3. Deep audit: bld_01578 ALL edges (Shot 17 P1-A)
    # ------------------------------------------------------------------ #
    def audit_building_edges(
        fid: str, edge_indices: list[int] | None, max_dist: float, out_subdir: str,
        extra_stations: list[str] | None = None,
    ) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for ei in edge_indices or sorted(i for (f, i) in edges if f == fid):
            key = (fid, ei)
            w = edges.get(key)
            if w is None:
                continue
            eligible = w.length >= B.MIN_WALL_LEN
            tier = B.wall_tier(w)
            vis17 = shot_visible.get("17", {}).get(key)
            vis09 = shot_visible.get("09", {}).get(key)
            vis18 = shot_visible.get("18", {}).get(key)
            mx, mz = (w.ax + w.bx) * 0.5, (w.az + w.bz) * 0.5
            cands: list[dict[str, Any]] = []
            wdir = CROPS_DIR / out_subdir / f"{fid}_e{ei}"
            wdir.mkdir(parents=True, exist_ok=True)
            sheet_rows: list[tuple[str, Image.Image]] = []
            for st in pool:
                d = math.hypot(st.x - mx, st.z - mz)
                if d > max_dist:
                    continue
                dot = ((st.x - mx) * w.nx + (st.z - mz) * w.nz) / d
                if dot <= 0.05:
                    continue
                res = eval_pipeline_candidate(w, st, tier, polys, fids, tree, max_dist=max_dist)
                if res is None:
                    continue
                rgb = res.pop("_rgb")
                im = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)).transpose(Image.FLIP_LEFT_RIGHT)
                crop_path = wdir / f"{st.sid}.png"
                im.save(crop_path, "PNG")
                res["crop_png"] = str(crop_path)
                cands.append(res)
                label = (
                    f"{st.sid} d={res['distance_m']:.1f} cos={res['cos_incidence']:.2f} "
                    f"raw={'Y' if res['passes_raw_gate'] else 'N'} post={'Y' if res['passes_post_gate'] else 'N'} "
                    f"sh={res['raw_stats']['sharp']:.1f} fol={res['raw_stats']['foliage']:.2f}"
                )
                sheet_rows.append((label, im))
            # Explicit extra station views (even if facing dot <= 0.05 for geometry inspection)
            for sid in extra_stations or []:
                st = next((s for s in pool if s.sid == sid), None)
                if st is None or any(c["stationId"] == sid for c in cands):
                    continue
                d = math.hypot(st.x - mx, st.z - mz)
                if d > max_dist:
                    continue
                dot = ((st.x - mx) * w.nx + (st.z - mz) * w.nz) / d
                crop_path = wdir / f"{sid}.png"
                _, wm = render_visual_crop(w, st, crop_path, ppm=44.0)
                im = Image.open(crop_path)
                cands.append(
                    dict(
                        stationId=sid,
                        captureDate=st.date,
                        distance_m=round(d, 2),
                        cos_incidence=round(dot, 4),
                        view_angle_deg=round(math.degrees(math.acos(max(-1.0, min(1.0, dot)))), 1),
                        is_pipeline_candidate=False,
                        facing_ok=dot > 0.05,
                        note="explicit extra-station view (may be back-facing/oblique)",
                        crop_png=str(crop_path),
                        visual_metrics=wm,
                    )
                )
                sheet_rows.append((f"{sid} d={d:.1f} cos={dot:.2f} EXTRA", im))
            cands.sort(key=lambda r: (r.get("distance_m", 999), -r.get("cos_incidence", 0)))
            sheet_path = CROPS_DIR / out_subdir / f"sheet_{fid}_e{ei}.jpg"
            make_sheet(sheet_rows, sheet_path, cols=3 if len(sheet_rows) > 6 else 2, cell_w=400, cell_h=340)
            out[f"{fid}:{ei}"] = dict(
                fid=fid,
                edgeIndex=ei,
                eligible_for_facade=eligible,
                length_m=round(w.length, 2),
                height_m=round(w.height_m, 2),
                facing_deg=round(w.facing_deg, 1),
                normal=[round(w.nx, 4), round(w.nz, 4)],
                midpoint=[round(mx, 2), round(mz, 2)],
                road=w.road_name or None,
                isStreetFront=w.is_street_front,
                archetype=w.archetype,
                pipeline_tier=tier,
                manifest_entry=(
                    {k: mby[key].get(k) for k in ("stationId", "captureDate", "score", "pxPerM", "pixels", "atlasIndex", "qaStats")}
                    if key in mby else None
                ),
                shot17_visibility=vis17,
                shot09_visibility=vis09,
                shot18_visibility=vis18,
                candidate_count=len(cands),
                pipeline_candidates=sum(1 for c in cands if c.get("is_pipeline_candidate")),
                passes_raw_count=sum(1 for c in cands if c.get("passes_raw_gate")),
                passes_post_count=sum(1 for c in cands if c.get("passes_post_gate")),
                candidates=cands,
                contact_sheet=str(sheet_path),
            )
        return out

    deep_51578 = audit_building_edges(
        "bld_01578", None, 65.0, "deep",
        extra_stations=["09016300011604121221082125H"],
    )
    print("[deep] bld_01578 edges:", {k: (v['candidate_count'], v['passes_post_count'], bool(v['shot17_visibility'])) for k, v in deep_51578.items()}, flush=True)

    # ------------------------------------------------------------------ #
    # 4. Deep audit: bld_01585 all edges + sub-window tests for e0/e1/e3
    # ------------------------------------------------------------------ #
    deep_51585 = audit_building_edges("bld_01585", None, 65.0, "deep")
    window_tests_51585: list[dict[str, Any]] = []
    for ei in (0, 1, 3):
        key = ("bld_01585", ei)
        w = edges[key]
        de = deep_51585.get(f"bld_01585:{ei}")
        if not de:
            continue
        for c in de["candidates"]:
            if not c.get("is_pipeline_candidate") and not c.get("facing_ok"):
                continue
            st = next((s for s in pool if s.sid == c["stationId"]), None)
            if st is None:
                continue
            pano = np.asarray(Image.open(PANOS_DIR / f"{st.sid}.jpg").convert("RGB"), dtype=np.float32)
            tests = [
                ("full", 0.0, 1.0, 0.0, w.height_m),
                ("upper_65pct", 0.0, 1.0, w.height_m * 0.35, w.height_m),
                ("upper_50pct", 0.0, 1.0, w.height_m * 0.50, w.height_m),
                ("upper_40pct", 0.0, 1.0, w.height_m * 0.60, w.height_m),
            ]
            for name, s0, s1, y0, y1 in tests:
                p = CROPS_DIR / "windows" / f"bld_01585_e{ei}_{c['stationId']}_{name}.png"
                _, wm = render_visual_crop(w, st, p, s0=s0, s1=s1, y0=y0, y1=y1, pano=pano)
                window_tests_51585.append(
                    dict(
                        wall=f"bld_01585:{ei}",
                        stationId=c["stationId"],
                        test=name,
                        s_window=[s0, s1],
                        y_window=[round(y0, 2), round(y1, 2)],
                        crop_png=str(p),
                        **wm,
                    )
                )
    # Sheet for bld_01585 window tests
    rows: list[tuple[str, Image.Image]] = []
    for wt in window_tests_51585:
        if wt["stationId"] in ("09016300011604121221094635H", "09016300011604121221108555H", "09016300011604121221122275H", "09016300011604121221026315H", "09016300011604121221068965H", "09016300011604121221053755H") and wt["test"] in ("full", "upper_50pct"):
            rows.append((f"{wt['wall']} {wt['stationId'][-10:]} {wt['test']}", Image.open(wt["crop_png"])))
    make_sheet(rows, CROPS_DIR / "windows" / "sheet_bld_01585_windows.jpg", cols=3, cell_w=400, cell_h=300)
    print(f"[deep] bld_01585 window tests={len(window_tests_51585)}", flush=True)

    # ------------------------------------------------------------------ #
    # 5. Deep audit: bld_01587:1 base extension / horizontal inset tests
    # ------------------------------------------------------------------ #
    deep_51587 = audit_building_edges("bld_01587", [0, 1], 65.0, "deep")
    window_tests_51587: list[dict[str, Any]] = []
    w = edges[("bld_01587", 1)]
    all_cands = deep_51587.get("bld_01587:1", {}).get("candidates", [])
    for c in all_cands:
        st = next((s for s in pool if s.sid == c["stationId"]), None)
        if st is None:
            continue
        pano = np.asarray(Image.open(PANOS_DIR / f"{st.sid}.jpg").convert("RGB"), dtype=np.float32)
        tests = [
            ("exact", 0.0, 1.0, 0.0, w.height_m),
            ("y_min_-0.20", 0.0, 1.0, -0.20, w.height_m),
            ("y_min_-0.35", 0.0, 1.0, -0.35, w.height_m),
            ("y_min_-0.50", 0.0, 1.0, -0.50, w.height_m),
            ("left_inset_4pct", 0.04, 1.0, 0.0, w.height_m),
            ("left_inset_6pct", 0.06, 1.0, 0.0, w.height_m),
            ("left_inset_8pct", 0.08, 1.0, 0.0, w.height_m),
            ("left_inset_4pct_y-0.35", 0.04, 1.0, -0.35, w.height_m),
            ("left_inset_6pct_y-0.35", 0.06, 1.0, -0.35, w.height_m),
            ("y_min_-0.35_top_trim", 0.0, 1.0, -0.35, w.height_m - 0.10),
        ]
        for name, s0, s1, y0, y1 in tests:
            p = CROPS_DIR / "windows" / f"bld_01587_e1_{c['stationId']}_{name}.png"
            _, wm = render_visual_crop(w, st, p, s0=s0, s1=s1, y0=y0, y1=y1, pano=pano)
            window_tests_51587.append(
                dict(
                    wall="bld_01587:1",
                    stationId=c["stationId"],
                    test=name,
                    s_window=[s0, s1],
                    y_window=[round(y0, 2), round(y1, 2)],
                    crop_png=str(p),
                    **wm,
                )
            )
    rows = []
    for wt in window_tests_51587:
        if wt["stationId"] == "09016300011604121221026315H":
            rows.append((f"01587:1 {wt['test']}", Image.open(wt["crop_png"])))
    make_sheet(rows, CROPS_DIR / "windows" / "sheet_bld_01587_e1_windows.jpg", cols=3, cell_w=420, cell_h=320)
    # also sheet alternates
    rows = [(f"{c['stationId']} d={c['distance_m']} cos={c['cos_incidence']}", Image.open(c["crop_png"])) for c in all_cands]
    make_sheet(rows, CROPS_DIR / "windows" / "sheet_bld_01587_e1_stations.jpg", cols=2, cell_w=420, cell_h=320)
    print(f"[deep] bld_01587:1 window tests={len(window_tests_51587)} alt stations={len(all_cands)}", flush=True)

    # ------------------------------------------------------------------ #
    # 6. Deep audit: bld_01616 all edges within 80 m + Shot 09 corridor
    # ------------------------------------------------------------------ #
    deep_51616 = audit_building_edges("bld_01616", None, 80.0, "deep")
    # Highlight W9 replacement candidate 20257355H + window tests on e3
    window_tests_51616: list[dict[str, Any]] = []
    w1616 = edges[("bld_01616", 3)]
    for sid in ("09016300011604121220240035H", "09016300011604121220257355H", "09016300011604121220271765H", "09016300011604121220224925H"):
        st = next((s for s in pool if s.sid == sid), None)
        if st is None:
            continue
        pano = np.asarray(Image.open(PANOS_DIR / f"{st.sid}.jpg").convert("RGB"), dtype=np.float32)
        tests = [
            ("exact", 0.0, 1.0, 0.0, w1616.height_m),
            ("right_55pct", 0.45, 1.0, 0.0, w1616.height_m),
            ("right_45pct", 0.55, 1.0, 0.0, w1616.height_m),
            ("lower_65pct", 0.0, 1.0, 0.0, w1616.height_m * 0.65),
            ("lower_60pct_right_55pct", 0.45, 1.0, 0.0, w1616.height_m * 0.60),
            ("lower_50pct", 0.0, 1.0, 0.0, w1616.height_m * 0.50),
            ("mid_storefront_band", 0.0, 1.0, w1616.height_m * 0.18, w1616.height_m * 0.55),
            ("right_55pct_mid_band", 0.45, 1.0, w1616.height_m * 0.18, w1616.height_m * 0.55),
        ]
        for name, s0, s1, y0, y1 in tests:
            p = CROPS_DIR / "windows" / f"bld_01616_e3_{sid}_{name}.png"
            _, wm = render_visual_crop(w1616, st, p, s0=s0, s1=s1, y0=y0, y1=y1, pano=pano)
            window_tests_51616.append(
                dict(
                    wall="bld_01616:3",
                    stationId=sid,
                    test=name,
                    s_window=[s0, s1],
                    y_window=[round(y0, 2), round(y1, 2)],
                    crop_png=str(p),
                    **wm,
                )
            )
    rows = []
    for wt in window_tests_51616:
        if wt["stationId"] in ("09016300011604121220257355H", "09016300011604121220240035H") and wt["test"] in ("exact", "right_55pct", "lower_60pct_right_55pct", "right_55pct_mid_band", "mid_storefront_band"):
            rows.append((f"{wt['stationId'][-10:]} {wt['test']}", Image.open(wt["crop_png"])))
    make_sheet(rows, CROPS_DIR / "windows" / "sheet_bld_01616_windows.jpg", cols=3, cell_w=360, cell_h=440)
    print(
        f"[deep] bld_01616 edges="
        f"{ {k: (v['candidate_count'], v['passes_post_count'], bool(v['shot09_visibility'])) for k, v in deep_51616.items()} } "
        f"windows={len(window_tests_51616)}",
        flush=True,
    )

    # ------------------------------------------------------------------ #
    # 7. Shot 09 adjacent camera-facing buildings audit
    # ------------------------------------------------------------------ #
    adjacent_audit: dict[str, Any] = {}
    for fid in SHOT09_ADJACENT_FIDS:
        fid_edges = sorted(i for (f, i) in edges if f == fid)
        fid_out: dict[str, Any] = {}
        for ei in fid_edges:
            key = (fid, ei)
            w = edges[key]
            vis09 = shot_visible["09"].get(key)
            me = mby.get(key)
            facing_dot_cam = None
            if poses["09"]:
                mx, mz = (w.ax + w.bx) * 0.5, (w.az + w.bz) * 0.5
                pos = poses["09"]["pos"]
                facing_dot_cam = round((pos[0] - mx) * w.nx + (pos[2] - mz) * w.nz, 2)
            rec: dict[str, Any] = dict(
                fid=fid,
                edgeIndex=ei,
                eligible_for_facade=w.length >= B.MIN_WALL_LEN,
                length_m=round(w.length, 2),
                height_m=round(w.height_m, 2),
                facing_deg=round(w.facing_deg, 1),
                normal=[round(w.nx, 4), round(w.nz, 4)],
                road=w.road_name or None,
                isStreetFront=w.is_street_front,
                shot09_visibility=vis09,
                camera_facing_dot=facing_dot_cam,
                in_manifest=me is not None,
                manifest_entry=(
                    {k: me.get(k) for k in ("stationId", "captureDate", "score", "pxPerM", "pixels", "atlasIndex", "qaStats")}
                    if me else None
                ),
            )
            if vis09 and me is None and w.length >= B.MIN_WALL_LEN:
                # Audit candidates for visible non-manifest edges.
                wdir = CROPS_DIR / "adjacent" / f"{fid}_e{ei}"
                wdir.mkdir(parents=True, exist_ok=True)
                cands = []
                for st in pool:
                    r = eval_pipeline_candidate(w, st, B.wall_tier(w), polys, fids, tree, max_dist=80.0)
                    if r is None:
                        continue
                    rgb = r.pop("_rgb")
                    im = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)).transpose(Image.FLIP_LEFT_RIGHT)
                    p = wdir / f"{st.sid}.png"
                    im.save(p, "PNG")
                    r["crop_png"] = str(p)
                    cands.append(r)
                cands.sort(key=lambda r: (not r["passes_post_gate"], -r["score"], -r["raw_stats"]["sharp"]))
                passing = [c for c in cands if c["passes_post_gate"]]
                rec["candidate_count"] = len(cands)
                rec["passing_post_candidates"] = passing[:8]
                rec["top_candidates"] = cands[:8]
                rec["contact_sheet"] = str(CROPS_DIR / "adjacent" / f"sheet_{fid}_e{ei}.jpg")
                rows = [
                    (f"{c['stationId']} sc={c['score']} raw={'Y' if c['passes_raw_gate'] else 'N'} post={'Y' if c['passes_post_gate'] else 'N'}", Image.open(c["crop_png"]))
                    for c in cands[:12]
                ]
                make_sheet(rows, Path(rec["contact_sheet"]), cols=3, cell_w=380, cell_h=300)
            fid_out[f"{fid}:{ei}"] = rec
        adjacent_audit[fid] = fid_out

    # ------------------------------------------------------------------ #
    # 8. Other camera-visible non-manifest edges in Shots 09, 17, 18
    #    (hero-visible walls potentially left unpacked)
    # ------------------------------------------------------------------ #
    visible_nonmanifest: dict[str, Any] = {}
    for sk in ("09", "17", "18"):
        for key, vis in sorted(shot_visible[sk].items()):
            w = edges[key]
            if key in mby or w.length < B.MIN_WALL_LEN:
                continue
            # include requested adjacent fids result above as reference; still audit all visible non-manifest edges.
            wdir = CROPS_DIR / "visible_nonmanifest" / f"{key[0]}_e{key[1]}"
            wdir.mkdir(parents=True, exist_ok=True)
            tier = B.wall_tier(w)
            cands = []
            for st in pool:
                r = eval_pipeline_candidate(w, st, tier, polys, fids, tree, max_dist=80.0)
                if r is None:
                    continue
                rgb = r.pop("_rgb")
                im = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)).transpose(Image.FLIP_LEFT_RIGHT)
                p = wdir / f"{st.sid}.png"
                im.save(p, "PNG")
                r["crop_png"] = str(p)
                cands.append(r)
            cands.sort(key=lambda r: (not r["passes_post_gate"], -r["score"], -r["raw_stats"]["sharp"]))
            passing = [c for c in cands if c["passes_post_gate"]]
            sheet_path = CROPS_DIR / "visible_nonmanifest" / f"sheet_{key[0]}_e{key[1]}.jpg"
            rows = [
                (f"{c['stationId']} sc={c['score']} raw={'Y' if c['passes_raw_gate'] else 'N'} post={'Y' if c['passes_post_gate'] else 'N'}", Image.open(c["crop_png"]))
                for c in cands[:12]
            ]
            make_sheet(rows, sheet_path, cols=3, cell_w=360, cell_h=280)
            visible_nonmanifest[f"{sk}:{key[0]}:{key[1]}"] = dict(
                shot=sk,
                fid=key[0],
                edgeIndex=key[1],
                length_m=round(w.length, 2),
                height_m=round(w.height_m, 2),
                road=w.road_name or None,
                isStreetFront=w.is_street_front,
                pipeline_tier=tier,
                visibility=vis,
                candidate_count=len(cands),
                passing_post_count=len(passing),
                top_passing_candidates=passing[:6],
                top_candidates=cands[:6],
                contact_sheet=str(sheet_path),
            )
    print(f"[visible-nonmanifest] audited {len(visible_nonmanifest)} edges", flush=True)

    # ------------------------------------------------------------------ #
    # 9. Write structured report
    # ------------------------------------------------------------------ #
    manifest_summary = dict(
        entries=len(entries),
        atlases=len(manifest.get("atlases", [])),
        visible_manifest_walls_by_shot={
            sk: sum(1 for key in shot_visible[sk] if key in mby) for sk in SHOT_ORDER
        },
        wave4_build_report={
            k: build_report.get(k)
            for k in (
                "accepted_facades", "packed_facades", "unpacked_accepted", "packed_dropped",
                "candidate_walls", "dims_rejected", "denylist_banned_walls",
                "pinned_station_overrides", "pinned_candidates_present",
            )
        },
    )

    def eval_specific_station(key: tuple[str, int], sid: str) -> dict[str, Any] | None:
        st = next((s for s in pool if s.sid == sid), None)
        if st is None or key not in edges:
            return None
        r = eval_pipeline_candidate(edges[key], st, B.wall_tier(edges[key]), polys, fids, tree, max_dist=80.0)
        if r is not None:
            r.pop("_rgb", None)
        return r

    restoration_candidates: list[dict[str, Any]] = []
    for key, current_sid, wave4_sid, label, note in [
        (
            ("bld_01557", 1), "09016300011604121221122275H", "09016300011604121221135585H",
            "晨光文具",
            "Current shipped 21122275H crop is crisp but lower sharpness (raw sharp 19.3 vs 25.0; post nsharp 31.1 vs 41.6) and has parked cars across the lower shopfront; Wave-4 station 21135585H is sharper/cleaner framed storefront with score 0.947 vs 0.848. Wave4 station is rejected only by the current tarp_canopy detector false-positive; if W9 allows an explicit override, RESTORE 21135585H; otherwise keep current 21122275H (still crisp & protected).",
        ),
        (
            ("bld_01605", 0), "09016300011604121220315145H", "09016300011604121220329965H",
            "bld_01605 e0",
            "Current shipped 20315145H shows Xtep storefront with a baked tree trunk crossing the sign centre (score 0.898); Wave-4 station 20329965H (score 0.943, post nsharp 40.8) shows building wall + poster with no tree trunk. Wave-4 station rejected only by tarp_canopy false-positive; optional RESTORE 20329965H if detector override allowed, else keep current (still crisp at 39.4 px/m, visible far small sliver in Shot 09).",
        ),
    ]:
        restoration_candidates.append(
            dict(
                wall=f"{key[0]}:{key[1]}",
                label=label,
                current_manifest_station_id=current_sid,
                wave4_station_id=wave4_sid,
                current_metrics=eval_specific_station(key, current_sid),
                wave4_station_metrics=eval_specific_station(key, wave4_sid),
                recommendation="RESTORE_WAVE4_STATION_IF_TARP_FALSE_POSITIVE_OVERRIDDEN",
                visual_and_metric_note=note,
            )
        )

    e0_51578 = deep_51578.get("bld_01578:0", {})
    e3_51578 = deep_51578.get("bld_01578:3", {})
    e1_51585 = deep_51585.get("bld_01585:1", {})
    e3_51585 = deep_51585.get("bld_01585:3", {})
    e1_51587 = deep_51587.get("bld_01587:1", {})
    e3_51616 = deep_51616.get("bld_01616:3", {})
    e0_51616 = deep_51616.get("bld_01616:0", {})

    zhengzong_entry = None
    for tile in wave4_tile_audit.get("tiles", []) or []:
        if isinstance(tile, dict) and tile.get("index") == 191:
            zhengzong_entry = dict(tile_index=191, fid=tile.get("fid"), edgeIndex=tile.get("edgeIndex"))
            break

    findings: dict[str, Any] = {
        "bld_01578": {
            "status": "NO_CLEAN_STATION_REMAIN_PROCEDURAL",
            "shot17_visible_edges": ["bld_01578:0", "bld_01578:3"],
            "shot17_visibility": {
                "bld_01578:0": e0_51578.get("shot17_visibility"),
                "bld_01578:3": e3_51578.get("shot17_visibility"),
            },
            "camera_facing_edges": [
                {
                    "edge": "bld_01578:0",
                    "role": "MAIN camera-facing west face (16.92 m x 3.2 m, eligible, faces Shot-17 camera)",
                    "candidate_count": e0_51578.get("candidate_count"),
                    "raw_pass": e0_51578.get("passes_raw_count"),
                    "post_pass": e0_51578.get("passes_post_count"),
                    "verdict": "NO_CLEAN_FACADE",
                    "visual_evidence": [
                        "21040245H: market tent/red canopy + striped tarp dominates strip (score 0.649, tarp flag, fails score).",
                        "21026315H: close-up of red/wooden shop signs + tree/board clutter, raw sharp 6.6 / post nsharp 9.2 (fails nsharp); not a storefront.",
                        "21053755H: dark foreground blur/doorway (raw sharp 2.4, raw gate fail).",
                        "21013105H: blurred/dark oblique strip (raw sharp 2.9, raw gate fail).",
                        "Extra 21082125H view is back-facing for e0 (cos -0.70) — the clean 鸿丰羊汤馆 pano does NOT contain e0 frontage.",
                    ],
                },
                {
                    "edge": "bld_01578:3",
                    "role": "camera-facing south side face (4.24 m x 3.2 m) — SUB-MIN length (<4.5 m, not eligible for facade rendering)",
                    "candidate_count": e3_51578.get("candidate_count"),
                    "raw_pass": e3_51578.get("passes_raw_count"),
                    "post_pass": e3_51578.get("passes_post_count"),
                    "verdict": "NUMERIC_PASS_BUT_NOT_A_STOREFRONT",
                    "visual_evidence": [
                        "21068965H (score 0.911, post nsharp 39.2): red 停车 pillar/sign + potted shrub + dark doorway — not a clean storefront/facade.",
                        "21082125H (score 0.665): blue roller shutter + passing person/street clutter — not a clean storefront.",
                        "21040245H / 21026315H / 21094635H / 21108555H / 21013105H: tarp, score fail, blur or oblique — unusable.",
                    ],
                },
            ],
            "all_edges_summary": {
                k: dict(
                    eligible=v.get("eligible_for_facade"),
                    length_m=v.get("length_m"),
                    candidates=v.get("candidate_count"),
                    raw_pass=v.get("passes_raw_count"),
                    post_pass=v.get("passes_post_count"),
                    shot17_visible=bool(v.get("shot17_visibility")),
                )
                for k, v in deep_51578.items()
            },
            "qa5_clean_pano_hypothesis": "FALSE — 21082125H pano used for bld_01585 e2 is behind bld_01578 e0 (cos -0.70) and cannot paint visible west face; e2/e3 views show parking signage/shutter/person, not a storefront.",
            "action": "Do NOT pin or promote bld_01578. Keep bld_01578:0 denylisted and fix Shot 17 P1-A procedurally in buildingBuilder (ground-floor door/window/shutter/shadow band + shop interior on visible west/south faces).",
        },
        "bld_01585": {
            "status": "e2_PROTECTED_e0_e1_e3_STAY_DENYLISTED",
            "protected_e2": {
                "key": "bld_01585:2",
                "stationSid": mby.get(("bld_01585", 2), {}).get("stationId"),
                "pxPerM": mby.get(("bld_01585", 2), {}).get("pxPerM"),
                "score": mby.get(("bld_01585", 2), {}).get("score"),
                "visual": "CLEAN 鸿丰羊汤馆 / 老北京炸酱面 storefront — keep 100% PROTECTED.",
            },
            "edges": {
                "e0": {
                    "candidate_count": deep_51585.get("bld_01585:0", {}).get("candidate_count"),
                    "post_pass": deep_51585.get("bld_01585:0", {}).get("passes_post_count"),
                    "verdict": "STAY_PROCEDURAL",
                    "reason": "Wall faces north-west away from street; 0 facing cached stations within 65 m.",
                },
                "e1": {
                    "candidate_count": e1_51585.get("candidate_count"),
                    "post_pass": e1_51585.get("passes_post_count"),
                    "verdict": "STAY_DENYLISTED",
                    "reason": "3 facing stations inspected: 21094635H orange 汤 sign + black car lower half; 21108555H cluttered shop interior (orange tank/blue crates); 21122275H blue truck fills frame; upper_50pct sub-windows show only sign/roof fragments, no full clean storefront; 0 post-gate passes.",
                },
                "e3": {
                    "candidate_count": e3_51585.get("candidate_count"),
                    "post_pass": e3_51585.get("passes_post_count"),
                    "verdict": "STAY_DENYLISTED",
                    "reason": "Candidates 21026315H = yellow signboard + two market tents (post nsharp 13.7 fail); 21053755H = blue tarp/tree trunk/dark interior; 21040245H = dark shutter; 21068965H = blurry sign; upper_50pct sub-windows show sign top + tent tops, no clean storefront; 0 post-gate passes.",
                },
            },
            "sub_window_tests": window_tests_51585,
            "action": "Keep bld_01585:2 protected/pinned (09016300011604121221082125H, 44.0 px/m). Keep bld_01585 e0/e1/e3 denylisted; Mgr-4 procedural shopfront remains correct for Shot 17 visible faces.",
        },
        "bld_01587_e1": {
            "status": "KEEP_CURRENT_PROTECTED_NO_SAFE_TRIM_OR_ALTERNATE",
            "current_manifest": dict(
                stationSid=mby.get(("bld_01587", 1), {}).get("stationId"),
                pxPerM=mby.get(("bld_01587", 1), {}).get("pxPerM"),
                score=mby.get(("bld_01587", 1), {}).get("score"),
                pixels=mby.get(("bld_01587", 1), {}).get("pixels"),
            ),
            "alternate_stations": [
                dict(
                    stationId=c["stationId"],
                    distance_m=c.get("distance_m"),
                    cos_incidence=c.get("cos_incidence"),
                    score=c.get("score"),
                    post_nsharp=c.get("post_stats", {}).get("nsharp"),
                    passes_post_gate=c.get("passes_post_gate"),
                    post_gate_reason=c.get("post_gate_reason"),
                )
                for c in e1_51587.get("candidates", [])
            ],
            "vertical_base_extension": "y_min=-0.20/-0.35/-0.50 (aspect-safe scaled crops) does NOT reveal 4th glyph 承 — it is cut in source pano/wall base; extension adds dark ground/storefront base only; no clean 4-glyph 洛阳轴承 read and clutter risk.",
            "horizontal_inset": "Left dark band cannot be removed by s0/s1 trims without cutting the blue 6212733 sign digits / narrowing width and changing composition; s1=0.96..0.84 cuts sign text; no aspect-neutral cleaner crop.",
            "visual_verdict": "Current 21026315H (43.97 px/m, score 0.782, post nsharp 27.1) remains only candidate passing post-harmony gates and clearly reads 洛阳轴承 (3 of 4 glyphs; 承 clipped at base) + 6212733; keep crisp crop untouched.",
            "action": "KEEP 09016300011604121221026315H protected; do NOT switch to 21013105H (soft post nsharp 16.5 fail), 20597385H (blur) or 21040245H (dark); no trim extension recommended.",
        },
        "bld_01616": {
            "status": "KEEP_DENYLIST_NO_TRUNK_FREE_VIEW_OR_WINDOW",
            "shot09_visible_edges": ["bld_01616:0", "bld_01616:3"],
            "edge_e3_7.41m_street_front": {
                "eligible": True,
                "candidate_count_within_80m": e3_51616.get("candidate_count"),
                "raw_pass": e3_51616.get("passes_raw_count"),
                "post_pass": e3_51616.get("passes_post_count"),
                "post_passing_stations": [
                    dict(
                        stationId=c["stationId"],
                        score=c.get("score"),
                        raw_sharp=c.get("raw_stats", {}).get("sharp"),
                        foliage=c.get("raw_stats", {}).get("foliage"),
                        post_nsharp=c.get("post_stats", {}).get("nsharp"),
                        crop_png=c.get("crop_png"),
                    )
                    for c in e3_51616.get("candidates", [])
                    if c.get("passes_post_gate")
                ],
                "visual_verdict": "Every station within 80 m bakes the sidewalk spring tree trunk/branches across yellow 过桥米线 and/or red 炸鸡王 signs (20240035H: pale trunk crosses 过桥米线 + base bikes/pink figure; 20257355H: heavy foliage 0.251 + left trunk; 20271765H foliage 0.313; 20224925H branches/clutter). No genuinely trunk-free crisp storefront.",
                "window_tests_verdict": "Vertical/horizontal sub-windows (right 55/45/38/32/18%, lower bands, mid storefront band, combined) all still show trunk/branch crossing signs or vehicle/adjacent-shop/dark interior; no clean trunk-free window satisfies aspect/storefront requirements. Keep DENYLIST.",
            },
            "edge_e0_4.22m_side_wall": {
                "eligible": False,
                "length_m": 4.22,
                "candidate_count_within_80m": e0_51616.get("candidate_count"),
                "post_pass": e0_51616.get("passes_post_count"),
                "note": "Side wall (west-facing) visible left foreground in Shot 09; 3 numeric post-pass candidates (20210605H, 20192185H, 20178475H) but visual content is giant yellow/red billboard ('天海广告'/打击违法 banner) + partial shop row + blue van/tree, not a clean full storefront, and length 4.22 < MIN_WALL_LEN 4.5. Not recommended as replacement for 炸鸡王 wall.",
            },
            "wave4_tile_audit_clarification": {
                "w9_visual_assessment": (
                    wave4_tile_audit.get("station_replacement_audit", {}).get("shot_occlusion_audit", [{}])[0].get("visual_assessment")
                    if wave4_tile_audit.get("station_replacement_audit", {}).get("shot_occlusion_audit") else None
                ),
                "qa8_zhengzongfengwei_misattribution": dict(
                    qa8_claim="QA-8 P1-lite-1 says shot_occlusion_audit records a clean replacement candidate for bld_01616:3 ('正宗风味...')",
                    actual_location="'Sharp storefront signage and facade (正宗风味...) ... car intrudes only at lower-left edge' belongs to tile 191 replacement candidate station 09016300011603291236320905H (not bld_01616)",
                    tile191_info=zhengzong_entry,
                    conclusion="QA-8 misread the 正宗风味 note. bld_01616:3 replacement candidate is 20257355H with heavy foliage (0.251) and W9's own visual_assessment recommended_station_id=null; keep bld_01616:3 DENYLISTED so Mgr-4 procedural storefront renders.",
                ),
            },
            "action": "Keep bld_01616:3 DENYLISTED; no clean oblique station or window exists. Procedural mullioned storefront + crisp signage remains correct for Shot 09 left foreground. Do not re-introduce baked trunk.",
        },
        "bld_01645": {
            "status": "e0_KEEP_PROTECTED_e1_SAFE_DENYLIST_e3_VISIBLE_TINY_SLIVER",
            "e0": {
                "visible_shot09": bool(adjacent_audit.get("bld_01645", {}).get("bld_01645:0", {}).get("shot09_visibility")),
                "bbox_px": (adjacent_audit.get("bld_01645", {}).get("bld_01645:0", {}).get("shot09_visibility") or {}).get("bbox_px"),
                "verdict": "KEEP_PROTECTED — manifest 09016300011604121220315145H, 31.42 px/m, score 0.921, clean storefront row visible in Shot 09.",
            },
            "e1": {
                "visible_shot09": bool(adjacent_audit.get("bld_01645", {}).get("bld_01645:1", {}).get("shot09_visibility")),
                "camera_facing_dot": adjacent_audit.get("bld_01645", {}).get("bld_01645:1", {}).get("camera_facing_dot"),
                "verdict": "SAFE_TO_DENYLIST — faces east (normal 1.0,0.03), camera is west => back-facing (camera dot -90.11), NOT visible in Shot 09; tile 156 tree/pole/3-wheeler crop out-of-frame.",
            },
            "e3": {
                "visible_shot09": bool(adjacent_audit.get("bld_01645", {}).get("bld_01645:3", {}).get("shot09_visibility")),
                "camera_facing_dot": adjacent_audit.get("bld_01645", {}).get("bld_01645:3", {}).get("camera_facing_dot"),
                "bbox_px": (adjacent_audit.get("bld_01645", {}).get("bld_01645:3", {}).get("shot09_visibility") or {}).get("bbox_px"),
                "visible_samples": (adjacent_audit.get("bld_01645", {}).get("bld_01645:3", {}).get("shot09_visibility") or {}).get("visible_samples"),
                "verdict": "NOT strictly out-of-frame — geometrically inside Shot 09 frustum/footprint LOS (camera dot +62.61, bbox ~[812.7,283.0,837.1,362.5]) but only narrow far-right sliver mostly hidden behind 3D street tree; QA-5 P1-B 'out-of-frame' imprecise. Denylist visual risk LOW (tiny/partly tree-covered), but currently rendered; keep e0 untouched if e3 removed.",
            },
            "action": "Keep bld_01645:0 protected. bld_01645:1 safe to denylist (back-facing, not visible in Shot 09). bld_01645:3 tiny visible sliver behind foreground tree; safe/low-risk to denylist only if zero tree-heavy tiles required, keeping e0.",
        },
        "protected_walls_station_drift": {
            "bld_01557:1": "Current manifest station 09016300011604121221122275H (M&G 晨光文具 crisp; score 0.848) differs from Wave-4 pin 09016300011604121221135585H (score 0.947, raw sharp 25.0 vs 19.3). Old pin rejected only by tarp_canopy false-positive; optional restore if override.",
            "bld_01605:0": "Current manifest station 09016300011604121220315145H (Xtep with baked tree trunk; score 0.898) differs from Wave-4 pin 09016300011604121220329965H (score 0.943, poster wall no tree). Old pin rejected only by tarp_canopy false-positive; optional restore if override.",
            "note": "Both current crops are crisp and protected; all 20 Wave-4 protected keys remain present in 229-entry manifest.",
        },
        "protected_crisp_walls_summary": [
            dict(
                key=f"{p['fid']}:{p['edgeIndex']}",
                fid=p["fid"],
                edgeIndex=p["edgeIndex"],
                stationSid=p["stationSid"],
                pxPerM=p["pxPerM"],
                score=p["score"],
                shots_visible=p["shots_visible"],
                label=p.get("label"),
            )
            for p in protected_walls
        ],
        "hero_visible_unpacked_recovery_check": {
            "audited_shots": ["09", "17", "18"],
            "visible_nonmanifest_edges_audited": len(visible_nonmanifest),
            "clean_hero_wall_left_in_unpacked_accepted_31": False,
            "full_pipeline_passing_visible_nonmanifest": [
                dict(
                    edge=k,
                    fid=v["fid"],
                    edgeIndex=v["edgeIndex"],
                    tier=v["pipeline_tier"],
                    post_pass=v["passing_post_count"],
                    bbox_px=v["visibility"]["bbox_px"],
                    top_station=v["top_candidates"][0]["stationId"] if v["top_candidates"] else None,
                    note="See other_visible_nonmanifest_edges; bld_01663:0 fails non-street ppm floor 18.56<20 and is bus-shelter/cars; bld_01616:3 / bld_01587:0 visually occluded/tarp; bld_01616:0 sub-min length billboard side wall; all others fail post gates.",
                )
                for k, v in visible_nonmanifest.items()
                if v["passing_post_count"] > 0
            ],
            "conclusion": "No clean hero-visible wall was left unpacked in Wave-4 unpacked_accepted=31. All camera-visible non-manifest edges in Shots 09/17/18 evaluated; only numerically post-passing ones are visually unusable (bld_01616:3 tree, bld_01587:0 tarp), below non-street px/m floor (bld_01663:0 18.56<20 bus shelter+cars), or sub-MIN_WALL_LEN billboard side wall (bld_01616:0).",
        },
    }

    report = dict(
        generated_at=datetime.now(timezone.utc).isoformat(),
        worker="W1-Wave5-Subtask-5A-1-HeroStorefront-Frustum-And-CleanCapture-Recovery",
        repo_root=str(REPO_ROOT),
        inputs=dict(
            freshness_latest=str(FRESH_LATEST_PATH),
            freshness_sdata_dir=str(FRESH_SDATA_DIR),
            panos_dir=str(PANOS_DIR),
            manifest=str(MANIFEST_PATH),
            denylist=str(DENYLIST_PATH),
            qa_reports=["/tmp/qa-wave4-slot-5.md", "/tmp/qa-wave4-slot-8.md"],
            wave4_hero_audit=str(WAVE4_HERO_AUDIT_PATH),
            wave4_tile_audit=str(WAVE4_TILE_AUDIT_PATH),
            build_report=str(BUILD_REPORT_PATH),
        ),
        audit_method=dict(
            camera_poses="Shots 09/17 ride first-person eye height 1.52 m, pitch 0, VFOV 72°, aspect 16:9; Shot 18 free pos/lookAt; Shot 04/19 same as Wave-4",
            visible_rule="camera on outward-normal side; >=1 unoccluded footprint-LOS sample inside 104.4°x72° frustum within 120 m",
            raycast="build_facade_atlases.raycast_wall unchanged; scratch window tests reuse identical theta/image_yaw/u/v math with only s/y sampling window changed",
            crops="rectified crops saved horizontally flipped for human legibility only; atlas storage stays viewer-mirrored (do not alter coupled double-flip contract)",
            freshness="all candidate stations from cached newest-epoch 2016 / 2021 pools; AGENTS.md §2 max TimeLine enforced (1272 cached panos, 0 timeline violations)",
        ),
        cache_state=dict(
            total_panos=len(pano_paths),
            valid_4096x2048=len(valid_pano_sids),
            station_pool_size=len(pool),
            manifest_entries=len(entries),
        ),
        shots={sk: dict(file=SHOTS[sk]["file"], title=SHOTS[sk]["title"], camera=poses[sk]) for sk in SHOT_ORDER},
        shot_visible_walls={
            sk: [
                dict(
                    key=f"{key[0]}:{key[1]}",
                    fid=key[0],
                    edgeIndex=key[1],
                    in_manifest=key in mby,
                    manifest_station_id=mby[key].get("stationId") if key in mby else None,
                    **v,
                )
                for key, v in sorted(shot_visible[sk].items(), key=lambda kv: (kv[1]["min_dist_m"], kv[0]))
            ]
            for sk in SHOT_ORDER
        },
        manifest_summary=manifest_summary,
        protected_crisp_hero_walls=protected_walls,
        protected_station_pins={f"{p['fid']}:{p['edgeIndex']}": p['stationSid'] for p in protected_walls if p.get('stationSid')},
        restoration_candidates=restoration_candidates,
        protected_key_list=[f"{p['fid']}:{p['edgeIndex']}" for p in protected_walls],
        findings=findings,
        deep_audits={
            "bld_01578": deep_51578,
            "bld_01585": deep_51585,
            "bld_01587": deep_51587,
            "bld_01616": deep_51616,
        },
        window_tests={
            "bld_01585": window_tests_51585,
            "bld_01587_e1": window_tests_51587,
            "bld_01616_e3": window_tests_51616,
        },
        shot09_adjacent_buildings=adjacent_audit,
        shot09_adjacent_fids=SHOT09_ADJACENT_FIDS,
        other_visible_nonmanifest_edges=visible_nonmanifest,
        crops_dir=str(CROPS_DIR),
        summary=dict(
            protected_crisp_hero_wall_count=len(protected_walls),
            protected_keys=[f"{p['fid']}:{p['edgeIndex']}" for p in protected_walls],
            protected_wall_pins={f"{p['fid']}:{p['edgeIndex']}": p['stationSid'] for p in protected_walls if p.get('stationSid')},
            restoration_candidates=[r['wall'] for r in restoration_candidates],
            changed_since_wave4=[p["key"] for p in protected_walls if p["station_changed_since_wave4"]],
            manifest_entries=len(entries),
            unpacked_accepted=build_report.get("unpacked_accepted"),
            visible_manifest_walls_by_shot=manifest_summary["visible_manifest_walls_by_shot"],
            bld_01578_shot17_visible_edges=[k for k, v in deep_51578.items() if v["shot17_visibility"]],
            bld_01578_passing_post=[k for k, v in deep_51578.items() if v["passes_post_count"] > 0],
            bld_01616_shot09_visible_edges=[k for k, v in deep_51616.items() if v["shot09_visibility"]],
            bld_01616_passing_post=[k for k, v in deep_51616.items() if v["passes_post_count"] > 0],
            bld_01645_e0_visible_shot09=bool(adjacent_audit.get("bld_01645", {}).get("bld_01645:0", {}).get("shot09_visibility")),
            bld_01645_e1_visible_shot09=bool(adjacent_audit.get("bld_01645", {}).get("bld_01645:1", {}).get("shot09_visibility")),
            bld_01645_e3_visible_shot09=bool(adjacent_audit.get("bld_01645", {}).get("bld_01645:3", {}).get("shot09_visibility")),
            elapsed_s=round((datetime.now(timezone.utc) - t0).total_seconds(), 1),
        ),
    )
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[done] report -> {REPORT_PATH} ({report['summary']['elapsed_s']}s)", flush=True)
    print("\n=== Wave 5 5A-1 summary ===")
    print(
        f"manifest={len(entries)} protected={len(protected_walls)} "
        f"changed={report['summary']['changed_since_wave4']} unpacked_accepted={build_report.get('unpacked_accepted')}"
    )
    for sk in SHOT_ORDER:
        print(f"  Shot {sk}: visible manifest walls={manifest_summary['visible_manifest_walls_by_shot'][sk]}")
    print(f"  bld_01578 Shot17 visible edges: {report['summary']['bld_01578_shot17_visible_edges']}")
    print(f"  bld_01578 passing-post edges: {report['summary']['bld_01578_passing_post']}")
    print(f"  bld_01616 Shot09 visible edges: {report['summary']['bld_01616_shot09_visible_edges']}")
    print(f"  bld_01616 passing-post edges: {report['summary']['bld_01616_passing_post']}")
    print(
        f"  bld_01645 Shot09 visible: e0={report['summary']['bld_01645_e0_visible_shot09']} "
        f"e1={report['summary']['bld_01645_e1_visible_shot09']} e3={report['summary']['bld_01645_e3_visible_shot09']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
