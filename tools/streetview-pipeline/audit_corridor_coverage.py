#!/usr/bin/env python3
"""Audit Baidu street-view corridor coverage and prefetch expanded panos.

Worker W1 (Streetview & Geo-Calibration Division, Wave 1).

What this script does
---------------------
1.  Freshness audit of ``/tmp/yutai-sv-freshness/latest_yutai_stations.json``:
    verifies every spot's sid uses the maximum ``TimeLine`` / ``Date`` capture
    (never a 2016 capture when a 2021-07 capture exists for that spot).
2.  Simulates the current ``CORRIDOR_SPECS`` (31 m spacing) versus an expanded
    corridor set covering the full core spans of all six priority roads with
    tighter spacing (18 m, ``CORRIDOR_MIN_SEP = 10 m``), reporting candidate
    wall counts per corridor.
3.  Pre-downloads + stitches z=4 (4x8 x 512px -> 4096x2048 JPEG q90) panos for
    every newly selected station missing from ``/tmp/yutai-sv-cache/panos``,
    cleaning temporary tile directories afterwards and verifying every pano
    decodes cleanly at 4096x2048.
4.  Optionally runs the existing projection / quality-gate pipeline in memory
    (read-only: no atlas files are written) to estimate accepted facades and
    atlas packing for 6 and 7 2048x2048 WebP atlases.
5.  Writes a complete JSON summary to
    ``/tmp/yutai-sv-cache/wave1_coverage_audit.json``.

Usage
-----
    .venv/bin/python tools/streetview-pipeline/audit_corridor_coverage.py
    .venv/bin/python tools/streetview-pipeline/audit_corridor_coverage.py --audit-only
    .venv/bin/python tools/streetview-pipeline/audit_corridor_coverage.py --workers 32 --skip-facade-estimate
"""

from __future__ import annotations

import argparse
import io
import json
import math
import os
import shutil
import sys
import threading
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests
from PIL import Image

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
for p in (str(HERE), str(REPO_ROOT / "tools" / "map-compiler")):
    if p not in sys.path:
        sys.path.insert(0, p)

import build_facade_atlases as B  # noqa: E402

# --------------------------------------------------------------------------- #
# Paths
# --------------------------------------------------------------------------- #

FRESH_DIR = Path("/tmp/yutai-sv-freshness")
FRESH_LATEST_PATH = FRESH_DIR / "latest_yutai_stations.json"
FRESH_SDATA_DIR = FRESH_DIR / "sdata"
CACHE_ROOT = Path("/tmp/yutai-sv-cache")
PANOS_DIR = CACHE_ROOT / "panos"
TILES_DIR = CACHE_ROOT / "tiles"
REPORT_PATH = CACHE_ROOT / "wave1_coverage_audit.json"

# --------------------------------------------------------------------------- #
# Recommended corridor configuration (full core spans, tighter spacing)
# --------------------------------------------------------------------------- #

RECOMMENDED_SPACING = 18.0
RECOMMENDED_TOL = 18.0
RECOMMENDED_MIN_SEP = 10.0
RECOMMENDED_CACHE_BONUS_M = B.CACHE_SELECT_BONUS_M  # 12.0 m

# Full core-span corridor specs.  Notes:
# * 观鱼大街 / 建设路 / 孝贤大道+湖陵二路北段 / 湖凌三路 are 2021-07-only pools
#   (newest_only=True) so no 2016 station can ever be selected there.
# * 湖陵二路 centerline drifts east from x≈1 at z=110 to x≈77 at z=1100, so the
#   south-corridor box is widened to x∈[-20, 95] to actually cover z up to 1150.
# * 湖陵二路南段 and 鱼新一路 have no 2021 captures (verified), so 2016-03/04
#   is their sole capture and newest_only=False is safe.
# * jianshe_east_2021 picks up the six adjacent unnamed 2021-07 stations on the
#   建设路 east extension (x≈928-993, z≈-345..-336) which cover visible
#   street-front buildings just east of the requested 建设路 core span.
RECOMMENDED_CORRIDOR_SPECS: list[dict[str, Any]] = [
    dict(
        key="spine_2021",
        label="孝贤大道+湖陵二路北段(孝贤广场→观鱼大街→县政府)",
        axis="z",
        lo=-1168.0,
        hi=110.0,
        box=dict(x_min=-125.0, x_max=45.0, z_min=-1170.0, z_max=110.0),
        newest_only=True,
    ),
    dict(
        key="jianshe_2021",
        label="建设路",
        axis="x",
        lo=-990.0,
        hi=430.0,
        box=dict(x_min=-995.0, x_max=435.0, z_min=-345.0, z_max=-220.0),
        newest_only=True,
    ),
    dict(
        key="jianshe_east_2021",
        label="建设路东延(2021无名覆盖站)",
        axis="x",
        lo=920.0,
        hi=1000.0,
        box=dict(x_min=915.0, x_max=1005.0, z_min=-355.0, z_max=-325.0),
        newest_only=True,
    ),
    dict(
        key="guanyu_2021",
        label="观鱼大街",
        axis="x",
        lo=-990.0,
        hi=999.0,
        box=dict(x_min=-995.0, x_max=1005.0, z_min=-785.0, z_max=-615.0),
        newest_only=True,
    ),
    dict(
        key="huling3_2021",
        label="湖凌三路",
        axis="z",
        lo=-1160.0,
        hi=45.0,
        box=dict(x_min=-600.0, x_max=-495.0, z_min=-1165.0, z_max=45.0),
        newest_only=True,
    ),
    dict(
        key="huling2_south_2016",
        label="湖陵二路南段/西支河桥南",
        axis="z",
        lo=110.0,
        hi=1150.0,
        box=dict(x_min=-20.0, x_max=95.0, z_min=110.0, z_max=1160.0),
        newest_only=False,
    ),
    dict(
        key="yuxin1_2016",
        label="鱼新一路",
        axis="x",
        lo=-650.0,
        hi=980.0,
        box=dict(x_min=-650.0, x_max=980.0, z_min=540.0, z_max=720.0),
        newest_only=False,
        road="鱼新一路",
    ),
]

