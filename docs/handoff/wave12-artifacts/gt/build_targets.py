#!/usr/bin/env python3
"""Build the 40-target real Baidu Streetview ground-truth spec.

Outputs /tmp/yutai-real-streetview-gt/targets.json:
  * shot_01 .. shot_22  — the 22 `audit:bot` audit shots from
    scripts/robot-cyclist.mjs (exact camera poses derived from
    dist/audit-shots/audit-report.json + the app's camera-rig constants).
  * corridor_01 .. corridor_18 — 18 core player cycling corridor checkpoints
    whose road coordinates are interpolated from public/data/yutai-ir.json.gz.

Read-only with respect to the repository. Writes ONLY under
/tmp/yutai-real-streetview-gt/.

Conventions (documented into targets.json):
  * worldX / worldZ  : local ENU metres (x east, z south — same as IR + scene)
  * yawDeg           : app / Three.js yaw in degrees (0 = north / -Z,
                       -90 = east / +X, +90 = west / -X, +/-180 = south / +Z)
  * pitchDeg         : vertical look angle in degrees, positive = up
  * fovDeg           : vertical FOV in degrees (Three.js PerspectiveCamera.fov)
  * bearingDeg       : compass bearing 0=N, 90=E, 180=S, 270=W (= -yawDeg mod 360)
"""

from __future__ import annotations

import gzip
import json
import math
import sys
from pathlib import Path

REPO = Path("/Users/bytedance/project/bike-around-yutai")
OUT_ROOT = Path("/tmp/yutai-real-streetview-gt")
REPORT_PATH = REPO / "dist" / "audit-shots" / "audit-report.json"
SHOTS_DIR = REPO / "dist" / "audit-shots"
IR_PATH = REPO / "public" / "data" / "yutai-ir.json.gz"
TARGETS_PATH = OUT_ROOT / "targets.json"

# --- camera-rig constants (src/camera/cameraRig.ts) -----------------------
FIRST_PERSON_FOV = 72.0
ORBIT_FOV = 58.0
EYE_HEIGHT = 1.52
FIRST_PERSON_PITCH = -0.06          # rad, first-person default downward glance
DEFAULT_ORBIT_DISTANCE = 5.25
DEFAULT_ORBIT_PITCH = 0.23          # rad
DEFAULT_ORBIT_YAW_OFFSET = 0.175    # rad
ORBIT_TARGET_HEIGHT = 1.24          # target y = state.y + 1.24
RESUME_UPDATE_DT = 0.016            # resumeBikeCamera() -> cameraRig.update(0.016)
FIRST_PITCH_LAMBDA = 16.0

PITCH_STREET_ANCHOR = 4.0           # street-level framing for ground-anchored views
FOV_STREET_ANCHOR = 72.0

OUTPUT_W, OUTPUT_H = 1280, 720


def norm_deg(a: float) -> float:
    """Normalize degrees to (-180, 180]."""
    a = (a + 180.0) % 360.0 - 180.0
    return 180.0 if a == -180.0 else a


def bearing_from_yaw(yaw_deg: float) -> float:
    """Compass bearing (0=N, 90=E) for an app yaw (0=N, -90=E)."""
    return (-yaw_deg) % 360.0


def yaw_from_delta(dx: float, dz: float) -> float:
    """App yaw (rad) for a horizontal look vector (dx east, dz south)."""
    return math.atan2(-dx, -dz)


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def load_ir():
    with gzip.open(IR_PATH, "rt", encoding="utf-8") as fh:
        return json.load(fh)


def road_by_id(ir, rid):
    for r in ir["roads"]:
        if r.get("id") == rid:
            return r
    raise KeyError(rid)


