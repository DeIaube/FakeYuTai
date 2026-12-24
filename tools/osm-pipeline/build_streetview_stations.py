#!/usr/bin/env python3
"""Build public/assets/streetview-stations.json from verified local Baidu sdata.

Sources (read-only):
  * /tmp/yutai-sv-freshness/latest_yutai_stations.json  (2,638 latest-per-spot stations)
  * /tmp/yutai-sv-freshness/sdata/<sid>.json           (raw sdata: Date, MoveDir, Heading, TimeLine)
  * config/region.toml                                 (canonical origin + AEQD projection)
  * public/data/yutai-ir.json.gz                       (bounds + intersections)

Algorithm:
  1. Recompute WGS-84 (lon, lat) from each station's BD09MC coordinate using the
     canonical conversion helpers in verify_real_streetscape.py, then AEQD local
     (x, z) using the origin read dynamically from config/region.toml.
  2. Read the exact Baidu ``MoveDir`` bearing (fallback ``Heading``) and exact
     ``Date`` from the cached raw sdata for every station.
  3. Run the verifier's freshness audit and drop every pre-2021-07 station where
     a newer capture is known (same sid / nearby 2021 same-corridor station /
     known 2021 corridor range / sdata TimeLine maximum).
  4. Select a balanced ~1,120-station citywide index:
       - the 24 embedded PiP key stations from src/ui/streetviewReference.ts
       - every verified 2021-07+ station
       - the 2019-08 outlier spots
       - nearest safe station for each City IR intersection
       - evenly spaced corridor coverage for every named road
       - farthest-point spatial fill over the remaining safe pool
  5. Write compact JSON (sid, x, z, lon, lat, roadName, captureDate, moveDir, headingDeg)
     and self-audit against the verifier gates.
"""

from __future__ import annotations

import json
import math
import re
import sys
import tomllib
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import verify_real_streetscape as V  # noqa: E402

OUT_PATH = REPO_ROOT / "public" / "assets" / "streetview-stations.json"
REGION_PATH = REPO_ROOT / "config" / "region.toml"
REFERENCE_TS = REPO_ROOT / "src" / "ui" / "streetviewReference.ts"

FRESHNESS_DIR = Path("/tmp/yutai-sv-freshness")
LATEST_INDEX = FRESHNESS_DIR / "latest_yutai_stations.json"
FRESHNESS_SDATA_DIR = FRESHNESS_DIR / "sdata"
CACHE_SDATA_DIR = Path("/tmp/yutai-sv-cache/sdata")

TARGET_TOTAL = 1120
CORRIDOR_SPACING_M = 30.0
INTERSECTION_MAX_DIST_M = 80.0
UNNAMED_ROAD = "未命名道路"


def load_raw_sdata(sid: str) -> dict[str, Any] | None:
    for base in (FRESHNESS_SDATA_DIR, CACHE_SDATA_DIR):
        path = base / f"{sid}.json"
        if not path.is_file():
            continue
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        content = doc.get("content") if isinstance(doc, dict) else None
        if isinstance(content, list) and content and isinstance(content[0], dict):
            return content[0]
        if isinstance(content, dict):
            return content
    return None


def embedded_sids() -> list[str]:
    text = REFERENCE_TS.read_text(encoding="utf-8")
    return re.findall(r"sid:\s*'([^']+)'", text)