# Friendly names for the six requested target roads (maps to corridor keys).
TARGET_ROAD_CORRIDORS: list[dict[str, Any]] = [
    dict(road="观鱼大街", corridor_keys=["guanyu_2021"]),
    dict(road="建设路", corridor_keys=["jianshe_2021"]),
    dict(road="孝贤大道+湖陵二路北段", corridor_keys=["spine_2021"]),
    dict(road="湖陵二路南段", corridor_keys=["huling2_south_2016"]),
    dict(road="湖凌三路", corridor_keys=["huling3_2021"]),
    dict(road="鱼新一路", corridor_keys=["yuxin1_2016"]),
]

# --------------------------------------------------------------------------- #
# Small helpers
# --------------------------------------------------------------------------- #


def _json_read(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _write_report(report: dict[str, Any], path: Path = REPORT_PATH) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")


def _pct(part: int, whole: int) -> float:
    return round(100.0 * part / whole, 1) if whole else 0.0


# --------------------------------------------------------------------------- #
# 1. Freshness audit
# --------------------------------------------------------------------------- #


def audit_freshness(spots: list[dict[str, Any]]) -> dict[str, Any]:
    """Verify every latest-per-spot station uses the maximum TimeLine capture.

    A *strict timeline violation* is any spot whose chosen capture (``sid``) is
    not the max-Date capture of its spot group, or whose own TimeLine month is
    older than another TimeLine entry in its own ``sdata``.
    """
    sdata_cache: dict[str, dict[str, Any]] = {}

    def load_content(sid: str) -> dict[str, Any] | None:
        if sid in sdata_cache:
            return sdata_cache[sid]
        p = FRESH_SDATA_DIR / f"{sid}.json"
        if not p.exists():
            sdata_cache[sid] = None
            return None
        try:
            j = _json_read(p)
            content = j.get("content")
            c = content[0] if isinstance(content, list) and content else None
        except Exception:
            c = None
        sdata_cache[sid] = c if isinstance(c, dict) else None
        return sdata_cache[sid]

    max_timeline_violations: list[dict[str, Any]] = []
    upgrade_needed: list[dict[str, Any]] = []
    missing_sdata: list[str] = []
    own_date_mismatch: list[dict[str, Any]] = []
    group_max_date_violations: list[dict[str, Any]] = []
    exact_dates: Counter[str] = Counter()
    ym_counts: Counter[str] = Counter()
    group_dates_checked = 0

    for spot in spots:
        sid = str(spot["sid"])
        latest_ym = str(spot.get("latest_date") or "")
        latest_exact = str(spot.get("latest_date_exact") or "")
        exact_dates[latest_exact] += 1
        ym_counts[latest_ym] += 1

        c = load_content(sid)
        if c is None:
            missing_sdata.append(sid)
            continue

        own_time = str(c.get("Time") or str(c.get("Date") or "")[:6])
        own_date = str(c.get("Date") or "")
        tl_entries = [
            t for t in (c.get("TimeLine") or []) if isinstance(t, dict) and t.get("TimeLine")
        ]
        max_tl_ym = max([own_time] + [str(t.get("TimeLine")) for t in tl_entries])
        newest_tl = max(
            tl_entries,
            key=lambda t: (str(t.get("TimeLine") or ""), str(t.get("ID") or "")),
            default=None,
        )

        if own_date != latest_exact or own_time != latest_ym:
            own_date_mismatch.append(
                dict(sid=sid, sdata_date=own_date, spot_date=latest_exact, sdata_ym=own_time, spot_ym=latest_ym)
            )
        if max_tl_ym > own_time or (own_time and max_tl_ym > latest_ym):
            max_timeline_violations.append(
                dict(sid=sid, own_ym=own_time, max_timeline_ym=max_tl_ym, spot_ym=latest_ym)
            )
            upgrade_needed.append(
                dict(
                    sid=sid,
                    own_ym=own_time,
                    newest_timeline_sid=(newest_tl or {}).get("ID"),
                    newest_timeline_ym=(newest_tl or {}).get("TimeLine"),
                )
            )

        # Group consistency: chosen spot sid must have the max exact Date among
        # all captures belonging to the same physical spot (spot_sids).
        group_sids = [str(x) for x in (spot.get("spot_sids") or [sid])]
        group_dates_checked += 1
        max_group_date = latest_exact
        max_group_sid = sid
        for gsid in group_sids:
            gc = load_content(gsid)
            if gc is None:
                continue
            gdate = str(gc.get("Date") or "")
            if gdate > max_group_date:
                max_group_date = gdate
                max_group_sid = gsid
        if max_group_date > latest_exact:
            group_max_date_violations.append(
                dict(spot_sid=sid, spot_date=latest_exact, newer_sid=max_group_sid, newer_date=max_group_date)
            )

    fresh_202107 = ym_counts.get("202107", 0)
    old_201603 = ym_counts.get("201603", 0)
    old_201604 = ym_counts.get("201604", 0)
    other = len(spots) - fresh_202107 - old_201603 - old_201604

    strict_violations = len(max_timeline_violations) + len(group_max_date_violations) + len(own_date_mismatch)

    return dict(
        spots_total=len(spots),
        spots_by_latest_date_exact=dict(sorted(exact_dates.items())),
        spots_by_latest_date_ym=dict(sorted(ym_counts.items())),
        fresh_202107_stations=fresh_202107,
        old_201603_stations=old_201603,
        old_201604_stations=old_201604,
        old_201603_201604_stations=old_201603 + old_201604,
        other_stations=other,
        fresh_202107_fraction=_pct(fresh_202107, len(spots)),
        missing_sdata_count=len(missing_sdata),
        own_date_mismatch_count=len(own_date_mismatch),
        max_timeline_violations_count=len(max_timeline_violations),
        group_max_date_violations_count=len(group_max_date_violations),
        strict_timeline_violations=strict_violations,
        timeline_upgrade_needed_count=len(upgrade_needed),
        group_dates_checked=group_dates_checked,
        all_stations_use_max_timeline=strict_violations == 0,
    )


# --------------------------------------------------------------------------- #
# 2. Corridor selection + candidate wall simulation
# --------------------------------------------------------------------------- #


def _apply_globals(specs: list[dict[str, Any]], spacing: float, min_sep: float, tol: float, bonus: float) -> None:
    B.CORRIDOR_SPECS = [dict(s) for s in specs]
    B.CORRIDOR_MIN_SEP = min_sep
    B.CORRIDOR_TOL = tol
    B.CACHE_SELECT_BONUS_M = bonus


def select_with_config(
    specs: list[dict[str, Any]],
    spacing: float,
    min_sep: float,
    tol: float,
    bonus: float,
    cached_sids: set[str],
) -> list[B.Station]:
    """Run the pipeline's own ``select_stations`` with an in-memory config."""
    _apply_globals(specs, spacing, min_sep, tol, bonus)
    stations = B.load_fresh_stations()
    if stations is None:
        raise RuntimeError(f"missing freshness stations: {FRESH_LATEST_PATH}")
    return B.select_stations(stations, cached_sids=cached_sids, spacing=spacing)


def summarize_selection(
    selected: list[B.Station], walls: list[B.Wall], cached_sids: set[str]
) -> dict[str, Any]:
    st_by_corr = Counter(s.corridor for s in selected)
    dates_by_corr: dict[str, Counter[str]] = defaultdict(Counter)
    for s in selected:
        dates_by_corr[s.corridor][s.date[:6]] += 1

    walls_any: dict[str, set[int]] = defaultdict(set)
    walls_primary: dict[str, set[int]] = defaultdict(set)
    sf_any: dict[str, set[int]] = defaultdict(set)
    sf_primary: dict[str, set[int]] = defaultdict(set)
    for wi, w in enumerate(walls):
        for _, st, _, _ in w.candidates:
            walls_any[st.corridor].add(wi)
            if w.is_street_front:
                sf_any[st.corridor].add(wi)
        pk = w.candidates[0][1].corridor if w.candidates else ""
        walls_primary[pk].add(wi)
        if w.is_street_front:
            sf_primary[pk].add(wi)

    per_corridor: dict[str, Any] = {}
    all_keys = sorted(set(st_by_corr) | set(walls_any) | set(walls_primary))
    for key in all_keys:
        per_corridor[key] = dict(
            stations=st_by_corr.get(key, 0),
            stations_2021=sum(v for k, v in dates_by_corr.get(key, {}).items() if k >= "202107"),
            stations_2016=sum(v for k, v in dates_by_corr.get(key, {}).items() if k < "202107"),
            station_capture_months=dict(sorted(dates_by_corr.get(key, {}).items())),
            candidate_walls_primary=len(walls_primary.get(key, set())),
            candidate_walls_any_candidate=len(walls_any.get(key, set())),
            street_front_walls_primary=len(sf_primary.get(key, set())),
            street_front_walls_any_candidate=len(sf_any.get(key, set())),
        )

    return dict(
        selected_stations=len(selected),
        stations_2021=sum(1 for s in selected if B.is_new_capture(s)),
        stations_2016=sum(1 for s in selected if not B.is_new_capture(s)),
        stations_already_cached=sum(1 for s in selected if s.sid in cached_sids),
        stations_to_download=sum(1 for s in selected if s.sid not in cached_sids),
        selected_by_corridor=dict(sorted(st_by_corr.items())),
        candidate_walls=len(walls),
        candidate_street_front=sum(1 for w in walls if w.is_street_front),
        candidate_buildings=len({w.fid for w in walls}),
        per_corridor=per_corridor,
    )


def target_road_summary(per_corridor: dict[str, Any]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for spec in TARGET_ROAD_CORRIDORS:
        keys = spec["corridor_keys"]
        row = dict(
            road=spec["road"],
            corridor_keys=keys,
            stations=sum(per_corridor.get(k, {}).get("stations", 0) for k in keys),
            candidate_walls_primary=sum(per_corridor.get(k, {}).get("candidate_walls_primary", 0) for k in keys),
            candidate_walls_any_candidate=sum(
                per_corridor.get(k, {}).get("candidate_walls_any_candidate", 0) for k in keys
            ),
            street_front_walls_primary=sum(
                per_corridor.get(k, {}).get("street_front_walls_primary", 0) for k in keys
            ),
            street_front_walls_any_candidate=sum(
                per_corridor.get(k, {}).get("street_front_walls_any_candidate", 0) for k in keys
            ),
        )
        rows.append(row)
    return rows


def audit_adjacent_2021_branches(
    stations: list[B.Station],
    cached_sids: set[str],
    ir: dict[str, Any],
) -> dict[str, Any]:
    """Find 2021-07 stations outside the four main 2021 corridor boxes."""
    main_boxes = [
        s["box"] for s in RECOMMENDED_CORRIDOR_SPECS if s["key"] in {"spine_2021", "jianshe_2021", "guanyu_2021", "huling3_2021"}
    ]

    def in_any_box(st: B.Station) -> bool:
        return any(
            b["x_min"] <= st.x <= b["x_max"] and b["z_min"] <= st.z <= b["z_max"] for b in main_boxes
        )

    uncovered = [s for s in stations if B.is_new_capture(s) and not in_any_box(s)]
    uncovered_roads = Counter(s.road or "(unnamed)" for s in uncovered)

    # Measure incremental walls from adding the east-extension branch spec.
    base_specs = [s for s in RECOMMENDED_CORRIDOR_SPECS if s["key"] != "jianshe_east_2021"]
    sel_base = select_with_config(
        base_specs, RECOMMENDED_SPACING, RECOMMENDED_MIN_SEP, RECOMMENDED_TOL, RECOMMENDED_CACHE_BONUS_M, cached_sids
    )
    w_base, _ = B.collect_candidate_walls(ir, sel_base)
    sel_plus = select_with_config(
        RECOMMENDED_CORRIDOR_SPECS,
        RECOMMENDED_SPACING,
        RECOMMENDED_MIN_SEP,
        RECOMMENDED_TOL,
        RECOMMENDED_CACHE_BONUS_M,
        cached_sids,
    )
    w_plus, _ = B.collect_candidate_walls(ir, sel_plus)
    base_keys = {(w.fid, w.edge_index) for w in w_base}
    extra_walls = [w for w in w_plus if (w.fid, w.edge_index) not in base_keys]

    return dict(
        uncovered_2021_stations=len(uncovered),
        uncovered_2021_roads=dict(sorted(uncovered_roads.items())),
        uncovered_2021_spots=[
            dict(sid=s.sid, road=s.road or "(unnamed)", x=round(s.x, 1), z=round(s.z, 1), date=s.date)
            for s in sorted(uncovered, key=lambda s: (s.road, s.z))
        ],
        jianshe_east_spec_added_stations=len(sel_plus) - len(sel_base),
        jianshe_east_spec_added_candidate_walls=len(extra_walls),
        jianshe_east_spec_added_street_front_walls=sum(1 for w in extra_walls if w.is_street_front),
        jianshe_east_spec_added_buildings=len({w.fid for w in extra_walls}),
        jianshe_east_spec_selected_stations=sum(1 for s in sel_plus if s.corridor == "jianshe_east_2021"),
        jianshe_east_spec_candidate_walls=sum(
            1 for w in w_plus if any(st.corridor == "jianshe_east_2021" for _, st, _, _ in w.candidates)
        ),
        conclusion=(
            "Six adjacent unnamed 2021-07 stations lie on the 建设路 east extension "
            "(x≈928-993, z≈-345..-336), outside the requested 建设路 core span; adding "
            "jianshe_east_2021 captures their visible street-front walls while keeping "
            "strict 2021-07 freshness."
        ),
    )


# --------------------------------------------------------------------------- #
# 3. Panorama validation + z=4 tile download / stitch
# --------------------------------------------------------------------------- #


def validate_pano_file(path: Path, full_decode: bool = True) -> bool:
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


def validate_pano_cache(workers: int = 8, full_decode: bool = True) -> dict[str, Any]:
    files = sorted(PANOS_DIR.glob("*.jpg")) if PANOS_DIR.exists() else []
    valid: set[str] = set()
    invalid: list[dict[str, Any]] = []

    def check(p: Path):
        ok = validate_pano_file(p, full_decode=full_decode)
        return p, ok

    if files:
        with ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
            for p, ok in ex.map(check, files):
                if ok:
                    valid.add(p.stem)
                else:
                    try:
                        sz = p.stat().st_size
                    except OSError:
                        sz = -1
                    invalid.append(dict(file=p.name, size=sz))
    return dict(
        total_files=len(files),
        valid_4096x2048=len(valid),
        invalid_files=invalid,
        valid_sids=valid,
    )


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
        # Verify the written file decodes cleanly at 4096x2048 before swapping in.
        with Image.open(tmp_path) as check:
            if check.format != "JPEG" or check.size != (B.PANO_W, B.PANO_H):
                tmp_path.unlink(missing_ok=True)
                return False, f"bad stitched size {check.size}"
            check.load()
        os.replace(tmp_path, pano_path)
        return True, ""
    except Exception as exc:  # pragma: no cover - defensive
        return False, str(exc)


def prefetch_panos(
    stations: list[B.Station], workers: int = 32, stitch_workers: int = 8
) -> dict[str, Any]:
    """Download + stitch every selected station missing from the pano cache."""
    PANOS_DIR.mkdir(parents=True, exist_ok=True)
    TILES_DIR.mkdir(parents=True, exist_ok=True)

    pending = [st for st in stations if not validate_pano_file(PANOS_DIR / f"{st.sid}.jpg", full_decode=False)]
    todo: list[tuple[str, int, int, Path]] = []
    for st in pending:
        tdir = TILES_DIR / st.sid
        tdir.mkdir(parents=True, exist_ok=True)
        for r in range(B.TILE_ROWS):
            for c in range(B.TILE_COLS):
                fp = tdir / f"{r}_{c}.jpg"
                if fp.exists() and fp.stat().st_size > 256:
                    continue
                todo.append((st.sid, r, c, fp))

    print(
        f"[prefetch] {len(stations) - len(pending)} already cached, {len(pending)} to download "
        f"({len(todo)} tiles, {workers} workers)",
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

    # Stitch downloaded panos (parallel; each canvas is ~25 MB).
    downloaded: list[str] = []
    failed: list[dict[str, Any]] = []

    def do_stitch(st: B.Station):
        tdir = TILES_DIR / st.sid
        pano_path = PANOS_DIR / f"{st.sid}.jpg"
        ok, err = _stitch_pano(st.sid, tdir, pano_path)
        shutil.rmtree(tdir, ignore_errors=True)
        return st.sid, ok, err

    if pending:
        with ThreadPoolExecutor(max_workers=stitch_workers) as ex:
            futs = {ex.submit(do_stitch, st): st for st in pending}
            for fut in as_completed(futs):
                sid, ok, err = fut.result()
                if ok:
                    downloaded.append(sid)
                else:
                    failed.append(dict(sid=sid, error=err))

    # Ensure every temp tile dir for our selected sids is removed.
    for st in stations:
        tdir = TILES_DIR / st.sid
        if tdir.exists():
            shutil.rmtree(tdir, ignore_errors=True)
    remaining_dirs = [p.name for p in TILES_DIR.iterdir() if p.is_dir()] if TILES_DIR.exists() else []

    # Verify every downloaded pano decodes cleanly at 4096x2048.
    bad_downloads = [
        sid
        for sid in downloaded
        if not validate_pano_file(PANOS_DIR / f"{sid}.jpg", full_decode=True)
    ]
    print(
        f"[prefetch] stitched {len(downloaded)} panos, {len(failed)} failed, "
        f"{len(bad_downloads)} bad decode, {time.time() - t0:.1f}s; "
        f"remaining temp dirs={len(remaining_dirs)}",
        flush=True,
    )
    return dict(
        pending_stations=len(pending),
        tiles_requested=len(todo),
        tile_failures=tile_failures,
        downloaded_ok=len(downloaded),
        download_failed=len(failed),
        failed_details=failed,
        bad_decode_after_save=bad_downloads,
        downloaded_sids=sorted(downloaded),
        temp_tile_dirs_remaining=remaining_dirs,
        elapsed_s=round(time.time() - t0, 1),
    )


# --------------------------------------------------------------------------- #
# 4. Optional in-memory facade projection / atlas packing estimate
# --------------------------------------------------------------------------- #


def _estimate_webp_bytes(atlases: list[Any], quality: int) -> int:
    total = 0
    for arr in atlases:
        buf = io.BytesIO()
        Image.fromarray(arr).save(buf, "WEBP", quality=quality, method=4)
        total += buf.tell()
    return total


def estimate_facades(
    selected: list[B.Station], walls: list[B.Wall], panos_map: dict[str, Path]
) -> dict[str, Any]:
    """Run the existing raycast/quality-gate pipeline in memory (writes nothing)."""
    for st in selected:
        B.enrich_station_from_sdata(st)
    t0 = time.time()
    accepted, proj_stats = B.project_all_walls(walls, panos_map)
    ym_dist = dict(sorted(Counter(a["captureDate"][:6] for a in accepted).items()))
    date_dist = dict(sorted(Counter(a["captureDate"] for a in accepted).items()))
    corridor_dist = dict(sorted(Counter(a.get("corridor") or "unknown" for a in accepted).items()))
    road_dist = dict(sorted(Counter(a.get("road") or "(none)" for a in accepted).items()))
    capture_year = dict(
        sorted(
            Counter(
                "2021-07" if a["captureDate"][:6] >= "202107" else f"{a['captureDate'][:4]}-{a['captureDate'][4:6]}"
                for a in accepted
            ).items()
        )
    )
    print(
        f"[estimate] accepted {len(accepted)}/{len(walls)} facades in {time.time() - t0:.1f}s; "
        f"capture months={ym_dist}; strict violations={proj_stats['strict_freshness_violations']}",
        flush=True,
    )

    pack_info: dict[str, Any] = {}
    for n_atl in (6, 7):
        atlases, placed, dropped = B.pack_into_atlases(accepted, max_atlases=n_atl)
        packed_ym = dict(sorted(Counter(p["captureDate"][:6] for p in placed).items()))
        packed_corr = dict(sorted(Counter(p.get("corridor") or "unknown" for p in placed).items()))
        q84 = _estimate_webp_bytes(atlases, 84)
        q82 = _estimate_webp_bytes(atlases, 82)
        pack_info[f"max_atlases_{n_atl}"] = dict(
            atlas_count=len(atlases),
            packed_facades=len(placed),
            accepted_but_unpacked=len(accepted) - len(placed),
            dropped_facades=dropped,
            packed_capture_months=packed_ym,
            packed_by_corridor=packed_corr,
            estimated_webp_bytes_q84=q84,
            estimated_webp_mb_q84=round(q84 / 1024 / 1024, 2),
            estimated_webp_bytes_q82=q82,
            estimated_webp_mb_q82=round(q82 / 1024 / 1024, 2),
            within_4_5mb_at_q84=q84 <= B.MAX_TOTAL_BYTES,
            within_4_5mb_at_q82=q82 <= B.MAX_TOTAL_BYTES,
        )

    return dict(
        walls_considered=len(walls),
        accepted_facades=len(accepted),
        accepted_street_front=sum(1 for a in accepted if a.get("isStreetFront")),
        accepted_by_corridor=corridor_dist,
        accepted_by_building_road=road_dist,
        capture_month_distribution=ym_dist,
        capture_date_distribution=date_dist,
        capture_year_breakdown=capture_year,
        strict_freshness_violations=proj_stats["strict_freshness_violations"],
        legacy_fallbacks_after_2021_reject=proj_stats["legacy_fallbacks_after_2021_reject"],
        rejects_logged=proj_stats["rejected_logged"],
        pack_estimates=pack_info,
        elapsed_s=round(time.time() - t0, 1),
        note="In-memory estimate using current quality gates; no atlas/manifest files were written.",
    )


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--workers", type=int, default=32, help="tile download threads (default 32)")
    ap.add_argument("--stitch-workers", type=int, default=8, help="parallel pano stitching threads")
    ap.add_argument("--spacing", type=float, default=RECOMMENDED_SPACING, help="recommended corridor spacing (m)")
    ap.add_argument("--min-sep", type=float, default=RECOMMENDED_MIN_SEP, help="recommended CORRIDOR_MIN_SEP (m)")
    ap.add_argument("--tol", type=float, default=RECOMMENDED_TOL, help="recommended CORRIDOR_TOL (m)")
    ap.add_argument("--bonus", type=float, default=RECOMMENDED_CACHE_BONUS_M, help="cache select bonus (m)")
    ap.add_argument("--audit-only", action="store_true", help="skip pano prefetch")
    ap.add_argument("--skip-facade-estimate", action="store_true", help="skip in-memory facade projection")
    ap.add_argument("--report", type=Path, default=REPORT_PATH, help="output JSON report path")
    args = ap.parse_args(argv)

    t_start = time.time()
    CACHE_ROOT.mkdir(parents=True, exist_ok=True)

    # --- 1. Freshness audit ------------------------------------------------
    spots = _json_read(FRESH_LATEST_PATH)
    print(f"[audit] loaded {len(spots)} latest-per-spot stations", flush=True)
    freshness = audit_freshness(spots)
    print(
        f"[audit] freshness: 202107={freshness['fresh_202107_stations']} "
        f"201603={freshness['old_201603_stations']} 201604={freshness['old_201604_stations']} "
        f"other={freshness['other_stations']}; strict_timeline_violations={freshness['strict_timeline_violations']} "
        f"timeline_upgrade_needed={freshness['timeline_upgrade_needed_count']}",
        flush=True,
    )

    # --- 2. IR + stations + cached panos -----------------------------------
    ir = B.load_ir()
    # Capture the current (pre-expansion) config before patching in memory.
    current_specs = [dict(s) for s in B.CORRIDOR_SPECS]
    current_spacing = B.CORRIDOR_SPACING
    current_tol = B.CORRIDOR_TOL
    current_min_sep = B.CORRIDOR_MIN_SEP
    current_bonus = B.CACHE_SELECT_BONUS_M

    cache_before = validate_pano_cache()
    cached_before = cache_before["valid_sids"]
    print(
        f"[audit] cached panos before: {cache_before['valid_4096x2048']} valid / "
        f"{cache_before['total_files']} files ({len(cache_before['invalid_files'])} invalid)",
        flush=True,
    )

    # --- 3. Baseline simulation --------------------------------------------
    base_sel = select_with_config(
        current_specs, current_spacing, current_min_sep, current_tol, current_bonus, cached_before
    )
    base_walls, _ = B.collect_candidate_walls(ir, base_sel)
    base_summary = summarize_selection(base_sel, base_walls, cached_before)
    print(
        f"[sim] current specs: {base_summary['selected_stations']} stations -> "
        f"{base_summary['candidate_walls']} candidate walls "
        f"({base_summary['candidate_street_front']} street-front), "
        f"{base_summary['candidate_buildings']} buildings",
        flush=True,
    )

    # --- 4. Expanded simulation + spacing sweep ----------------------------
    exp_sel = select_with_config(
        RECOMMENDED_CORRIDOR_SPECS, args.spacing, args.min_sep, args.tol, args.bonus, cached_before
    )
    exp_walls, _ = B.collect_candidate_walls(ir, exp_sel)
    exp_summary = summarize_selection(exp_sel, exp_walls, cached_before)
    exp_summary["target_road_summary"] = target_road_summary(exp_summary["per_corridor"])
    print(
        f"[sim] expanded specs (spacing={args.spacing}, min_sep={args.min_sep}): "
        f"{exp_summary['selected_stations']} stations ({exp_summary['stations_2021']} 2021 / "
        f"{exp_summary['stations_2016']} 2016; {exp_summary['stations_already_cached']} cached, "
        f"{exp_summary['stations_to_download']} to download) -> "
        f"{exp_summary['candidate_walls']} candidate walls "
        f"({exp_summary['candidate_street_front']} street-front), "
        f"{exp_summary['candidate_buildings']} buildings",
        flush=True,
    )
    print(f"[sim] per corridor: {json.dumps(exp_summary['per_corridor'], ensure_ascii=False)}", flush=True)

    sweep_rows: list[dict[str, Any]] = []
    for sp, sep in ((20.0, 10.0), (20.0, 11.0), (19.0, 10.0), (18.0, 10.0), (18.0, 11.0), (16.0, 10.0)):
        sel_s = select_with_config(
            RECOMMENDED_CORRIDOR_SPECS, sp, sep, args.tol, args.bonus, cached_before
        )
        w_s, _ = B.collect_candidate_walls(ir, sel_s)
        row = dict(
            spacing=sp,
            min_sep=sep,
            selected_stations=len(sel_s),
            stations_to_download=sum(1 for s in sel_s if s.sid not in cached_before),
            candidate_walls=len(w_s),
            candidate_street_front=sum(1 for w in w_s if w.is_street_front),
            candidate_buildings=len({w.fid for w in w_s}),
        )
        sweep_rows.append(row)
        print(
            f"[sim] sweep spacing={sp} min_sep={sep}: stations={row['selected_stations']} "
            f"walls={row['candidate_walls']} sf={row['candidate_street_front']}",
            flush=True,
        )

    adjacent = audit_adjacent_2021_branches(B.load_fresh_stations(), cached_before, ir)
    # Restore recommended globals consumed by later simulation/projection.
    _apply_globals(RECOMMENDED_CORRIDOR_SPECS, args.spacing, args.min_sep, args.tol, args.bonus)

    # --- 5. Prefetch new panos ---------------------------------------------
    prefetch_info: dict[str, Any] = dict(skipped=bool(args.audit_only))
    cache_after = cache_before
    final_sel = exp_sel
    final_walls = exp_walls
    final_summary = exp_summary
    if not args.audit_only:
        # Prefer cached stations (CACHE_SELECT_BONUS_M) means adding newly
        # downloaded panos can shift a few picks on the next selection pass.
        # Iterate prefetch -> reselect until every selected station is cached
        # (normally 2 rounds; never more than MAX_PREFETCH_ROUNDS).
        MAX_PREFETCH_ROUNDS = 5
        rounds: list[dict[str, Any]] = []
        all_downloaded: list[str] = []
        all_failed: list[dict[str, Any]] = []
        all_bad_decode: list[str] = []
        total_tiles_requested = 0
        total_tile_failures = 0
        remaining_dirs: list[str] = []
        cur_cached = cached_before
        cur_selection = exp_sel
        for round_i in range(1, MAX_PREFETCH_ROUNDS + 1):
            missing_now = [s for s in cur_selection if s.sid not in cur_cached]
            print(
                f"[prefetch] round {round_i}: selection={len(cur_selection)} missing={len(missing_now)}",
                flush=True,
            )
            if not missing_now:
                break
            res = prefetch_panos(missing_now, workers=args.workers, stitch_workers=args.stitch_workers)
            cache_after = validate_pano_cache()
            cur_cached = cache_after["valid_sids"]
            all_downloaded.extend(res["downloaded_sids"])
            all_failed.extend(res["failed_details"])
            all_bad_decode.extend(res["bad_decode_after_save"])
            total_tiles_requested += res["tiles_requested"]
            total_tile_failures += res["tile_failures"]
            remaining_dirs = res["temp_tile_dirs_remaining"]
            rounds.append(
                dict(
                    round=round_i,
                    missing_before=len(missing_now),
                    tiles_requested=res["tiles_requested"],
                    tile_failures=res["tile_failures"],
                    downloaded_ok=res["downloaded_ok"],
                    download_failed=res["download_failed"],
                    bad_decode_after_save=len(res["bad_decode_after_save"]),
                    cached_valid_after=cache_after["valid_4096x2048"],
                    elapsed_s=res["elapsed_s"],
                )
            )
            cur_selection = select_with_config(
                RECOMMENDED_CORRIDOR_SPECS, args.spacing, args.min_sep, args.tol, args.bonus, cur_cached
            )

        cache_after = validate_pano_cache()
        cur_cached = cache_after["valid_sids"]
        post_sel = cur_selection
        post_missing = [s.sid for s in post_sel if s.sid not in cur_cached]
        post_walls, _ = B.collect_candidate_walls(ir, post_sel)
        post_summary = summarize_selection(post_sel, post_walls, cur_cached)
        post_summary["target_road_summary"] = target_road_summary(post_summary["per_corridor"])
        print(
            f"[audit] cached panos after: {cache_after['valid_4096x2048']} valid / "
            f"{cache_after['total_files']} files ({len(cache_after['invalid_files'])} invalid)",
            flush=True,
        )
        prefetch_info = dict(
            skipped=False,
            cached_valid_before=len(cached_before),
            cached_files_before=cache_before["total_files"],
            cached_valid_after=cache_after["valid_4096x2048"],
            cached_files_after=cache_after["total_files"],
            invalid_after=len(cache_after["invalid_files"]),
            initial_selected_to_download=exp_summary["stations_to_download"],
            rounds=rounds,
            tiles_requested_total=total_tiles_requested,
            tile_failures_total=total_tile_failures,
            downloaded_ok=len(all_downloaded),
            download_failed=len(all_failed),
            failed_details=all_failed,
            bad_decode_after_save=all_bad_decode,
            downloaded_sids=sorted(all_downloaded),
            temp_tile_dirs_remaining=remaining_dirs,
            elapsed_s=round(sum(r["elapsed_s"] for r in rounds), 1),
            post_prefetch_selection=dict(
                selected_stations=post_summary["selected_stations"],
                selected_already_cached=post_summary["stations_already_cached"],
                missing_selected=len(post_missing),
                missing_selected_sids=post_missing[:20],
                candidate_walls=post_summary["candidate_walls"],
                candidate_street_front=post_summary["candidate_street_front"],
                candidate_buildings=post_summary["candidate_buildings"],
                selection_stable=len(post_missing) == 0,
            ),
        )
        final_sel, final_walls, final_summary = post_sel, post_walls, post_summary
        print(
            f"[sim] post-prefetch stable: selected={post_summary['selected_stations']} "
            f"(missing={len(post_missing)}) walls={post_summary['candidate_walls']} "
            f"sf={post_summary['candidate_street_front']}",
            flush=True,
        )

    # --- 6. In-memory facade projection estimate ---------------------------
    facade_estimate: dict[str, Any] | None = None
    if not args.skip_facade_estimate:
        if args.audit_only:
            print("[estimate] skipped (--audit-only)", flush=True)
        else:
            panos_map = {
                st.sid: PANOS_DIR / f"{st.sid}.jpg"
                for st in final_sel
                if (PANOS_DIR / f"{st.sid}.jpg").exists()
            }
            if len(panos_map) < len(final_sel):
                print(
                    f"[estimate] skipping: only {len(panos_map)}/{len(final_sel)} selected panos cached",
                    flush=True,
                )
            else:
                facade_estimate = estimate_facades(final_sel, final_walls, panos_map)

    # --- 7. Report ---------------------------------------------------------
    report = dict(
        generated_at=datetime.now(timezone.utc).isoformat(),
        worker="W1-SV-Audit-And-Prefetch",
        repo_root=str(REPO_ROOT),
        cache_root=str(CACHE_ROOT),
        freshness_audit=freshness,
        current_pipeline=dict(
            corridor_spacing=current_spacing,
            corridor_tol=current_tol,
            corridor_min_sep=current_min_sep,
            cache_select_bonus_m=current_bonus,
            corridor_specs=current_specs,
            **base_summary,
        ),
        expanded_simulation=dict(
            recommended=dict(
                corridor_spacing=args.spacing,
                corridor_tol=args.tol,
                corridor_min_sep=args.min_sep,
                cache_select_bonus_m=args.bonus,
                corridor_specs=RECOMMENDED_CORRIDOR_SPECS,
                **exp_summary,
            ),
            post_prefetch=final_summary,
            spacing_sweep=sweep_rows,
            adjacent_2021_branch_analysis=adjacent,
        ),
        panorama_prefetch=prefetch_info,
        facade_projection_estimate=facade_estimate,
        elapsed_s=round(time.time() - t_start, 1),
    )
    _write_report(report, args.report)
    print(f"[done] report -> {args.report} ({report['elapsed_s']}s)", flush=True)

    # Concise terminal summary.
    print("\n=== W1 coverage audit summary ===")
    print(
        f"freshness: strict_timeline_violations={freshness['strict_timeline_violations']} "
        f"timeline_upgrade_needed={freshness['timeline_upgrade_needed_count']} "
        f"(202107={freshness['fresh_202107_stations']}, 201603/04={freshness['old_201603_201604_stations']})"
    )
    print(
        f"baseline: {base_summary['selected_stations']} stations -> {base_summary['candidate_walls']} walls "
        f"({base_summary['candidate_street_front']} street-front)"
    )
    print(
        f"expanded: {exp_summary['selected_stations']} stations -> {exp_summary['candidate_walls']} walls "
        f"({exp_summary['candidate_street_front']} street-front)"
    )
    if not args.audit_only:
        print(
            f"panos: {prefetch_info['cached_valid_before']} -> {prefetch_info['cached_valid_after']} valid 4096x2048 "
            f"(downloaded {prefetch_info['downloaded_ok']}, failed {prefetch_info['download_failed']})"
        )
    if facade_estimate:
        print(
            f"facade estimate: {facade_estimate['accepted_facades']} accepted; "
            f"6-atlas packed={facade_estimate['pack_estimates']['max_atlases_6']['packed_facades']}, "
            f"7-atlas packed={facade_estimate['pack_estimates']['max_atlases_7']['packed_facades']}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