def interp_at_x(cl, x):
    """Return (z, tangent (tx,tz) pointing toward increasing x) on a polyline."""
    best = None
    for a, b in zip(cl, cl[1:]):
        lo, hi = min(a[0], b[0]), max(a[0], b[0])
        if lo - 1e-9 <= x <= hi + 1e-9 and abs(b[0] - a[0]) > 1e-9:
            t = (x - a[0]) / (b[0] - a[0])
            z = a[1] + (b[1] - a[1]) * t
            dx, dz = b[0] - a[0], b[1] - a[1]
            n = math.hypot(dx, dz)
            tx, tz = dx / n, dz / n
            if tx < 0:
                tx, tz = -tx, -tz
            best = (z, tx, tz)
    if best is None:
        raise ValueError(f"x={x} outside polyline")
    return best


def interp_at_z(cl, z):
    """Return (x, tangent (tx,tz) pointing toward increasing z / south)."""
    best = None
    for a, b in zip(cl, cl[1:]):
        lo, hi = min(a[1], b[1]), max(a[1], b[1])
        if lo - 1e-9 <= z <= hi + 1e-9 and abs(b[1] - a[1]) > 1e-9:
            t = (z - a[1]) / (b[1] - a[1])
            x = a[0] + (b[0] - a[0]) * t
            dx, dz = b[0] - a[0], b[1] - a[1]
            n = math.hypot(dx, dz)
            tx, tz = dx / n, dz / n
            if tz < 0:
                tx, tz = -tx, -tz
            best = (x, tx, tz)
    if best is None:
        raise ValueError(f"z={z} outside polyline")
    return best


# --------------------------------------------------------------------------- #
# 22 audit shots
# --------------------------------------------------------------------------- #

