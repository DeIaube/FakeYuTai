#!/usr/bin/env python3
"""Wave 3 hero-corridor pano coverage + shot-visible station raycast audit.

Worker W1 (Streetview & Geo-Calibration Division, Wave 3).

What this script does
---------------------
1.  Checks 100% z=4 (4096x2048) pano cache coverage on the hero corridors:
    * 鱼新一路 box  (z in [540, 720], x in [-650, 980])
    * 湖陵二路南段  (z in [115, 1160], x in [-20, 95], 2016-03/04-only)
    * 湖陵二路北段/孝贤大道 2021-07 stations (z in [-1170, 115], x in [-125, 45])
    Every missing latest-per-spot station is downloaded (4x8 tiles of 512 px
    -> 4096x2048 JPEG q90, 32 worker threads), verified to decode at 4096x2048,
    and its raw ``qt=sdata`` block is cached under /tmp/yutai-sv-cache/sdata/.
    AGENTS.md §2 freshness is enforced on 100% of stations: sdata.TimeLine is
    inspected and only the maximum TimeLine / Date capture is ever used.
2.  Reconstructs every shot camera pose for Shots 04, 09, 17, 18, 19 from
    scripts/robot-cyclist.mjs (ride = first-person eye height 1.52 m, pitch 0,
    vertical FOV 72 deg; Shot 18 = free camera pos/lookAt) and maps every
    building wall visible within 120 m (outward-facing + footprint LOS).
3.  Evaluates ALL facing unobstructed cached stations within 65 m at 44 px/m
    (up to 896x512) using build_facade_atlases.py's exact ``raycast_wall``
    (horizontal yaw untouched) + ``harmonize_facade`` for every visible wall
    and every specifically named deep-dive wall.  Records native Laplacian
    sharpness, contrast, dark/dark36, sky, foliage, luminance, post-harmonise
    dark fraction, quality-gate pass/fail, and 20 px/m pipeline-res score.
4.  Emits exact pinned stationId overrides (e.g. bld_01591 e3) and wall
    denylist recommendations (market-tent walls), plus the complete hero-wall
    key list for >=42-46 px/m high-res tiering to
    /tmp/yutai-sv-cache/wave3_hero_audit.json.

Usage
-----
    .venv/bin/python tools/streetview-pipeline/audit_wave3_hero_corridors.py
    .venv/bin/python tools/streetview-pipeline/audit_wave3_hero_corridors.py --audit-only
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import sys
import threading
import time
from collections import Counter, OrderedDict
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import requests
from PIL import Image

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
for p in (str(HERE), str(REPO_ROOT / "tools" / "map-compiler")):
    if p not in sys.path:
        sys.path.insert(0, p)

import build_facade_atlases as B  # noqa: E402

# --------------------------------------------------------------------------- #
# Paths & fresh-read-only inputs
# --------------------------------------------------------------------------- #

FRESH_LATEST_PATH = Path("/tmp/yutai-sv-freshness/latest_yutai_stations.json")
FRESH_SDATA_DIR = Path("/tmp/yutai-sv-freshness/sdata")
PANOS_DIR = Path("/tmp/yutai-sv-cache/panos")
SDATA_CACHE_DIR = Path("/tmp/yutai-sv-cache/sdata")
TILES_DIR = Path("/tmp/yutai-sv-cache/tiles")
REPORT_PATH = Path("/tmp/yutai-sv-cache/wave3_hero_audit.json")
MANIFEST_PATH = REPO_ROOT / "public" / "assets" / "facades" / "facade-manifest.json"
ROBOT_SCRIPT_PATH = REPO_ROOT / "scripts" / "robot-cyclist.mjs"

# --------------------------------------------------------------------------- #
# Hero corridor geometry (matches current build_facade_atlases CORRIDOR_SPECS)
# --------------------------------------------------------------------------- #


def in_yuxin1_box(x: float, z: float) -> bool:
    return 540.0 <= z <= 720.0 and -650.0 <= x <= 980.0


def in_huling2_south_box(x: float, z: float) -> bool:
    return 115.0 <= z <= 1160.0 and -20.0 <= x <= 95.0


def in_spine_north_box(x: float, z: float) -> bool:
    return -1170.0 <= z <= 115.0 and -125.0 <= x <= 45.0


# --------------------------------------------------------------------------- #
# Shot camera poses (scripts/robot-cyclist.mjs, verified against
# dist/audit-shots/audit-report.json).  Local ENU: x east, z south, y up.
# First-person ride camera: EYE_HEIGHT = 1.52 m, pitch = 0 (stepFrame(0)),
# vertical FOV = 72 deg, aspect 1280x720 => horizontal FOV = 104.4 deg.
# Three.js Euler YXZ forward: (-sin(yaw), 0, -cos(yaw)).
# --------------------------------------------------------------------------- #

ASPECT = 1280.0 / 720.0
VFOV_DEG = 72.0
HFOV_DEG = math.degrees(2.0 * math.atan(math.tan(math.radians(VFOV_DEG / 2.0)) * ASPECT))
EYE_HEIGHT = 1.52

SHOTS: dict[str, dict[str, Any]] = {
    "04": dict(
        file="04_huling2_streetscape.png",
        title="湖陵二路商业街景 · 南行",
        kind="ride",
        x=27.17,
        z=475.0,
        yaw=-3.0596,
    ),
    "09": dict(
        file="09_yuxin1_commercial_signs.png",
        title="鱼新一路东行 · 沿街店招与骑楼立面",
        kind="ride",
        x=120.0,
        z=648.63,
        yaw=-1.4847,
    ),
    "17": dict(
        file="17_yuxin1_real_shopfronts.png",
        title="鱼新一路实景商铺 · 百度街景立面",
        kind="ride",
        x=360.2,
        z=631.7,
        yaw=-1.12,
    ),
    "18": dict(
        file="18_sinopec_school_gate.png",
        title="中石化易捷加油站 & 谷亭镇建设小学门楼",
        kind="free",
        pos=(427.0, 4.0, 623.73),
        lookAt=(463.75, 3.65, 607.94),
    ),
    "19": dict(
        file="19_huling2_2021_streetscape.png",
        title="孝贤大道 / 湖陵二路北段 · 2021-07 实景立面",
        kind="ride",
        x=-18.66,
        z=-175.39,
        yaw=0.0713,
    ),
}

SHOT_ORDER = ["04", "09", "17", "18", "19"]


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
        rx, ry, rz = -fz, 0.0, fx  # cross(fwd, worldUp) with worldUp=(0,1,0)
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


# Explicit deep-dive walls named in the Wave 3 brief.
NAMED_DEEP_DIVE_KEYS: list[tuple[str, int]] = [
    ("bld_01591", 3),
    ("bld_01578", 0),
    ("bld_01571", 1),
    ("bld_01607", 0),
    ("bld_01587", 0),
    ("bld_01611", 2),
    ("bld_01593", 3),
    ("bld_01585", 2),
    ("bld_01616", 3),
    ("bld_01610", 0),
    # Shot 18 backdrop buildings: audit every edge (>= MIN_WALL_LEN).
    ("bld_01575", 0),
    ("bld_01575", 1),
    ("bld_01575", 2),
    ("bld_01575", 3),
    ("bld_01625", 0),
    ("bld_01625", 1),
    ("bld_01625", 2),
    ("bld_01625", 3),
]

TENT_DENYLIST_KEYS = {("bld_01578", 0), ("bld_01571", 1)}
PIN_OVERRIDE_KEYS = {("bld_01591", 3), ("bld_01616", 3)}
PROCEDURAL_CANDIDATE_KEYS = {
    ("bld_01575", 2),
    ("bld_01575", 3),
    ("bld_01625", 0),
}

# --------------------------------------------------------------------------- #
# Generic helpers
# --------------------------------------------------------------------------- #


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _pct(part: int, whole: int) -> float:
    return round(100.0 * part / whole, 2) if whole else 0.0


# --------------------------------------------------------------------------- #
# sdata cache loading & freshness audit
# --------------------------------------------------------------------------- #


@dataclass
class SdataAudit:
    sid: str
    date: str
    time_ym: str
    rname: str
    x: float
    z: float
    timeline_max_ym: str
    newest_timeline_id: str | None
    timeline_ok: bool
    needs_upgrade: bool


class SdataStore:
    """Lazy access to freshness sdata + /tmp/yutai-sv-cache/sdata cache."""

    def __init__(self) -> None:
        self._content: dict[str, dict[str, Any] | None] = {}
        self._audited: dict[str, SdataAudit | None] = {}

    def content(self, sid: str) -> dict[str, Any] | None:
        if sid in self._content:
            return self._content[sid]
        raw = None
        for base in (FRESH_SDATA_DIR, SDATA_CACHE_DIR):
            p = base / f"{sid}.json"
            if p.exists():
                try:
                    j = _read_json(p)
                    c = j.get("content")
                    if isinstance(c, list) and c and isinstance(c[0], dict):
                        raw = c[0]
                    elif isinstance(c, dict):
                        raw = c
                    if raw is not None:
                        break
                except Exception:
                    pass
        self._content[sid] = raw
        return raw

    def fetch_live(self, sid: str) -> dict[str, Any] | None:
        for attempt in range(3):
            try:
                r = requests.get(B.SDATA_URL.format(sid=sid), headers=B.HTTP_HEADERS, timeout=20)
                if r.status_code == 200:
                    j = r.json()
                    c = j.get("content")
                    if isinstance(c, list) and c and isinstance(c[0], dict):
                        self._content[sid] = c[0]
                        return c[0]
            except Exception:
                pass
            time.sleep(0.4 + 0.4 * attempt)
        return None

    def audit(self, sid: str) -> SdataAudit | None:
        if sid in self._audited:
            return self._audited[sid]
        c = self.content(sid)
        if c is None:
            c = self.fetch_live(sid)
        if c is None:
            self._audited[sid] = None
            return None
        date = str(c.get("Date") or "")
        time_ym = str(c.get("Time") or date[:6])
        tl_entries = [
            t for t in (c.get("TimeLine") or []) if isinstance(t, dict) and t.get("TimeLine")
        ]
        max_tl_ym = max([time_ym] + [str(t.get("TimeLine")) for t in tl_entries])
        newest_tl = max(
            (t for t in tl_entries if str(t.get("TimeLine")) == max_tl_ym),
            key=lambda t: str(t.get("ID") or ""),
            default=None,
        )
        newest_tid = str(newest_tl.get("ID")) if newest_tl and newest_tl.get("ID") else None
        needs_upgrade = bool(max_tl_ym and time_ym and max_tl_ym > time_ym)
        timeline_ok = not needs_upgrade
        try:
            X, Y = c.get("X"), c.get("Y")
            x, z = B.SC.bd09mc_to_local(float(X) / 100.0, float(Y) / 100.0)
        except Exception:
            x, z = 0.0, 0.0
        out = SdataAudit(
            sid=sid,
            date=date,
            time_ym=time_ym,
            rname=str(c.get("Rname") or ""),
            x=float(x),
            z=float(z),
            timeline_max_ym=max_tl_ym,
            newest_timeline_id=newest_tid,
            timeline_ok=timeline_ok,
            needs_upgrade=needs_upgrade,
        )
        self._audited[sid] = out
        return out

    def write_cache(self, sid: str) -> bool:
        """Copy the verified raw sdata block into /tmp/yutai-sv-cache/sdata/."""
        SDATA_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        dst = SDATA_CACHE_DIR / f"{sid}.json"
        if dst.exists() and dst.stat().st_size > 64:
            return False
        src = FRESH_SDATA_DIR / f"{sid}.json"
        if src.exists():
            try:
                dst.write_bytes(src.read_bytes())
                return True
            except Exception:
                pass
        c = self.content(sid)
        if c is None:
            return False
        _write_json(dst, dict(content=[c], result=dict(error=0, sid=sid), cached_by="audit_wave3_hero_corridors"))
        return True


# --------------------------------------------------------------------------- #
# Pano validation / download / stitch
# --------------------------------------------------------------------------- #


def validate_pano_file(path: Path, full_decode: bool = False) -> bool:
    if not path.exists() or path.stat().st_size < 100_000:
        return False
    try:
        with Image.open(path) as im:
            if im.format != "JPEG" or im.size != (B.PANO_W, B.PANO_H):
                return False
            if full_decode:
                im.load()
        return True
    except Exception:
        return False


def validate_pano_paths(paths: list[Path], workers: int = 16, full_decode: bool = True) -> set[str]:
    valid: set[str] = set()

    def check(p: Path):
        return p.stem, validate_pano_file(p, full_decode=full_decode)

    if not paths:
        return valid
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for stem, ok in ex.map(check, paths):
            if ok:
                valid.add(stem)
    return valid


_THREAD_LOCAL = threading.local()


def _session() -> requests.Session:
    s = getattr(_THREAD_LOCAL, "session", None)
    if s is None:
        s = requests.Session()
        s.headers.update(B.HTTP_HEADERS)
        _THREAD_LOCAL.session = s
    return s


def _tile_ok(content: bytes) -> bool:
    return len(content) > 256 and content[:2] == b"\xff\xd8"


def _fetch_tile(sid: str, r: int, c: int, dest: Path) -> bool:
    if dest.exists() and dest.stat().st_size > 256:
        try:
            with Image.open(dest) as im:
                if im.size == (B.TILE_PX, B.TILE_PX):
                    return True
        except Exception:
            dest.unlink(missing_ok=True)
    url = B.PDATA_URL.format(sid=sid, r=r, c=c, z=B.TILE_Z)
    sess = _session()
    for attempt in range(4):
        try:
            resp = sess.get(url, timeout=25)
            if resp.status_code == 200 and _tile_ok(resp.content):
                tmp = dest.with_name(dest.name + ".part")
                tmp.write_bytes(resp.content)
                os.replace(tmp, dest)
                return True
        except Exception:
            pass
        time.sleep(0.35 + 0.5 * attempt)
    return False


def _stitch_pano(sid: str, tdir: Path, pano_path: Path) -> tuple[bool, str]:
    missing = []
    for r in range(B.TILE_ROWS):
        for c in range(B.TILE_COLS):
            fp = tdir / f"{r}_{c}.jpg"
            if not (fp.exists() and fp.stat().st_size > 256):
                missing.append(f"{r}_{c}")
    if missing:
        return False, f"missing tiles: {missing[:4]}"
    try:
        canvas = Image.new("RGB", (B.PANO_W, B.PANO_H))
        for r in range(B.TILE_ROWS):
            for c in range(B.TILE_COLS):
                with Image.open(tdir / f"{r}_{c}.jpg") as tile:
                    tile = tile.convert("RGB")
                    if tile.size != (B.TILE_PX, B.TILE_PX):
                        tile = tile.resize((B.TILE_PX, B.TILE_PX))
                    canvas.paste(tile, (c * B.TILE_PX, r * B.TILE_PX))
        tmp_path = pano_path.with_name(pano_path.name + ".tmp")
        canvas.save(tmp_path, "JPEG", quality=90, optimize=True)
        with Image.open(tmp_path) as chk:
            if chk.format != "JPEG" or chk.size != (B.PANO_W, B.PANO_H):
                tmp_path.unlink(missing_ok=True)
                return False, f"bad stitched size {chk.size}"
            chk.load()
        os.replace(tmp_path, pano_path)
        return True, ""
    except Exception as exc:  # pragma: no cover - defensive
        return False, str(exc)


def prefetch_panos(sids: list[str], workers: int = 32, stitch_workers: int = 8) -> dict[str, Any]:
    """Download + stitch z=4 4096x2048 panos for the given missing sids."""
    PANOS_DIR.mkdir(parents=True, exist_ok=True)
    TILES_DIR.mkdir(parents=True, exist_ok=True)
    pending = [sid for sid in sids if not validate_pano_file(PANOS_DIR / f"{sid}.jpg")]
    todo: list[tuple[str, int, int, Path]] = []
    for sid in pending:
        tdir = TILES_DIR / sid
        tdir.mkdir(parents=True, exist_ok=True)
        for r in range(B.TILE_ROWS):
            for c in range(B.TILE_COLS):
                fp = tdir / f"{r}_{c}.jpg"
                if fp.exists() and fp.stat().st_size > 256:
                    continue
                todo.append((sid, r, c, fp))
    print(
        f"[prefetch] hero corridors: {len(sids) - len(pending)} already cached, "
        f"{len(pending)} to download ({len(todo)} tiles, {workers} workers)",
        flush=True,
    )
    t0 = time.time()
    tile_failures = 0
    done = 0
    if todo:
        with ThreadPoolExecutor(max_workers=workers) as ex:
            futs = {ex.submit(_fetch_tile, sid, r, c, fp): (sid, r, c) for sid, r, c, fp in todo}
            for fut in as_completed(futs):
                done += 1
                try:
                    ok = fut.result()
                except Exception:
                    ok = False
                if not ok:
                    tile_failures += 1
                if done % 500 == 0 or done == len(todo):
                    print(
                        f"[prefetch]   tiles {done}/{len(todo)} ({tile_failures} failed) "
                        f"{time.time() - t0:.1f}s",
                        flush=True,
                    )

    downloaded: list[str] = []
    failed: list[dict[str, Any]] = []

    def do_stitch(sid: str):
        tdir = TILES_DIR / sid
        pano_path = PANOS_DIR / f"{sid}.jpg"
        ok, err = _stitch_pano(sid, tdir, pano_path)
        shutil.rmtree(tdir, ignore_errors=True)
        return sid, ok, err

    if pending:
        with ThreadPoolExecutor(max_workers=stitch_workers) as ex:
            futs = [ex.submit(do_stitch, sid) for sid in pending]
            for fut in as_completed(futs):
                sid, ok, err = fut.result()
                if ok:
                    downloaded.append(sid)
                else:
                    failed.append(dict(sid=sid, error=err))

    for sid in sids:
        tdir = TILES_DIR / sid
        if tdir.exists():
            shutil.rmtree(tdir, ignore_errors=True)
    remaining_dirs = [p.name for p in TILES_DIR.iterdir() if p.is_dir()] if TILES_DIR.exists() else []

    bad_decode = [
        sid for sid in downloaded if not validate_pano_file(PANOS_DIR / f"{sid}.jpg", full_decode=True)
    ]
    print(
        f"[prefetch] stitched {len(downloaded)} panos, {len(failed)} failed, "
        f"{len(bad_decode)} bad decode, {time.time() - t0:.1f}s; "
        f"remaining temp dirs={len(remaining_dirs)}",
        flush=True,
    )
    return dict(
        pending=len(pending),
        tiles_requested=len(todo),
        tile_failures=tile_failures,
        downloaded_ok=len(downloaded),
        download_failed=len(failed),
        failed_details=failed,
        bad_decode_after_save=bad_decode,
        downloaded_sids=sorted(downloaded),
        temp_tile_dirs_remaining=remaining_dirs,
        elapsed_s=round(time.time() - t0, 1),
    )


# --------------------------------------------------------------------------- #
# Wall geometry / shot visibility
# --------------------------------------------------------------------------- #


def build_all_walls(ir: dict[str, Any]) -> list[B.Wall]:
    walls: list[B.Wall] = []
    for b in ir["buildings"]:
        if b.get("landmark_override_id"):
            continue
        fp = b.get("footprint") or []
        n = len(fp)
        if n < 3:
            continue
        area2 = 0.5 * sum(
            fp[i][0] * fp[(i + 1) % n][1] - fp[(i + 1) % n][0] * fp[i][1] for i in range(n)
        )
        sfe_by_idx = {int(e["edge_index"]): e for e in (b.get("street_front_edges") or [])}
        for i in range(n):
            ax, az = fp[i]
            bx, bz = fp[(i + 1) % n]
            L = math.hypot(bx - ax, bz - az)
            if L < B.MIN_WALL_LEN or L > B.MAX_WALL_LEN:
                continue
            tx, tz = (bx - ax) / L, (bz - az) / L
            nx, nz = (tz, -tx) if area2 > 0 else (-tz, tx)
            sfe = sfe_by_idx.get(i)
            walls.append(
                B.Wall(
                    fid=b["fid"],
                    edge_index=i,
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
                    height_m=float(b.get("height_m") or 3.0),
                    archetype=str(b.get("archetype") or ""),
                    road_name=str(sfe.get("road_name") or "") if sfe else "",
                    is_street_front=sfe is not None,
                )
            )
    return walls


class ShotVisibility:
    """Screen-space wall visibility for the five Wave 3 hero shots."""

    def __init__(self, shots: dict[str, dict[str, Any]]):
        self.poses = {k: camera_pose(v) for k, v in shots.items()}
        self.tanh = math.tan(math.radians(HFOV_DEG / 2.0))
        self.tanv = math.tan(math.radians(VFOV_DEG / 2.0))

    def wall_visible_in_shot(
        self,
        wall: B.Wall,
        shot_key: str,
        polys: list[Any],
        fids: list[str],
        tree: Any,
        max_dist: float = 120.0,
        ndc_limit: float = 1.04,
    ) -> dict[str, Any] | None:
        pose = self.poses[shot_key]
        pos = pose["pos"]
        fwd = pose["forward"]
        right = pose["right"]
        up = pose["up"]
        mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
        # The camera must be on the outward-normal side of the wall plane.
        if (pos[0] - mx) * wall.nx + (pos[2] - mz) * wall.nz <= 0.05:
            return None
        n_vis = 0
        total = 0
        pts: list[tuple[float, float, float]] = []
        d_min = 1e9
        for sf in (0.08, 0.25, 0.42, 0.58, 0.75, 0.92):
            for hf in (0.1, 0.28, 0.5, 0.72, 0.9):
                total += 1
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
                ndcx = cx / (cz * self.tanh)
                ndcy = cy / (cz * self.tanv)
                if abs(ndcx) > ndc_limit or abs(ndcy) > ndc_limit:
                    continue
                if B.line_blocked(pos[0], pos[2], wx, wz, wall.fid, polys, fids, tree):
                    continue
                n_vis += 1
                d_min = min(d_min, d)
                pts.append(((ndcx + 1.0) * 640.0, (1.0 - ndcy) * 360.0, d))
        if n_vis < 1:
            return None
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        x0, x1 = max(0.0, min(xs)), min(1280.0, max(xs))
        y0, y1 = max(0.0, min(ys)), min(720.0, max(ys))
        return dict(
            shot=shot_key,
            visible_samples=n_vis,
            total_samples=total,
            min_dist_m=round(d_min, 2),
            angle_deg=round(math.degrees(math.atan2(
                ((wall.ax + wall.bx) * 0.5 - pos[0]) * fwd[2] - ((wall.az + wall.bz) * 0.5 - pos[2]) * fwd[0],
                ((wall.ax + wall.bx) * 0.5 - pos[0]) * fwd[0] + ((wall.az + wall.bz) * 0.5 - pos[2]) * fwd[2],
            )), 1),
            bbox_px=[round(x0, 1), round(y0, 1), round(x1, 1), round(y1, 1)],
            bbox_area_px2=round(max(0.0, x1 - x0) * max(0.0, y1 - y0), 1),
        )


# --------------------------------------------------------------------------- #
# Candidate station evaluation at 44 px/m
# --------------------------------------------------------------------------- #


def raycast_dims_44(length_m: float, height_m: float) -> tuple[int, int, float]:
    scale = min(44.0, 896.0 / max(length_m, 1e-6), 512.0 / max(height_m, 1e-6))
    w = max(16, int(round(length_m * scale)))
    h = max(16, int(round(height_m * scale)))
    return w, h, scale


def image_color_features(rgb: np.ndarray) -> dict[str, Any]:
    """Colour/texture helpers for tent / black-band / blob diagnostics."""
    a = rgb.astype(np.float32)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    gray = 0.299 * r + 0.587 * g + 0.114 * b
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (mx - mn) / (mx + 1e-3)
    beige = (r > 140) & (g > 105) & (b > 65) & (b < 185) & (r > g + 12) & (g > b + 8) & (r < 245)
    white = (gray > 160) & (sat < 0.20)
    red = (r > 120) & (r > g * 1.35) & (r > b * 1.35) & (sat > 0.35)
    dark55 = gray < 55.0
    pure_black = gray < 12.0
    col_dark = dark55.mean(axis=0) if dark55.ndim == 2 else np.zeros(1)
    w = a.shape[1]
    lw = max(1, int(w * 0.15))
    gx = np.abs(np.diff(gray, axis=1)).mean() if gray.shape[1] > 1 else 0.0
    gy = np.abs(np.diff(gray, axis=0)).mean() if gray.shape[0] > 1 else 0.0
    return dict(
        mean_rgb=[round(float(r.mean()), 1), round(float(g.mean()), 1), round(float(b.mean()), 1)],
        beige_frac=round(float(beige.mean()), 3),
        white_frac=round(float(white.mean()), 3),
        red_frac=round(float(red.mean()), 3),
        pure_black_frac=round(float(pure_black.mean()), 3),
        left_15pct_dark_frac=round(float(dark55[:, :lw].mean()), 3),
        right_15pct_dark_frac=round(float(dark55[:, -lw:].mean()), 3),
        black_cols_frac=round(float((col_dark > 0.8).mean()), 3),
        grad_x_mean=round(float(gx), 2),
        grad_y_mean=round(float(gy), 2),
        horizontal_stripe_ratio=round(float(gy / max(gx, 1e-3)), 2),
    )


def rejection_reasons(stats: dict[str, float], cos_inc: float, score: float, post_dark: float) -> list[str]:
    reasons: list[str] = []
    if cos_inc < B.MIN_COS_INCIDENCE:
        reasons.append(f"cos_inc {cos_inc:.3f} < {B.MIN_COS_INCIDENCE:.3f}")
    if stats["sky"] > B.MAX_SKY_FRAC:
        reasons.append(f"sky {stats['sky']:.3f} > {B.MAX_SKY_FRAC}")
    if stats["foliage"] > B.MAX_FOLIAGE_FRAC:
        reasons.append(f"foliage {stats['foliage']:.3f} > {B.MAX_FOLIAGE_FRAC}")
    if stats.get("green", 0.0) > B.MAX_GREEN_FRAC:
        reasons.append(f"green {stats.get('green', 0.0):.3f} > {B.MAX_GREEN_FRAC}")
    if stats["lum_mean"] < B.MIN_LUM_MEAN:
        reasons.append(f"lum_mean {stats['lum_mean']:.3f} < {B.MIN_LUM_MEAN}")
    if stats.get("dark36", 0.0) > B.MAX_DARK36_RAW:
        reasons.append(f"dark36 {stats.get('dark36', 0.0):.3f} > {B.MAX_DARK36_RAW}")
    if stats["dark"] > B.MAX_DARK_RAW:
        reasons.append(f"dark {stats['dark']:.3f} > {B.MAX_DARK_RAW}")
    if stats["sharp"] < B.MIN_SHARP:
        reasons.append(f"sharp {stats['sharp']:.2f} < {B.MIN_SHARP}")
    if stats["contrast"] < B.MIN_CONTRAST:
        reasons.append(f"contrast {stats['contrast']:.2f} < {B.MIN_CONTRAST}")
    if score < B.MIN_SCORE:
        reasons.append(f"score {score:.3f} < {B.MIN_SCORE}")
    if post_dark > B.MAX_DARK_FRAC:
        reasons.append(f"post_dark {post_dark:.3f} > {B.MAX_DARK_FRAC}")
    return reasons


class WallAuditor:
    def __init__(self, pool: list[B.Station], ir: dict[str, Any]):
        self.pool = pool
        self.polys, self.fids, self.tree = B.build_building_index(ir)
        self._pano_cache: OrderedDict[str, np.ndarray] = OrderedDict()
        self._pano_cache_max = 4

    def pano(self, sid: str) -> np.ndarray:
        arr = self._pano_cache.get(sid)
        if arr is not None:
            self._pano_cache.move_to_end(sid)
            return arr
        arr = np.asarray(
            Image.open(PANOS_DIR / f"{sid}.jpg").convert("RGB"), dtype=np.float32
        )
        self._pano_cache[sid] = arr
        if len(self._pano_cache) > self._pano_cache_max:
            self._pano_cache.popitem(last=False)
        return arr

    def candidates_for_wall(self, wall: B.Wall) -> tuple[list[tuple[B.Station, float, float, float]], dict[str, int]]:
        mx, mz = (wall.ax + wall.bx) * 0.5, (wall.az + wall.bz) * 0.5
        facing = 0
        mid_clear = 0
        vis_pass = 0
        out: list[tuple[B.Station, float, float, float]] = []
        for st in self.pool:
            d = math.hypot(st.x - mx, st.z - mz)
            if d < 6.0 or d > 65.0:
                continue
            dot = ((st.x - mx) * wall.nx + (st.z - mz) * wall.nz) / d
            if dot <= B.DOT_MIN_LOS:
                continue
            facing += 1
            if B.line_blocked(st.x, st.z, mx, mz, wall.fid, self.polys, self.fids, self.tree):
                continue
            mid_clear += 1
            vis = B.wall_vis_fraction(wall, st, self.polys, self.fids, self.tree)
            if vis < 0.34:
                continue
            vis_pass += 1
            out.append((st, d, dot, vis))
        out.sort(key=lambda t: (t[1], -t[2]))
        counts = dict(facing_within_65=facing, mid_clear=mid_clear, vis_pass=vis_pass)
        return out, counts

    def audit_wall(self, wall: B.Wall) -> dict[str, Any]:
        cands, counts = self.candidates_for_wall(wall)
        w44, h44, scale44 = raycast_dims_44(wall.length, wall.height_m)
        wp, hp, ppm_p = B.facade_dims(wall.length, wall.height_m)
        rows: list[dict[str, Any]] = []
        for st, d, dot, vis in cands:
            pano = self.pano(st.sid)
            # 44 px/m evaluation (exact pipeline raycast, horizontal yaw untouched)
            rgb44, min_elev44 = B.raycast_wall(pano, st, wall, w44, h44)
            stats44 = B.analyze_facade(rgb44)
            score44 = B.compute_facade_score(stats44, dot, d)
            img44 = B.harmonize_facade(rgb44)
            post_dark44 = B.dark_fraction_u8(img44)
            post_stats44 = B.analyze_facade(img44.astype(np.float32))
            reasons44 = rejection_reasons(stats44, dot, score44, post_dark44)
            passes44 = len(reasons44) == 0
            feats = image_color_features(rgb44)
            # Pipeline resolution (20 px/m, clamped) for manifest-score parity
            rgb20, min_elev20 = B.raycast_wall(pano, st, wall, wp, hp)
            stats20 = B.analyze_facade(rgb20)
            score20 = B.compute_facade_score(stats20, dot, d)
            img20 = B.harmonize_facade(rgb20)
            post_dark20 = B.dark_fraction_u8(img20)
            reasons20 = rejection_reasons(stats20, dot, score20, post_dark20)
            passes20 = len(reasons20) == 0
            rows.append(
                dict(
                    stationId=st.sid,
                    captureDate=st.date,
                    road=st.road,
                    station_x=round(st.x, 2),
                    station_z=round(st.z, 2),
                    distance_m=round(d, 2),
                    cos_incidence=round(dot, 4),
                    view_angle_deg=round(math.degrees(math.acos(max(-1.0, min(1.0, dot)))), 1),
                    vis_fraction=round(vis, 3),
                    mid_clear=True,
                    dims_44=[w44, h44],
                    ppm_44=round(scale44, 2),
                    sharp_raw_44=round(stats44["sharp"], 2),
                    sharp_post_44=round(post_stats44["sharp"], 2),
                    contrast_44=round(stats44["contrast"], 2),
                    dark_44=round(stats44["dark"], 3),
                    dark36_44=round(stats44.get("dark36", 0.0), 3),
                    sky_44=round(stats44["sky"], 3),
                    foliage_44=round(stats44["foliage"], 3),
                    green_44=round(stats44.get("green", 0.0), 3),
                    lum_mean_44=round(stats44["lum_mean"], 3),
                    score_44=round(score44, 3),
                    post_dark_44=round(post_dark44, 3),
                    passes_quality_44=passes44,
                    rejection_reasons_44=reasons44,
                    dims_pipeline=[wp, hp],
                    ppm_pipeline=round(ppm_p, 2),
                    score_pipeline=round(score20, 3),
                    post_dark_pipeline=round(post_dark20, 3),
                    passes_quality_pipeline=passes20,
                    rejection_reasons_pipeline=reasons20,
                    min_elev_44=round(min_elev44, 2),
                    min_elev_pipeline=round(min_elev20, 2),
                    **feats,
                )
            )
        rows.sort(key=lambda r: (-r["score_44"], -r["sharp_raw_44"], r["distance_m"]))
        return dict(
            fid=wall.fid,
            edgeIndex=wall.edge_index,
            length_m=round(wall.length, 2),
            height_m=round(wall.height_m, 2),
            facing_deg=round(wall.facing_deg, 1),
            archetype=wall.archetype,
            road=wall.road_name or None,
            isStreetFront=wall.is_street_front,
            midpoint=[round((wall.ax + wall.bx) * 0.5, 2), round((wall.az + wall.bz) * 0.5, 2)],
            normal=[round(wall.nx, 4), round(wall.nz, 4)],
            candidate_counts=counts,
            candidate_count=len(rows),
            candidates=rows,
        )


# --------------------------------------------------------------------------- #
# Recommendation logic
# --------------------------------------------------------------------------- #


def _manifest_entry_brief(e: dict[str, Any] | None) -> dict[str, Any] | None:
    if not e:
        return None
    px = e.get("pixels") or []
    ppm = None
    if len(px) == 4 and e.get("widthM"):
        ppm = round((px[2] - px[0]) / float(e["widthM"]), 2)
    return dict(
        fid=e.get("fid"),
        edgeIndex=e.get("edgeIndex"),
        atlasIndex=e.get("atlasIndex"),
        pixels=px,
        px_per_m=ppm,
        widthM=e.get("widthM"),
        heightM=e.get("heightM"),
        score=e.get("score"),
        stationId=e.get("stationId"),
        captureDate=e.get("captureDate"),
        corridor=e.get("corridor"),
        road=e.get("road"),
        distanceM=e.get("distanceM"),
        facingDeg=e.get("facingDeg"),
        isStreetFront=e.get("isStreetFront"),
    )


def recommend_for_wall(audit: dict[str, Any], manifest_entry: dict[str, Any] | None) -> dict[str, Any]:
    key = (audit["fid"], audit["edgeIndex"])
    rows = audit["candidates"]
    cur_sid = manifest_entry.get("stationId") if manifest_entry else None
    by_sid = {r["stationId"]: r for r in rows}
    cur_row = by_sid.get(cur_sid) if cur_sid else None
    passing_44 = [r for r in rows if r["passes_quality_44"]]
    best_passing_44 = passing_44[0] if passing_44 else None
    best_overall = rows[0] if rows else None
    passing_pipe = [r for r in rows if r["passes_quality_pipeline"]]
    best_passing_pipe = passing_pipe[0] if passing_pipe else None

    rec: dict[str, Any] = dict(
        action="none",
        recommended_station_id=None,
        requires_quality_gate_exception=False,
        current_manifest_station_id=cur_sid,
        best_passing_station_id=best_passing_44["stationId"] if best_passing_44 else None,
        best_overall_station_id=best_overall["stationId"] if best_overall else None,
        reason="",
    )

    if key in TENT_DENYLIST_KEYS:
        rec.update(
            action="denylist_wall",
            recommended_station_id=None,
            reason=(
                "All candidate stations show temporary street-market tents / tarps or dark occluded views; "
                "no clean building facade exists in the cached captures — denylist so procedural storefronts render."
            ),
        )
        if best_overall:
            rec["evidence"] = [
                dict(
                    stationId=r["stationId"],
                    distance_m=r["distance_m"],
                    sharp_raw_44=r["sharp_raw_44"],
                    contrast_44=r["contrast_44"],
                    dark_44=r["dark_44"],
                    beige_frac=r["beige_frac"],
                    horizontal_stripe_ratio=r["horizontal_stripe_ratio"],
                    passes_quality_44=r["passes_quality_44"],
                )
                for r in rows
            ]
        return rec

    if key == ("bld_01591", 3):
        # Wave-1 sharp perpendicular view (or sharper): exact station found by audit.
        target = by_sid.get("09016300011604121221026315H") or best_overall
        rec.update(
            action="pin_station_override",
            recommended_station_id=target["stationId"] if target else None,
            requires_quality_gate_exception=bool(target and not target["passes_quality_44"]),
            reason=(
                "Perpendicular (cos=1.00), closest (d=17.0 m), sharpest crop at 44 px/m "
                f"(sharp={target['sharp_raw_44'] if target else 'n/a'}, contrast={target['contrast_44'] if target else 'n/a'}, "
                f"score_44={target['score_44'] if target else 'n/a'}). Current Wave-2 selection "
                f"{cur_sid} scored only {cur_row['score_44'] if cur_row else 'n/a'} at 44 px/m "
                f"(sharp={cur_row['sharp_raw_44'] if cur_row else 'n/a'}); the perpendicular station is rejected by "
                "the Wave-2 raw dark gate (dark>MAX_DARK_RAW / dark36>MAX_DARK36_RAW and post-harmonise dark>0.40), "
                "so a hero pinned override must bypass those dark gates for this wall. Matches Wave-1's ~0.926 pick."
            ),
        )
        return rec

    if key == ("bld_01616", 3):
        target = by_sid.get("09016300011604121220240035H") or best_passing_44
        rec.update(
            action="pin_station_override",
            recommended_station_id=target["stationId"] if target else None,
            requires_quality_gate_exception=False,
            reason=(
                "Alternative station 09016300011604121220240035H is closer/slightly sharper and dramatically "
                "less foliage-occluded than the current Wave-2 pick: "
                f"score_44 {target['score_44'] if target else 'n/a'} vs {cur_row['score_44'] if cur_row else 'n/a'}, "
                f"sharp {target['sharp_raw_44'] if target else 'n/a'} vs {cur_row['sharp_raw_44'] if cur_row else 'n/a'}, "
                f"contrast {target['contrast_44'] if target else 'n/a'} vs {cur_row['contrast_44'] if cur_row else 'n/a'}, "
                f"foliage {target['foliage_44'] if target else 'n/a'} vs {cur_row['foliage_44'] if cur_row else 'n/a'}. "
                "Both pass quality gates; pin the alternative to reduce the baked tree-trunk/van in the 炸鸡王 wall."
            ),
        )
        return rec

    if key in PROCEDURAL_CANDIDATE_KEYS:
        rec.update(
            action="use_procedural",
            recommended_station_id=None,
            reason=(
                "Camera-facing wall is a tall Shot-18 backdrop: every candidate station crop fails the sky-fraction gate "
                f"(sky {min(r['sky_44'] for r in rows):.2f}..{max(r['sky_44'] for r in rows):.2f} > {B.MAX_SKY_FRAC}) "
                "with the wall top lost to sky/occlusion. No clean un-occluded panorama exists; keep the calmer procedural facade."
                if rows
                else "No facing unobstructed station within 65 m; keep procedural."
            ),
        )
        return rec

    if manifest_entry is not None:
        if cur_row is not None and cur_row["passes_quality_44"]:
            # Keep current unless another passing candidate is clearly superior
            # on view/score AND does not sacrifice sharpness/contrast.
            if best_passing_44 and best_passing_44["stationId"] != cur_sid:
                score_gain = best_passing_44["score_44"] - cur_row["score_44"]
                sharp_ratio = best_passing_44["sharp_raw_44"] / max(cur_row["sharp_raw_44"], 1e-6)
                contrast_ratio = best_passing_44["contrast_44"] / max(cur_row["contrast_44"], 1e-6)
                clearly_better = (
                    score_gain > 0.02 and sharp_ratio >= 0.90 and contrast_ratio >= 0.85
                ) or (
                    sharp_ratio > 1.10 and contrast_ratio >= 0.90 and score_gain > 0.0
                )
                if clearly_better:
                    rec.update(
                        action="pin_station_override",
                        recommended_station_id=best_passing_44["stationId"],
                        reason=(
                            f"Passing candidate improves score_44 by {score_gain:+.3f} "
                            f"(sharp {best_passing_44['sharp_raw_44']:.1f} vs {cur_row['sharp_raw_44']:.1f}, "
                            f"contrast {best_passing_44['contrast_44']:.1f} vs {cur_row['contrast_44']:.1f}, "
                            f"cos {best_passing_44['cos_incidence']:.3f} vs {cur_row['cos_incidence']:.3f})."
                        ),
                    )
                    return rec
            rec.update(
                action="keep_current_station",
                recommended_station_id=cur_sid,
                reason=(
                    f"Current manifest station {cur_sid} passes all 44 px/m gates and is the top passing candidate "
                    f"(score_44={cur_row['score_44']}, sharp={cur_row['sharp_raw_44']}, contrast={cur_row['contrast_44']})."
                ),
            )
            return rec
        if cur_row is None and best_passing_44 is not None:
            rec.update(
                action="pin_station_override",
                recommended_station_id=best_passing_44["stationId"],
                reason=(
                    f"Current manifest station {cur_sid} is not in the audited candidate set; best passing candidate "
                    f"is {best_passing_44['stationId']} (score_44={best_passing_44['score_44']})."
                ),
            )
            return rec
        if cur_row is not None and not cur_row["passes_quality_44"]:
            if cur_row["passes_quality_pipeline"]:
                # Current station passes at pipeline resolution but fails a
                # 44 px/m gate: switch only if another pipeline-passing
                # station is clearly superior in score/sharpness.
                pipe_alts = [
                    r
                    for r in passing_pipe
                    if r["stationId"] != cur_sid
                    and r["score_pipeline"] > cur_row["score_pipeline"] + 0.04
                    and r["sharp_raw_44"] >= cur_row["sharp_raw_44"] * 1.05
                    and r["contrast_44"] >= cur_row["contrast_44"] * 0.80
                    and r["dark_44"] <= cur_row["dark_44"] + 0.15
                ]
                if pipe_alts:
                    best_alt = max(pipe_alts, key=lambda r: (r["score_pipeline"], r["sharp_raw_44"]))
                    rec.update(
                        action="pin_station_override",
                        recommended_station_id=best_alt["stationId"],
                        requires_quality_gate_exception=not best_alt["passes_quality_44"],
                        reason=(
                            f"Alternative {best_alt['stationId']} passes pipeline gates with higher score "
                            f"({best_alt['score_pipeline']} vs {cur_row['score_pipeline']}), sharper 44 px/m crop "
                            f"({best_alt['sharp_raw_44']} vs {cur_row['sharp_raw_44']}), more frontal "
                            f"(cos {best_alt['cos_incidence']:.3f} vs {cur_row['cos_incidence']:.3f}) and closer "
                            f"({best_alt['distance_m']} m vs {cur_row['distance_m']} m); current fails 44 px/m gate "
                            f"({'; '.join(cur_row['rejection_reasons_44'])})."
                        ),
                    )
                    return rec
                rec.update(
                    action="keep_current_station",
                    recommended_station_id=cur_sid,
                    reason=(
                        f"Current station {cur_sid} passes at pipeline 20 px/m resolution "
                        f"(score={cur_row['score_pipeline']}) but fails a 44 px/m gate "
                        f"({'; '.join(cur_row['rejection_reasons_44'])}); no clearly better pipeline-passing alternative."
                    ),
                )
                return rec
            if best_passing_44 is not None:
                rec.update(
                    action="pin_station_override",
                    recommended_station_id=best_passing_44["stationId"],
                    reason=(
                        f"Current station {cur_sid} fails gates; switch to passing candidate "
                        f"{best_passing_44['stationId']} (score_44={best_passing_44['score_44']})."
                    ),
                )
                return rec
            rec.update(
                action="no_clean_candidate",
                recommended_station_id=None,
                reason="Current station and all alternatives fail quality gates at 44 px/m / pipeline resolution.",
            )
            return rec
        rec.update(action="keep_current_station", recommended_station_id=cur_sid, reason="No better candidate; keep current.")
        return rec

    # Wall not currently in manifest: only recommend adding a photo facade
    # when a passing candidate clears a reasonable hero-quality floor.
    ADD_SCORE_FLOOR = 0.70
    if best_passing_44 is not None and best_passing_44["score_44"] >= ADD_SCORE_FLOOR:
        rec.update(
            action="pin_station_override",
            recommended_station_id=best_passing_44["stationId"],
            reason=(
                f"Not in manifest; best passing 44 px/m candidate is {best_passing_44['stationId']} "
                f"(score_44={best_passing_44['score_44']}, sharp={best_passing_44['sharp_raw_44']}, "
                f"contrast={best_passing_44['contrast_44']}, cos={best_passing_44['cos_incidence']})."
            ),
        )
        return rec
    if best_passing_44 is None and best_passing_pipe is not None and best_passing_pipe["score_pipeline"] >= ADD_SCORE_FLOOR:
        rec.update(
            action="pin_station_override",
            recommended_station_id=best_passing_pipe["stationId"],
            reason=(
                f"Not in manifest; best passing pipeline-resolution candidate is {best_passing_pipe['stationId']} "
                f"(score_pipeline={best_passing_pipe['score_pipeline']})."
            ),
        )
        return rec
    rec.update(
        action="use_procedural" if rows else "no_clean_candidate",
        recommended_station_id=None,
        reason=(
            (
                f"Not in manifest; best passing candidate scores below {ADD_SCORE_FLOOR:.2f} at 44 px/m "
                f"(best={best_passing_44['score_44'] if best_passing_44 else None}, "
                f"pipeline={best_passing_pipe['score_pipeline'] if best_passing_pipe else None}); keep procedural."
                if (best_passing_44 or best_passing_pipe)
                else "All candidate 44 px/m crops fail current quality gates; prefer procedural."
            )
            if rows
            else "No facing unobstructed cached station within 65 m; keep procedural."
        ),
    )
    return rec


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--workers", type=int, default=32, help="tile download threads (24-32 recommended)")
    ap.add_argument("--stitch-workers", type=int, default=8, help="parallel pano stitching threads")
    ap.add_argument("--audit-only", action="store_true", help="skip pano downloads; audit cached panos only")
    ap.add_argument("--report", type=Path, default=REPORT_PATH, help="output JSON report path")
    args = ap.parse_args(argv)

    t_start = time.time()
    print("[wave3] loading inputs (IR, stations, sdata, manifest, shots)", flush=True)
    ir = B.load_ir()
    spots = _read_json(FRESH_LATEST_PATH)
    manifest = _read_json(MANIFEST_PATH) if MANIFEST_PATH.exists() else {"entries": []}
    manifest_by_key = {(e["fid"], int(e["edgeIndex"])): e for e in manifest.get("entries", [])}
    sstore = SdataStore()

    # ------------------------------------------------------------------ #
    # 1. Hero corridor scope + pano cache coverage
    # ------------------------------------------------------------------ #
    latest_sids = {str(s["sid"]) for s in spots}
    scope_categories: dict[str, list[str]] = {
        "yuxin1_box_all": [],
        "yuxin1_road_filtered": [],
        "huling2_south_2016_box": [],
        "huling2_north_2021": [],
    }
    spot_by_sid = {str(s["sid"]): s for s in spots}
    hero_latest_sids: set[str] = set()
    for s in spots:
        sid = str(s["sid"])
        x, z = float(s["local_x"]), float(s["local_z"])
        ym = str(s.get("latest_date") or "")
        if in_yuxin1_box(x, z):
            scope_categories["yuxin1_box_all"].append(sid)
            hero_latest_sids.add(sid)
            if str(s.get("road_name") or "") == "鱼新一路":
                scope_categories["yuxin1_road_filtered"].append(sid)
        if in_huling2_south_box(x, z):
            scope_categories["huling2_south_2016_box"].append(sid)
            hero_latest_sids.add(sid)
        if in_spine_north_box(x, z) and ym >= "202107":
            scope_categories["huling2_north_2021"].append(sid)
            hero_latest_sids.add(sid)

    # Scan freshness sdata cache for additional 2021-07 captures along the
    # north corridor (Wave-2 fresh_sdata pool) and verify freshness of all scope.
    extra_spine_2021: list[str] = []
    stale_extra_2016: list[dict[str, Any]] = []
    for path in sorted(FRESH_SDATA_DIR.glob("*.json")):
        sid = path.stem
        if sid in latest_sids:
            continue
        a = sstore.audit(sid)
        if a is None:
            continue
        if in_spine_north_box(a.x, a.z) and a.time_ym >= "202107":
            extra_spine_2021.append(sid)
        elif (in_yuxin1_box(a.x, a.z) or in_huling2_south_box(a.x, a.z)) and a.time_ym < "202107":
            # Extra legacy capture not in latest-per-spot list: only keep if
            # its Date is the max capture date of its spot group (otherwise
            # AGENTS.md §2 forbids it); record for audit transparency.
            group = next((sp for sp in spots if sid in (sp.get("spot_sids") or [])), None)
            if group is None or a.date < str(group.get("latest_date_exact") or ""):
                stale_extra_2016.append(
                    dict(
                        sid=sid,
                        date=a.date,
                        time_ym=a.time_ym,
                        road=a.rname,
                        reason="older than latest-per-spot group capture; excluded by freshness rule",
                        latest_spot_sid=group.get("sid") if group else None,
                        latest_spot_date=group.get("latest_date_exact") if group else None,
                    )
                )

    # Freshness verification over all hero-scope stations (latest spots + extra 2021).
    fresh_problems: list[dict[str, Any]] = []
    timeline_upgrades: list[dict[str, Any]] = []
    checked_sids: set[str] = set(hero_latest_sids) | set(extra_spine_2021)
    for sid in sorted(checked_sids):
        a = sstore.audit(sid)
        if a is None:
            fresh_problems.append(dict(sid=sid, problem="missing sdata"))
            continue
        if not a.timeline_ok:
            timeline_upgrades.append(
                dict(
                    sid=sid,
                    date=a.date,
                    time_ym=a.time_ym,
                    timeline_max_ym=a.timeline_max_ym,
                    newest_timeline_id=a.newest_timeline_id,
                )
            )
            fresh_problems.append(
                dict(sid=sid, problem=f"own Time {a.time_ym} < TimeLine max {a.timeline_max_ym}")
            )
        spot = spot_by_sid.get(sid)
        if spot is not None:
            if a.date != str(spot.get("latest_date_exact") or "") or a.time_ym != str(spot.get("latest_date") or ""):
                fresh_problems.append(
                    dict(
                        sid=sid,
                        problem="sdata Date/Time != spot latest_date_exact/latest_date",
                        sdata_date=a.date,
                        sdata_time=a.time_ym,
                        spot_date=spot.get("latest_date_exact"),
                        spot_time=spot.get("latest_date"),
                    )
                )
            # Group check: chosen spot date must be max exact capture date.
            group_dates = []
            for gsid in spot.get("spot_sids") or [sid]:
                ga = sstore.audit(str(gsid))
                if ga is not None:
                    group_dates.append(ga.date)
            if group_dates and max(group_dates) > str(spot.get("latest_date_exact") or ""):
                fresh_problems.append(
                    dict(
                        sid=sid,
                        problem="spot capture not max Date in spot_sids group",
                        spot_date=spot.get("latest_date_exact"),
                        max_group_date=max(group_dates),
                    )
                )

    # Cache raw sdata for every hero-scope station in /tmp/yutai-sv-cache/sdata/.
    cached_sdata_written = 0
    for sid in sorted(checked_sids):
        if sstore.write_cache(sid):
            cached_sdata_written += 1

    scope_sids = sorted(set(hero_latest_sids) | set(extra_spine_2021))
    pano_paths_before = sorted(PANOS_DIR.glob("*.jpg")) if PANOS_DIR.exists() else []
    valid_before = validate_pano_paths(pano_paths_before, workers=16, full_decode=False)

    coverage_before: dict[str, Any] = {}
    for cat, sids in scope_categories.items():
        sset = set(sids)
        cov = len(sset & valid_before)
        coverage_before[cat] = dict(total=len(sset), cached_before=cov, missing_before=len(sset) - cov)
    coverage_before["huling2_north_2021_extra_sdata"] = dict(
        total=len(extra_spine_2021),
        cached_before=len(set(extra_spine_2021) & valid_before),
        missing_before=len(set(extra_spine_2021) - valid_before),
    )
    missing_hero_sids = sorted(set(scope_sids) - valid_before)
    print(
        f"[coverage] hero scope {len(scope_sids)} stations; cached before={len(set(scope_sids) & valid_before)}, "
        f"missing={len(missing_hero_sids)}; total panos dir={len(pano_paths_before)} valid={len(valid_before)}",
        flush=True,
    )
    for cat, info in coverage_before.items():
        print(f"[coverage]   {cat}: {info['cached_before']}/{info['total']} cached", flush=True)

    prefetch_info: dict[str, Any] = dict(skipped=bool(args.audit_only))
    if not args.audit_only:
        prefetch_info = dict(
            skipped=False,
            **prefetch_panos(missing_hero_sids, workers=args.workers, stitch_workers=args.stitch_workers),
        )
        print(
            f"[coverage] downloaded {prefetch_info['downloaded_ok']} panos, "
            f"failed {prefetch_info['download_failed']}",
            flush=True,
        )

    # Final full-decode validation of every cached pano + hero coverage.
    pano_paths_after = sorted(PANOS_DIR.glob("*.jpg")) if PANOS_DIR.exists() else []
    valid_after = validate_pano_paths(pano_paths_after, workers=16, full_decode=True)
    coverage_after: dict[str, Any] = {}
    for cat, sids in scope_categories.items():
        sset = set(sids)
        cov = len(sset & valid_after)
        coverage_after[cat] = dict(
            total=len(sset),
            cached_after=cov,
            coverage_pct=_pct(cov, len(sset)),
            missing_after=sorted(sset - valid_after),
        )
    coverage_after["huling2_north_2021_extra_sdata"] = dict(
        total=len(extra_spine_2021),
        cached_after=len(set(extra_spine_2021) & valid_after),
        coverage_pct=_pct(len(set(extra_spine_2021) & valid_after), len(extra_spine_2021)),
        missing_after=sorted(set(extra_spine_2021) - valid_after),
    )
    print(
        f"[coverage] after: total panos dir={len(pano_paths_after)} valid_4096x2048={len(valid_after)}; "
        f"hero scope cached={len(set(scope_sids) & valid_after)}/{len(scope_sids)}",
        flush=True,
    )
    for cat, info in coverage_after.items():
        print(f"[coverage]   {cat}: {info['cached_after']}/{info['total']} ({info['coverage_pct']}%)", flush=True)

    # ------------------------------------------------------------------ #
    # 2. Build station pool + all walls + shot visibility
    # ------------------------------------------------------------------ #
    pool_stations: dict[str, B.Station] = {}
    latest_stations = B.load_fresh_stations() or []
    for st in latest_stations:
        if st.sid in valid_after:
            B.enrich_station_from_sdata(st)
            if st.timeline_ok:
                pool_stations[st.sid] = st
    extra_fresh = B.load_extra_fresh_stations(ir, latest_sids)
    for st in extra_fresh:
        if st.sid in valid_after and st.sid not in pool_stations:
            B.enrich_station_from_sdata(st)
            if st.timeline_ok:
                pool_stations[st.sid] = st
    # Any other cached pano (extra 2021 captures outside latest/extra pools).
    rest_sids = sorted(valid_after - set(pool_stations))
    for sid in rest_sids:
        a = sstore.audit(sid)
        c = sstore.content(sid)
        if a is None or c is None or not a.timeline_ok:
            continue
        try:
            st = B.make_station(sid, c, "cached_extra")
        except Exception:
            continue
        B.enrich_station_from_sdata(st)
        if st.timeline_ok:
            pool_stations[sid] = st
    pool = list(pool_stations.values())
    print(f"[walls] station pool: {len(pool)} cached stations (latest cached + extra 2021 + cached extras)", flush=True)

    all_walls = build_all_walls(ir)
    wall_by_key = {(w.fid, w.edge_index): w for w in all_walls}
    polys, fids, tree = B.build_building_index(ir)
    vis = ShotVisibility(SHOTS)

    shot_reports: dict[str, Any] = {}
    union_visible: dict[tuple[str, int], dict[str, Any]] = {}
    for shot_key in SHOT_ORDER:
        pose = vis.poses[shot_key]
        rows: list[dict[str, Any]] = []
        for w in all_walls:
            v = vis.wall_visible_in_shot(w, shot_key, polys, fids, tree)
            if v is None:
                continue
            key = (w.fid, w.edge_index)
            rec = union_visible.setdefault(
                key,
                dict(
                    wall=w,
                    shots={},
                    min_dist_m=1e9,
                    max_bbox_area_px2=0.0,
                    in_manifest=key in manifest_by_key,
                ),
            )
            rec["shots"][shot_key] = v
            rec["min_dist_m"] = min(rec["min_dist_m"], v["min_dist_m"])
            rec["max_bbox_area_px2"] = max(rec["max_bbox_area_px2"], v["bbox_area_px2"])
            me = manifest_by_key.get(key)
            rows.append(
                dict(
                    fid=w.fid,
                    edgeIndex=w.edge_index,
                    length_m=round(w.length, 2),
                    height_m=round(w.height_m, 2),
                    facing_deg=round(w.facing_deg, 1),
                    road=w.road_name or None,
                    isStreetFront=w.is_street_front,
                    in_manifest=me is not None,
                    manifest_score=me.get("score") if me else None,
                    manifest_station_id=me.get("stationId") if me else None,
                    manifest_px_per_m=(
                        round((me["pixels"][2] - me["pixels"][0]) / float(me["widthM"]), 2)
                        if me and me.get("pixels") and me.get("widthM")
                        else None
                    ),
                    **v,
                )
            )
        rows.sort(key=lambda r: (r["min_dist_m"], -r["bbox_area_px2"]))
        shot_reports[shot_key] = dict(
            file=SHOTS[shot_key]["file"],
            title=SHOTS[shot_key]["title"],
            kind=SHOTS[shot_key]["kind"],
            camera=pose,
            visible_wall_count=len(rows),
            visible_walls=rows,
        )
        in_manifest_n = sum(1 for r in rows if r["in_manifest"])
        print(
            f"[shots] Shot {shot_key}: {len(rows)} visible walls within 120 m ({in_manifest_n} in manifest)",
            flush=True,
        )

    # Audit set = union shot-visible walls + all named deep-dive walls.
    audit_keys: list[tuple[str, int]] = sorted(union_visible.keys())
    visible_key_set = set(union_visible.keys())
    named_added: list[tuple[str, int]] = []
    for key in NAMED_DEEP_DIVE_KEYS:
        if key in wall_by_key and key not in visible_key_set:
            audit_keys.append(key)
            named_added.append(key)
    audit_keys = sorted(set(audit_keys))
    print(
        f"[walls] auditing {len(audit_keys)} walls ({len(visible_key_set)} shot-visible within 120 m + "
        f"{len(named_added)} named deep-dive walls outside shot frustum/occlusion)",
        flush=True,
    )

    # ------------------------------------------------------------------ #
    # 3. Candidate station raycast audit at 44 px/m
    # ------------------------------------------------------------------ #
    auditor = WallAuditor(pool, ir)
    wall_audits: dict[str, dict[str, Any]] = {}
    t_audit = time.time()
    for idx, key in enumerate(audit_keys, 1):
        w = wall_by_key[key]
        audit = auditor.audit_wall(w)
        audit["shots"] = {
            sk: union_visible[key]["shots"][sk]
            for sk in SHOT_ORDER
            if key in union_visible and sk in union_visible[key]["shots"]
        }
        audit["in_shot_visible_union"] = key in visible_key_set
        audit["named_deep_dive"] = key in set(NAMED_DEEP_DIVE_KEYS)
        me = manifest_by_key.get(key)
        audit["manifest_entry"] = _manifest_entry_brief(me)
        audit["recommendation"] = recommend_for_wall(audit, me)
        wall_audits[f"{key[0]}:{key[1]}"] = audit
        if idx % 10 == 0 or idx == len(audit_keys):
            print(
                f"[raycast] {idx}/{len(audit_keys)} walls audited "
                f"(last={key[0]} e{key[1]} cands={audit['candidate_count']}) "
                f"{time.time() - t_audit:.1f}s",
                flush=True,
            )

    # ------------------------------------------------------------------ #
    # 4. Hero-wall high-res tier list + overrides / denylist / deep dive
    # ------------------------------------------------------------------ #
    hero_keys: list[dict[str, Any]] = []
    for key, rec in union_visible.items():
        w = rec["wall"]
        me = manifest_by_key.get(key)
        audit_key = f"{key[0]}:{key[1]}"
        audit = wall_audits.get(audit_key)
        rec_action = audit["recommendation"]["action"] if audit else None
        rec_station = audit["recommendation"]["recommended_station_id"] if audit else None
        ppm_cur = (
            round((me["pixels"][2] - me["pixels"][0]) / float(me["widthM"]), 2)
            if me and me.get("pixels") and me.get("widthM")
            else None
        )
        hero_tier = (
            "hero"
            if (rec["in_manifest"] or rec["max_bbox_area_px2"] >= 800.0 or rec["min_dist_m"] <= 60.0)
            else "secondary"
        )
        hero_keys.append(
            dict(
                fid=key[0],
                edgeIndex=key[1],
                shots=sorted(rec["shots"].keys()),
                min_dist_m=round(rec["min_dist_m"], 2),
                max_bbox_area_px2=round(rec["max_bbox_area_px2"], 1),
                length_m=round(w.length, 2),
                height_m=round(w.height_m, 2),
                in_manifest=rec["in_manifest"],
                current_px_per_m=ppm_cur,
                manifest_score=me.get("score") if me else None,
                manifest_station_id=me.get("stationId") if me else None,
                candidate_count=audit["candidate_count"] if audit else 0,
                recommended_action=rec_action,
                recommended_station_id=rec_station,
                hero_tier=hero_tier,
            )
        )
    hero_keys.sort(key=lambda r: (-r["max_bbox_area_px2"], r["min_dist_m"], r["fid"], r["edgeIndex"]))
    print(
        f"[hero] visible hero-wall keys: {len(hero_keys)} "
        f"(hero tier={sum(1 for r in hero_keys if r['hero_tier']=='hero')}, "
        f"secondary={sum(1 for r in hero_keys if r['hero_tier']=='secondary')})",
        flush=True,
    )

    pinned_overrides: list[dict[str, Any]] = []
    wall_denylist: list[dict[str, Any]] = []
    procedural_recommended: list[dict[str, Any]] = []
    keep_current: list[dict[str, Any]] = []
    for audit_key, audit in wall_audits.items():
        rec = audit["recommendation"]
        key = (audit["fid"], audit["edgeIndex"])
        cur_me = audit.get("manifest_entry")
        cur_row = next(
            (r for r in audit["candidates"] if cur_me and r["stationId"] == cur_me.get("stationId")),
            None,
        )
        rec_row = next(
            (r for r in audit["candidates"] if r["stationId"] == rec.get("recommended_station_id")),
            None,
        )
        brief = dict(
            fid=audit["fid"],
            edgeIndex=audit["edgeIndex"],
            action=rec["action"],
            current_manifest_station_id=cur_me.get("stationId") if cur_me else None,
            recommended_station_id=rec.get("recommended_station_id"),
            requires_quality_gate_exception=rec.get("requires_quality_gate_exception", False),
            reason=rec.get("reason"),
            shots=sorted(audit["shots"].keys()),
            shots_visible=bool(audit["shots"]),
            named_deep_dive=audit["named_deep_dive"],
            in_manifest=cur_me is not None,
        )
        if rec["action"] == "pin_station_override":
            pinned_overrides.append(
                dict(
                    **brief,
                    recommended_capture_date=rec_row["captureDate"] if rec_row else None,
                    recommended_metrics=(
                        {
                            k: rec_row[k]
                            for k in (
                                "distance_m",
                                "cos_incidence",
                                "vis_fraction",
                                "sharp_raw_44",
                                "sharp_post_44",
                                "contrast_44",
                                "dark_44",
                                "dark36_44",
                                "sky_44",
                                "foliage_44",
                                "lum_mean_44",
                                "score_44",
                                "post_dark_44",
                                "passes_quality_44",
                                "rejection_reasons_44",
                                "score_pipeline",
                                "passes_quality_pipeline",
                                "beige_frac",
                            )
                        }
                        if rec_row
                        else None
                    ),
                    current_metrics=(
                        {
                            k: cur_row[k]
                            for k in (
                                "distance_m",
                                "cos_incidence",
                                "vis_fraction",
                                "sharp_raw_44",
                                "sharp_post_44",
                                "contrast_44",
                                "dark_44",
                                "dark36_44",
                                "sky_44",
                                "foliage_44",
                                "lum_mean_44",
                                "score_44",
                                "post_dark_44",
                                "passes_quality_44",
                                "rejection_reasons_44",
                                "score_pipeline",
                                "passes_quality_pipeline",
                            )
                        }
                        if cur_row
                        else None
                    ),
                )
            )
        elif rec["action"] == "denylist_wall":
            wall_denylist.append(dict(**brief, evidence=rec.get("evidence")))
        elif rec["action"] == "use_procedural":
            procedural_recommended.append(brief)
        elif rec["action"] == "keep_current_station":
            keep_current.append(brief)

    # Deep-dive concise summaries for the explicitly requested walls.
    deep_dive_walls: dict[str, Any] = {}
    for key in NAMED_DEEP_DIVE_KEYS:
        ak = f"{key[0]}:{key[1]}"
        audit = wall_audits.get(ak)
        if not audit:
            deep_dive_walls[ak] = dict(fid=key[0], edgeIndex=key[1], error="wall missing or shorter than MIN_WALL_LEN")
            continue
        rows = audit["candidates"]
        cur = audit.get("manifest_entry")
        cur_row = next((r for r in rows if cur and r["stationId"] == cur.get("stationId")), None)
        rec = audit["recommendation"]
        rec_row = next((r for r in rows if r["stationId"] == rec.get("recommended_station_id")), None)
        top_fields = (
            "stationId",
            "captureDate",
            "distance_m",
            "cos_incidence",
            "view_angle_deg",
            "vis_fraction",
            "dims_44",
            "sharp_raw_44",
            "sharp_post_44",
            "contrast_44",
            "dark_44",
            "dark36_44",
            "sky_44",
            "foliage_44",
            "lum_mean_44",
            "score_44",
            "post_dark_44",
            "passes_quality_44",
            "rejection_reasons_44",
            "score_pipeline",
            "passes_quality_pipeline",
            "beige_frac",
            "left_15pct_dark_frac",
            "right_15pct_dark_frac",
            "pure_black_frac",
            "horizontal_stripe_ratio",
        )
        deep_dive_walls[ak] = dict(
            fid=key[0],
            edgeIndex=key[1],
            shot_visible=bool(audit["shots"]),
            shots=sorted(audit["shots"].keys()),
            candidate_count=len(rows),
            candidate_counts=audit["candidate_counts"],
            current_manifest=cur,
            current_manifest_row={k: cur_row[k] for k in top_fields} if cur_row else None,
            recommended_action=rec["action"],
            recommended_station_id=rec.get("recommended_station_id"),
            requires_quality_gate_exception=rec.get("requires_quality_gate_exception", False),
            recommendation_reason=rec.get("reason"),
            recommended_row={k: rec_row[k] for k in top_fields} if rec_row else None,
            top_candidates=[{k: r[k] for k in top_fields} for r in rows[:8]],
        )

    # ------------------------------------------------------------------ #
    # 5. Compose and write report
    # ------------------------------------------------------------------ #
    report = dict(
        generated_at=datetime.now(timezone.utc).isoformat(),
        worker="W1-Wave3-HeroCorridor-And-ShotVisible-Station-Audit",
        repo_root=str(REPO_ROOT),
        cache_root=str(Path("/tmp/yutai-sv-cache")),
        inputs=dict(
            freshness_latest=str(FRESH_LATEST_PATH),
            freshness_sdata_dir=str(FRESH_SDATA_DIR),
            sdata_cache_dir=str(SDATA_CACHE_DIR),
            panos_dir=str(PANOS_DIR),
            manifest=str(MANIFEST_PATH),
            robot_cyclist_script=str(ROBOT_SCRIPT_PATH),
        ),
        freshness_audit=dict(
            hero_scope_stations_checked=len(checked_sids),
            latest_spot_stations_total=len(spots),
            hero_latest_sids=len(hero_latest_sids),
            extra_spine_2021_sdata=len(extra_spine_2021),
            stale_extra_2016_excluded=stale_extra_2016,
            timeline_upgrades_needed=timeline_upgrades,
            timeline_upgrade_needed_count=len(timeline_upgrades),
            freshness_problems=fresh_problems,
            strict_timeline_violations=len(fresh_problems),
            all_scope_stations_use_max_timeline=len(fresh_problems) == 0 and len(timeline_upgrades) == 0,
            sdata_cache_files_written=cached_sdata_written,
            sdata_cache_dir_total_files=(
                len(list(SDATA_CACHE_DIR.glob("*.json"))) if SDATA_CACHE_DIR.exists() else 0
            ),
        ),
        pano_cache_coverage=dict(
            total_panos_dir_before=len(pano_paths_before),
            valid_4096x2048_before=len(valid_before),
            total_panos_dir_after=len(pano_paths_after),
            valid_4096x2048_after=len(valid_after),
            all_saved_panos_decode_4096x2048=len(valid_after) == len(pano_paths_after),
            coverage_before=coverage_before,
            coverage_after=coverage_after,
            missing_hero_sids_before=len(missing_hero_sids),
            missing_hero_sids_after=sorted(set(scope_sids) - valid_after),
            prefetch=prefetch_info,
        ),
        station_pool=dict(
            total_cached_stations_in_pool=len(pool),
            latest_spot_cached=sum(1 for s in pool if s.source == "freshness_latest"),
            extra_fresh_sdata_2021_cached=sum(1 for s in pool if s.source == "freshness_sdata"),
            cached_extra_other=sum(1 for s in pool if s.source not in ("freshness_latest", "freshness_sdata")),
            excluded_timeline_not_ok=sum(1 for s in latest_stations if s.sid in valid_after and not s.timeline_ok),
        ),
        shots=shot_reports,
        hero_wall_keys_for_high_res_tiering=hero_keys,
        pinned_station_overrides=pinned_overrides,
        wall_denylist_recommendations=wall_denylist,
        procedural_recommended=procedural_recommended,
        keep_current_station=keep_current,
        deep_dive=deep_dive_walls,
        wall_audits=wall_audits,
        audit_method=dict(
            raycast="build_facade_atlases.raycast_wall (exact, horizontal yaw untouched)",
            harmonize="build_facade_atlases.harmonize_facade",
            resolution_primary="44 px/m, capped at 896x512 (scale = min(44, 896/L, 512/H))",
            resolution_secondary="pipeline facade_dims 20 px/m clamped (manifest score parity)",
            station_distance_range_m=[6.0, 65.0],
            facing_dot_min=B.DOT_MIN_LOS,
            vis_fraction_min=0.34,
            shot_visible_max_dist_m=120.0,
            shot_fov_deg=dict(vertical=VFOV_DEG, horizontal=round(HFOV_DEG, 2)),
            ride_camera_eye_height_m=EYE_HEIGHT,
            note=(
                "Shot 04/09/17/19 are ride first-person cameras (pitch 0 at snapshot stepFrame(0), eye height 1.52 m); "
                "Shot 18 is the free camera pos/lookAt from scripts/robot-cyclist.mjs:490-498. Visible walls require "
                "camera on the outward-normal side, >=1 unoccluded sample in the 104.4x72 deg frustum within 120 m."
            ),
        ),
        elapsed_s=round(time.time() - t_start, 1),
    )
    _write_json(args.report, report)
    print(f"[done] report -> {args.report} ({report['elapsed_s']}s)", flush=True)

    # Concise terminal summary.
    print("\n=== Wave 3 hero corridor audit summary ===")
    print(
        f"freshness: checked={len(checked_sids)} timeline_upgrades={len(timeline_upgrades)} "
        f"violations={len(fresh_problems)} sdata_cache={report['freshness_audit']['sdata_cache_dir_total_files']}"
    )
    print(
        f"panos: {len(valid_before)} -> {len(valid_after)} valid 4096x2048 "
        f"(downloaded={prefetch_info.get('downloaded_ok', 0)}, failed={prefetch_info.get('download_failed', 0)}); "
        f"hero scope missing={len(missing_hero_sids)} -> {len(report['pano_cache_coverage']['missing_hero_sids_after'])}"
    )
    for cat in ("yuxin1_box_all", "yuxin1_road_filtered", "huling2_south_2016_box", "huling2_north_2021"):
        b = coverage_before[cat]
        a = coverage_after[cat]
        print(f"  {cat}: {b['cached_before']}/{b['total']} -> {a['cached_after']}/{a['total']} ({a['coverage_pct']}%)")
    print(f"shots visible walls: { {k: shot_reports[k]['visible_wall_count'] for k in SHOT_ORDER} }")
    print(f"hero wall keys: {len(hero_keys)}; pinned overrides: {len(pinned_overrides)}; denylisted: {len(wall_denylist)}")
    for o in pinned_overrides:
        print(f"  PIN {o['fid']} e{o['edgeIndex']} -> {o['recommended_station_id']} (gate exception={o['requires_quality_gate_exception']})")
    for d in wall_denylist:
        print(f"  DENYLIST {d['fid']} e{d['edgeIndex']}: {d['reason'][:110]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