def build_candidate_pool(region: dict[str, Any], ctx: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, Any]]:
    proj: V.Projection = ctx["proj"]
    latest = json.loads(LATEST_INDEX.read_text(encoding="utf-8"))
    raw_by_sid: dict[str, dict[str, Any]] = {}
    for rec in latest:
        sid = rec["sid"]
        raw = load_raw_sdata(sid)
        if raw is not None:
            raw_by_sid[sid] = raw

    index = V.load_local_station_index(
        proj=proj,
        explicit_paths=[],
        pipeline_dir=REPO_ROOT / "tools" / "streetview-pipeline",
    )
    road_freshness = V.load_road_freshness()

    candidates: list[dict[str, Any]] = []
    seen: set[str] = set()
    for rec in latest:
        sid = rec["sid"]
        if sid in seen:
            continue
        seen.add(sid)
        raw = raw_by_sid.get(sid) or {}
        date = V.normalize_capture_date(raw.get("Date")) or V.normalize_capture_date(rec.get("latest_date_exact"))
        if not date:
            continue
        heading_raw = raw.get("MoveDir")
        if heading_raw is None:
            heading_raw = raw.get("Heading")
        if heading_raw is None:
            heading_raw = rec.get("heading")
        try:
            heading = float(heading_raw)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(heading) or not (0.0 <= heading <= 360.0):
            continue
        lon, lat = V.bd09mc_to_wgs84(float(rec["bd09mc_x"]), float(rec["bd09mc_y"]))
        x, z = proj.to_local(lon, lat)
        road = (rec.get("road_name") or "").strip() or UNNAMED_ROAD
        candidates.append(
            {
                "sid": sid,
                "x": round(x, 2),
                "z": round(z, 2),
                "lon": round(lon, 6),
                "lat": round(lat, 6),
                "roadName": road,
                "captureDate": date,
                "moveDir": round(heading, 2),
                "headingDeg": round(heading, 2),
            }
        )

    normalized = [V.normalize_station(item, idx) for idx, item in enumerate(candidates)]
    assert all(not r["issues"] for r in normalized), "invalid candidate station fields"
    _, violations = V.audit_freshness(normalized, index=index, road_freshness=road_freshness)
    violating_sids = {v["sid"] for v in violations}
    safe = [c for c in candidates if c["sid"] not in violating_sids]
    stats = {
        "latest_total": len(latest),
        "raw_sdata_loaded": len(raw_by_sid),
        "candidates": len(candidates),
        "freshness_dropped": len(candidates) - len(safe),
        "violating_sids_sample": sorted(violating_sids)[:8],
    }
    return safe, ctx, stats


def select_stations(safe: list[dict[str, Any]], ctx: dict[str, Any]) -> list[dict[str, Any]]:
    by_sid = {c["sid"]: c for c in safe}
    selected: dict[str, dict[str, Any]] = {}

    def add(rec: dict[str, Any] | None) -> bool:
        if rec is None or rec["sid"] in selected:
            return False
        selected[rec["sid"]] = rec
        return True

    # 1) Embedded 24 PiP key stations.
    emb = [by_sid[sid] for sid in embedded_sids() if sid in by_sid]
    for rec in emb:
        add(rec)
    embedded_count = len(selected)

    # 2) All verified 2021-07+ stations + 2019-08 outlier captures.
    for rec in safe:
        ym = rec["captureDate"][:6]
        if ym >= "202107" or ym.startswith("2019"):
            add(rec)

    # 3) Nearest safe station to every City IR intersection.
    for inter in ctx["ir"].get("intersections", []):
        pos = inter.get("position")
        if not isinstance(pos, (list, tuple)) or len(pos) < 2:
            continue
        ix, iz = float(pos[0]), float(pos[1])
        best = None
        best_d = INTERSECTION_MAX_DIST_M
        for rec in safe:
            if rec["sid"] in selected:
                continue
            d = math.hypot(rec["x"] - ix, rec["z"] - iz)
            if d <= best_d:
                best_d = d
                best = rec
        if best is not None:
            add(best)

    # 4) Evenly spaced coverage for every named road (respecting already-selected stations on that road).
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for rec in safe:
        if rec["roadName"] != UNNAMED_ROAD:
            groups[rec["roadName"]].append(rec)
    for road in sorted(groups):
        members = groups[road]
        xs = [m["x"] for m in members]
        zs = [m["z"] for m in members]
        axis = "x" if (max(xs) - min(xs)) >= (max(zs) - min(zs)) else "z"
        members_sorted = sorted(members, key=lambda m: (m[axis], m["sid"]))
        taken = sorted(selected[m["sid"]][axis] for m in members if m["sid"] in selected)
        for rec in members_sorted:
            if rec["sid"] in selected:
                continue
            pos = rec[axis]
            if any(abs(pos - t) < CORRIDOR_SPACING_M for t in taken):
                continue
            add(rec)
            taken.append(pos)
            taken.sort()

    # 5) Farthest-point spatial fill over the remaining safe pool.
    remaining = [c for c in safe if c["sid"] not in selected]
    if remaining and len(selected) < TARGET_TOTAL:
        xs_sel = [r["x"] for r in selected.values()]
        zs_sel = [r["z"] for r in selected.values()]
        min_d = []
        for rec in remaining:
            best = min((math.hypot(rec["x"] - sx, rec["z"] - sz) for sx, sz in zip(xs_sel, zs_sel)), default=0.0)
            min_d.append(best)
        order = sorted(range(len(remaining)), key=lambda i: (-min_d[i], remaining[i]["sid"]))
        active = list(order)
        while len(selected) < TARGET_TOTAL and active:
            # Pick the active candidate with the largest distance to the selected set.
            best_i = max(active, key=lambda i: (min_d[i], remaining[i]["sid"]))
            active.remove(best_i)
            rec = remaining[best_i]
            add(rec)
            for i in active:
                d = math.hypot(remaining[i]["x"] - rec["x"], remaining[i]["z"] - rec["z"])
                if d < min_d[i]:
                    min_d[i] = d

    out = sorted(selected.values(), key=lambda c: c["sid"])
    return out