def build_shot_targets(report):
    """Derive the exact rendered camera pose of every audit shot."""
    shots = report["shots"]
    out = []
    for i, s in enumerate(shots):
        idx = i + 1
        tid = f"shot_{idx:02d}"
        kind = s.get("kind")
        fname = s["file"]
        audit_png = str(SHOTS_DIR / fname)
        rec = {
            "targetId": tid,
            "category": "audit_shot",
            "kind": kind,
            "title": s.get("title") or "",
            "outputPath": str(OUT_ROOT / "shots" / f"gt_shot_{idx:02d}.png"),
            "width": OUTPUT_W,
            "height": OUTPUT_H,
            "auditShotPng": audit_png,
            "nearestAuditShotPng": audit_png,
            "nearestAuditShotFile": fname,
            "nearestAuditShotDistM": 0.0,
        }
        if kind == "spawn":
            # First-person spawn shot: resumeBikeCamera() runs one 0.016 s rig
            # update from the boot teleport pose (smoothPitch 0 -> basePitch
            # state.pitch + FIRST_PERSON_PITCH), then stepFrame() is zero-dt.
            x, z = float(s["x"]), float(s["z"])
            yaw_rad = float(s["yaw"])
            state_pitch = float(s.get("pitch") or 0.0)
            base_pitch = state_pitch + FIRST_PERSON_PITCH
            cam_pitch = base_pitch * (1.0 - math.exp(-FIRST_PITCH_LAMBDA * RESUME_UPDATE_DT))
            rec.update(
                worldX=round(x, 3),
                worldZ=round(z, 3),
                yawDeg=round(norm_deg(math.degrees(yaw_rad)), 3),
                pitchDeg=round(math.degrees(cam_pitch), 3),
                fovDeg=FIRST_PERSON_FOV,
                cameraType="street_level",
                cameraHeightM=round(EYE_HEIGHT + float(s.get("y") or 0.0), 3),
                poseDerivation="app.teleport/spawn first-person pose (yaw=state.yaw, "
                "pitch=FIRST_PERSON_PITCH decayed by one 0.016s resume update)",
            )
        elif kind == "third":
            # Orbit ("third person") shot: setCameraMode('third') settles the
            # orbit rig after 8 x 0.1 s updates: target = rider + 1.24 m,
            # azimuth = state.yaw + 0.175 rad, pitch = 0.23 rad, dist = 5.25 m.
            x, z = float(s["x"]), float(s["z"])
            y = float(s.get("y") or 0.0)
            yaw_rad = float(s["yaw"])
            az = yaw_rad + DEFAULT_ORBIT_YAW_OFFSET
            cp, sp = math.cos(DEFAULT_ORBIT_PITCH), math.sin(DEFAULT_ORBIT_PITCH)
            cam_x = x + math.sin(az) * cp * DEFAULT_ORBIT_DISTANCE
            cam_z = z + math.cos(az) * cp * DEFAULT_ORBIT_DISTANCE
            cam_y = y + ORBIT_TARGET_HEIGHT + sp * DEFAULT_ORBIT_DISTANCE
            rec.update(
                worldX=round(cam_x, 3),
                worldZ=round(cam_z, 3),
                yawDeg=round(norm_deg(math.degrees(az)), 3),
                pitchDeg=round(-math.degrees(DEFAULT_ORBIT_PITCH), 3),
                fovDeg=ORBIT_FOV,
                cameraType="street_level",
                cameraHeightM=round(cam_y, 3),
                poseDerivation="orbit rig settled pose: target=rider+1.24m, "
                "az=state.yaw+0.175, pitch=0.23, dist=5.25, camera pos = target "
                "+ (sin(az)*cos(p), sin(p), cos(az)*cos(p))*dist",
            )
        elif kind == "ride":
            rec.update(
                worldX=round(float(s["x"]), 3),
                worldZ=round(float(s["z"]), 3),
                yawDeg=round(norm_deg(math.degrees(float(s["yaw"]))), 3),
                pitchDeg=0.0,
                fovDeg=FIRST_PERSON_FOV,
                cameraType="street_level",
                cameraHeightM=round(EYE_HEIGHT + float(s.get("y") or 0.0), 3),
                poseDerivation="app.teleport(x, z, yaw) first-person held pose "
                "(camera pitch 0, eye height 1.52 m above ground, FOV 72)",
            )
        elif kind in ("free", "aerial"):
            pos = [float(s["x"]), float(s["y"]), float(s["z"])]
            look = [float(v) for v in s["lookAt"]]
            dx, dy, dz = look[0] - pos[0], look[1] - pos[1], look[2] - pos[2]
            yaw_deg = norm_deg(math.degrees(yaw_from_delta(dx, dz)))
            if pos[1] > 15.0:
                # Aerial / elevated hero camera: drop a street-level anchor at
                # the ground lookAt/target and keep the horizontal look direction.
                rec.update(
                    worldX=round(look[0], 3),
                    worldZ=round(look[2], 3),
                    yawDeg=round(yaw_deg, 3),
                    pitchDeg=PITCH_STREET_ANCHOR,
                    fovDeg=FOV_STREET_ANCHOR,
                    cameraType="aerial_ground_anchor",
                    cameraHeightM=2.32,
                    shotCameraPos=[round(v, 3) for v in pos],
                    shotLookAt=[round(v, 3) for v in look],
                    shotPitchDeg=round(math.degrees(math.atan2(dy, math.hypot(dx, dz))), 3),
                    shotFovDeg=(
                        FIRST_PERSON_FOV if kind == "free" else 54.0
                    ),
                    poseDerivation="aerial/elevated (shot camera y > 15 m): ground "
                    "anchor at shot lookAt (x, z), horizontal yaw of camera->lookAt, "
                    "street-level pitch +4 deg / FOV 72",
                )
            else:
                pitch_deg = math.degrees(math.atan2(dy, math.hypot(dx, dz)))
                rec.update(
                    worldX=round(pos[0], 3),
                    worldZ=round(pos[2], 3),
                    yawDeg=round(yaw_deg, 3),
                    pitchDeg=round(pitch_deg, 3),
                    fovDeg=FIRST_PERSON_FOV,
                    cameraType="street_level",
                    cameraHeightM=2.32,
                    shotCameraPos=[round(v, 3) for v in pos],
                    shotLookAt=[round(v, 3) for v in look],
                    shotFovDeg=FIRST_PERSON_FOV,
                    poseDerivation="free camera: worldX/Z = shot pos, yaw/pitch from "
                    "pos->lookAt, FOV 72 (camera left in first-person FOV)",
                )
        else:
            raise ValueError(f"unknown shot kind {kind!r}")

        # Expected capture epoch: 2021-07 main corridors vs 2016-03/04 sole.
        x = rec["worldX"]
        z = rec["worldZ"]
        rec["expectedEpoch"] = expected_epoch_for_point(x, z)
        rec["bearingDeg"] = round(bearing_from_yaw(rec["yawDeg"]), 3)
        out.append(rec)
    return out