def write_output(stations: list[dict[str, Any]]) -> int:
    doc = {"stations": stations}
    text = json.dumps(doc, ensure_ascii=False, separators=(",", ":"))
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(text, encoding="utf-8")
    return len(text.encode("utf-8"))


def main() -> int:
    region = tomllib.load(REGION_PATH.open("rb"))
    ir_path = V.resolve_ir_path(None)
    if ir_path is None:
        raise SystemExit("City IR not found")
    ctx = V.load_ir_context(ir_path, region)
    proj: V.Projection = ctx["proj"]

    safe, ctx, stats = build_candidate_pool(region, ctx)
    stations = select_stations(safe, ctx)
    size_bytes = write_output(stations)

    # ----- Self-audit (mirrors the verifier gates) -----
    norms = [V.normalize_station(rec, idx) for idx, rec in enumerate(stations)]
    invalid = [n for n in norms if n["issues"]]
    sids = [s["sid"] for s in stations]
    dup_sids = [sid for sid, n in Counter(sids).items() if n > 1]
    coord_report, _ = V.audit_coordinates(
        norms, label="station", id_field="sid", proj=proj,
        urban_bounds=ctx["horizon_bounds"], core_bounds=ctx["core_bounds"],
    )
    dist = V.audit_station_distribution(norms, core_bounds=ctx["core_bounds"], urban_bounds=ctx["horizon_bounds"])
    index = V.load_local_station_index(proj=proj, explicit_paths=[], pipeline_dir=REPO_ROOT / "tools" / "streetview-pipeline")
    road_freshness = V.load_road_freshness()
    freshness, violations = V.audit_freshness(norms, index=index, road_freshness=road_freshness)
    emb_missing = [sid for sid in embedded_sids() if sid not in set(sids)]

    print("=== streetview-stations.json build summary ===")
    print("path:", OUT_PATH)
    print("bytes:", size_bytes, f"({size_bytes/1024:.1f} KiB) | limit 358,400")
    print("station_count:", len(stations))
    print("unique_sids:", len(set(sids)), "| duplicate_sids:", dup_sids)
    print("invalid_fields:", len(invalid))
    print("captureDate histogram:", dict(sorted(Counter(s["captureDate"] for s in stations).items(), reverse=True)))
    print("2021-07+ count:", sum(1 for s in stations if s["captureDate"][:6] >= "202107"))
    print("roadName histogram top15:", Counter(s["roadName"] for s in stations).most_common(15))
    print("moveDir non-zero:", sum(1 for s in stations if s["moveDir"] != 0.0), "/", len(stations))
    print("embedded sids included:", len(embedded_sids()) - len(emb_missing), "/", len(embedded_sids()))
    print("max projection residual (m):", coord_report["residual_max_m"], "| p95:", coord_report["residual_p95_m"])
    print("coordinate gate passes:", V.coordinate_gate_pass(coord_report))
    print("distribution:", f"{dist['occupied_cells']}/{dist['total_cells']} cells, entropy {dist['grid']['normalized_entropy']}, "
          f"max share {dist['grid']['max_cell_share']}, inside core {dist['inside_core_ratio']*100:.1f}%, "
          f"spans {dist['bbox_local']['span_x_core_ratio']}x/{dist['bbox_local']['span_z_core_ratio']}x, ok={dist['distribution_ok']}")
    print("freshness violations:", len(violations))
    print("build stats:", stats)

    assert size_bytes <= V.STATION_MAX_BYTES, "file size over budget"
    assert V.STATION_MIN_COUNT <= len(stations) <= V.STATION_MAX_COUNT, "station count out of range"
    assert not invalid, f"invalid station fields: {len(invalid)}"
    assert not dup_sids, "duplicate sids"
    assert not emb_missing, f"missing embedded sids: {emb_missing}"
    assert V.coordinate_gate_pass(coord_report), "coordinate gate failed"
    assert dist["distribution_ok"], f"distribution gate failed: {dist['reasons']}"
    assert not violations, f"freshness violations: {len(violations)}"
    assert coord_report["residual_max_m"] is not None and coord_report["residual_max_m"] < 0.5, "residual > 0.5 m"
    print("SELF-AUDIT: PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