def in_2021_corridor(x: float, z: float) -> bool:
    """True when (x, z) lies on a 2021-07 Baidu corridor box."""
    # 孝贤大道 + 湖陵二路北段 (spine; northern edge padded to z=-1200 for shot 16)
    if -125.0 <= x <= 45.0 and -1200.0 <= z <= 110.0:
        return True
    # 观鱼大街 (IR 北环路)
    if -995.0 <= x <= 1005.0 and -790.0 <= z <= -650.0:
        return True
    # 建设路 (main + east extension)
    if -995.0 <= x <= 435.0 and -350.0 <= z <= -225.0:
        return True
    if 915.0 <= x <= 1005.0 and -355.0 <= z <= -325.0:
        return True
    # 湖凌三路
    if -600.0 <= x <= -495.0 and -1165.0 <= z <= 45.0:
        return True
    return False


def expected_epoch_for_point(x: float, z: float) -> str:
    return "2021-07" if in_2021_corridor(x, z) else "2016-03/04_sole"


# --------------------------------------------------------------------------- #
# 18 corridor checkpoints
# --------------------------------------------------------------------------- #

def build_corridor_targets(ir, shot_targets):
    rd_guanyu = road_by_id(ir, "rd_0001")["centerline"]   # IR 北环路 == Baidu 观鱼大街
    rd_huling2 = road_by_id(ir, "rd_0003")["centerline"]  # 湖陵二路 / 孝贤大道 spine
    rd_huling3 = road_by_id(ir, "rd_0002")["centerline"]  # IR 湖陵三路 == Baidu 湖凌三路
    rd_jianshe = road_by_id(ir, "rd_0028")["centerline"]  # IR rd_0028 (unnamed) == Baidu 建设路

    specs = []

    # 01..04 — spawn point at 孝贤广场, 4 cardinal directions (北/东/南/西)
    spawn = next(t for t in shot_targets if t["targetId"] == "shot_01")
    sx, sz = spawn["worldX"], spawn["worldZ"]
    for n, (label, ydeg) in enumerate(
        [("北", 0.0), ("东", -90.0), ("南", 180.0), ("西", 90.0)], start=1
    ):
        specs.append(dict(
            targetId=f"corridor_{n:02d}",
            corridorName=f"出生点·孝贤广场 {label}向",
            roadName="孝贤大道（湖陵二路）",
            worldX=sx, worldZ=sz, yawDeg=ydeg,
            anchorNote=f"spawn point ({sx:.2f}, {sz:.2f}) from audit shot 01/21; facing {label}",
        ))

    # 05..07 — 观鱼大街 西 / 中 / 东 (look east along the road)
    for n, (label, ax) in enumerate([("西", -700.0), ("中", -50.0), ("东", 700.0)], start=5):
        z, tx, tz = interp_at_x(rd_guanyu, ax)
        yaw = norm_deg(math.degrees(yaw_from_delta(tx, tz)))
        specs.append(dict(
            targetId=f"corridor_{n:02d}",
            corridorName=f"观鱼大街 {label}",
            roadName="观鱼大街",
            worldX=round(ax, 3), worldZ=round(z, 3), yawDeg=round(yaw, 3),
            anchorNote=f"IR rd_0001 centerline at x={ax:.0f}, looking east along road tangent",
        ))

    # 08..10 — 湖陵二路 (north leg) 北 / 中 / 南 (look south along the road)
    for n, (label, az) in enumerate([("北", -1100.0), ("中", -940.0), ("南", -780.0)], start=8):
        x, tx, tz = interp_at_z(rd_huling2, az)
        yaw = norm_deg(math.degrees(yaw_from_delta(tx, tz)))
        specs.append(dict(
            targetId=f"corridor_{n:02d}",
            corridorName=f"湖陵二路 {label}",
            roadName="湖陵二路",
            worldX=round(x, 3), worldZ=round(az, 3), yawDeg=round(yaw, 3),
            anchorNote=f"IR rd_0003 centerline at z={az:.0f}, looking south along road tangent",
        ))

    # 11..13 — 建设路 西 / 中 / 东 (look east along the diagonal road)
    for n, (label, ax) in enumerate([("西", -700.0), ("中", -250.0), ("东", 350.0)], start=11):
        z, tx, tz = interp_at_x(rd_jianshe, ax)
        yaw = norm_deg(math.degrees(yaw_from_delta(tx, tz)))
        specs.append(dict(
            targetId=f"corridor_{n:02d}",
            corridorName=f"建设路 {label}",
            roadName="建设路",
            worldX=round(ax, 3), worldZ=round(z, 3), yawDeg=round(yaw, 3),
            anchorNote=f"IR rd_0028 centerline at x={ax:.0f}, looking east along road tangent",
        ))

    # 14..15 — 湖凌三路 北 / 南 (look south along the road)
    for n, (label, az) in enumerate([("北", -780.0), ("南", -20.0)], start=14):
        x, tx, tz = interp_at_z(rd_huling3, az)
        yaw = norm_deg(math.degrees(yaw_from_delta(tx, tz)))
        specs.append(dict(
            targetId=f"corridor_{n:02d}",
            corridorName=f"湖凌三路 {label}",
            roadName="湖凌三路",
            worldX=round(x, 3), worldZ=round(az, 3), yawDeg=round(yaw, 3),
            anchorNote=f"IR rd_0002 (湖陵三路) centerline at z={az:.0f}, looking south along road tangent",
        ))

    # 16..17 — 孝贤大道 西 / 东 (孝贤大道 is the N-S spine; 西/东 = look west / east
    # across the corridor at the 孝贤广场 section, z = -20 m)
    ax_x, _, _ = interp_at_z(rd_huling2, -20.0)
    specs.append(dict(
        targetId="corridor_16",
        corridorName="孝贤大道 西",
        roadName="孝贤大道",
        worldX=round(ax_x, 3), worldZ=-20.0, yawDeg=90.0,
        anchorNote="IR rd_0003 (孝贤大道) centerline at z=-20 near 孝贤广场, looking WEST across the road",
    ))
    specs.append(dict(
        targetId="corridor_17",
        corridorName="孝贤大道 东",
        roadName="孝贤大道",
        worldX=round(ax_x, 3), worldZ=-20.0, yawDeg=-90.0,
        anchorNote="IR rd_0003 (孝贤大道) centerline at z=-20 near 孝贤广场, looking EAST toward 孝贤广场/孝贤阁",
    ))

    # 18 — 西支河大桥 (bridge on 湖陵二路 at landmark huling2_xizhi_bridge)
    bridge = next(
        lm for lm in ir.get("landmarks", []) if lm.get("id") == "huling2_xizhi_bridge"
    )
    bx, bz = float(bridge["position"][0]), float(bridge["position"][1])
    bx_cl, tx, tz = interp_at_z(rd_huling2, bz)
    yaw = norm_deg(math.degrees(yaw_from_delta(tx, tz)))  # southbound along bridge deck
    specs.append(dict(
        targetId="corridor_18",
        corridorName="西支河大桥",
        roadName="湖陵二路（西支河大桥）",
        worldX=round(bx, 3), worldZ=round(bz, 3), yawDeg=round(yaw, 3),
        anchorNote=f"IR landmark huling2_xizhi_bridge ({bx:.2f}, {bz:.2f}), "
        f"looking south along bridge-deck tangent (IR centerline x={bx_cl:.2f})",
    ))

    out = []
    for spec in specs:
        tid = spec["targetId"]
        num = tid.split("_")[1]
        expected = "2016-03/04_sole" if tid == "corridor_18" else "2021-07"
        # nearest audit shot (Euclidean world distance)
        dists = [
            (math.hypot(st["worldX"] - spec["worldX"], st["worldZ"] - spec["worldZ"]), st)
            for st in shot_targets
        ]
        dists.sort(key=lambda t: t[0])
        nd, ns = dists[0]
        rec = {
            "targetId": tid,
            "category": "corridor_checkpoint",
            "corridorName": spec["corridorName"],
            "roadName": spec["roadName"],
            "outputPath": str(OUT_ROOT / "corridors" / f"gt_corridor_{num}.png"),
            "width": OUTPUT_W,
            "height": OUTPUT_H,
            "worldX": spec["worldX"],
            "worldZ": spec["worldZ"],
            "yawDeg": spec["yawDeg"],
            "pitchDeg": PITCH_STREET_ANCHOR,
            "fovDeg": FOV_STREET_ANCHOR,
            "bearingDeg": round(bearing_from_yaw(spec["yawDeg"]), 3),
            "cameraType": "corridor_checkpoint",
            "expectedEpoch": expected,
            "nearestAuditShotPng": ns["auditShotPng"],
            "nearestAuditShotFile": ns["nearestAuditShotFile"],
            "nearestAuditShotId": ns["targetId"],
            "nearestAuditShotDistM": round(nd, 2),
            "anchorNote": spec["anchorNote"],
        }
        out.append(rec)
    return out


def main():
    report = load_json(REPORT_PATH)
    ir = load_ir()
    shot_targets = build_shot_targets(report)
    corridor_targets = build_corridor_targets(ir, shot_targets)
    targets = shot_targets + corridor_targets
    assert len(shot_targets) == 22 and len(corridor_targets) == 18 and len(targets) == 40

    doc = {
        "schema": "yutai-real-streetview-gt-targets/v1",
        "generatedAt": "2026-12-24",
        "generator": str(Path(__file__).resolve()),
        "outputSize": {"width": OUTPUT_W, "height": OUTPUT_H},
        "conventions": {
            "worldX": "local ENU metres, +x = east (same frame as yutai-ir.json.gz)",
            "worldZ": "local ENU metres, +z = south",
            "yawDeg": "app/Three.js yaw degrees: 0 = north (-Z), -90 = east (+X), +90 = west (-X), +/-180 = south (+Z); matches robot-cyclist.mjs shot.yaw / audit-report state.yaw",
            "pitchDeg": "vertical look angle degrees, positive = up",
            "fovDeg": "vertical field of view degrees (Three.js PerspectiveCamera.fov)",
            "bearingDeg": "compass bearing 0=N, 90=E, 180=S, 270=W; bearingDeg = (-yawDeg) mod 360",
            "cameraType": {
                "street_level": "exact audit shot camera pose (or corridor checkpoint street pose)",
                "aerial_ground_anchor": "shot camera y > 15 m: ground anchor at the shot lookAt/target (x,z), same horizontal yaw, street-level pitch +4 deg / FOV 72",
                "corridor_checkpoint": "core player cycling corridor checkpoint, street-level pitch +4 deg / FOV 72",
            },
        },
        "sources": {
            "auditReport": str(REPORT_PATH),
            "auditShotsDir": str(SHOTS_DIR),
            "auditShotSpec": str(REPO / "scripts" / "robot-cyclist.mjs"),
            "ir": str(IR_PATH),
            "cameraRig": str(REPO / "src" / "camera" / "cameraRig.ts"),
        },
        "counts": {"total": len(targets), "shots": len(shot_targets), "corridors": len(corridor_targets)},
        "targets": targets,
    }
    TARGETS_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = TARGETS_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(TARGETS_PATH)
    print(f"wrote {TARGETS_PATH} ({len(targets)} targets)")
    for t in targets:
        print(
            f"  {t['targetId']:12s} {t.get('cameraType'):22s} "
            f"({t['worldX']:8.2f},{t['worldZ']:8.2f}) "
            f"yaw={t['yawDeg']:8.2f} pitch={t['pitchDeg']:7.2f} fov={t['fovDeg']:5.1f} "
            f"{t.get('expectedEpoch')} {t.get('corridorName') or t.get('title')}"
        )


if __name__ == "__main__":
    main()
