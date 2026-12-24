# Wave 12 · Div5 — Post-Wave-11 Baseline & Quick Probe Notes

**Snapshot:** 2026-12-24 ~22:15 (Asia/Shanghai) · repo `/Users/bytedance/project/bike-around-yutai` (read-only probe)
**IR source:** `public/data/yutai-ir.json.gz` (5 landmarks, 167 roads, 137 intersections)
**Probe:** `/tmp/div5-w12-probe.mjs` (headless Vite middleware SSR + in-process software Canvas2D shim; no browser, no dev port, no build, no repo writes)
**Last probe result on snapshot tree:** `27 PASS · 0 FAIL · 2 WARN (Wave-12 pending) · 12 INFO` in ~6.8–10.8 s, exit 0.

> Note: other Wave 12 slots were editing `src/props/vehicles.ts`, `src/props/streetFurniture.ts`,
> `src/props/pedestrians.ts`, `src/props/propAssembler.ts` while this snapshot was taken. New Wave-12
> prototypes (`buildYutaiBusGeometry`, `buildCanopyEbikeGeometry`, `buildEnclosedTrikeGeometry`,
> `createOverheadDirectionSigns`) are already present in the tree and are covered by the probe.
> Re-run `/tmp/div5-w12-probe.mjs` after Wave 12 edits settle for the authoritative gate.

---

## 1. Post-Wave-11 baseline (measured)

### 1.1 5 Landmarks (`src/landmarks/index.ts` → `buildLandmarks(ir.landmarks)`)

| kind | colliders | meshes (canvas parity / browser-like) | meshes (headless SSR) | triangles |
|---|---:|---:|---:|---:|
| xiaoxian_plaza | 94 | 23 | 18 | 118,276 |
| xizhi_river_bridge | 142 | 14 | 13 | 126,448 |
| county_government | 56 | 6 | 5 | 76,052 |
| civic_center | 72 | 2 | 2 | 22,024 |
| feiyue_commercial_hub | 108 | 9 | 8 | 39,136 |
| **total** | **472** | **54** (≤ 55) | **46** | **381,936** |

- 5/5 landmark records resolved, 0 skipped; labels: 湖陵二路西支河主桥 / 飞跃时代广场·人民商场 / 孝贤广场·孝贤阁 / 鱼台市民中心·博物馆·图书馆 / 鱼台县人民政府.
- Collider identity: `94 + 142 + 108 + 56 + 72 = 472` ✓ (`xiaoxian_plaza 94`, `xizhi_river_bridge 142`, `feiyue_commercial_hub 108`, `county_government 56`, `civic_center 72`).
- Root mesh count is texture-dependent: 54 with Canvas textures (browser parity, matches README/history), 46 without `document` (SSR null-texture batching). Gate is `<= 55`; both pass.

### 1.2 Micro scenes (`src/world/yutaiMicroScenes.ts` → `buildYutaiMicroScenes(ir, {includeSigns:true})`)

- Collider segments: **280** exact.
- Scene count: **17**.
- Triangles: **135,214**; draw calls: **3** headless / **4** with Canvas sign atlas (`micro-scenes-sign`).
- World-space minY: **0.0400** (forecourt concrete pad bottom y 0.04..0.16; sidewalk-top vehicles sit at 0.15/0.16, e.g. `addSedan` groundY 0.16, cargo trike G 0.15). No vertex sinks below ground. (Exported geometry prototypes, if Wave 12 adds any in this module, are checked by the probe for exact `minY === 0.0000`.)
- Micro sign atlas (`2048×1536`): max channel **245**, pixels > 245 = **0**, pure white = **0**.

### 1.3 Vehicles (`src/props/vehicles.ts`)

Every exported `build*Geometry` prototype (dynamic scan; includes Wave-12 additions already in tree) — **minY === 0.0000**:

| prototype | minY | top (m) | tris |
|---|---:|---:|---:|
| buildEbikeGeometry | 0.0000 | 1.133 | 300 |
| buildEbikeRiderGeometry | 0.0000 | 1.472 | 380 |
| buildTricycleGeometry | 0.0000 | 1.656 | 602 |
| buildTricycleCargoGeometry(0/1/2) | 0.0000 | 1.656 | 602 / 654 / 622 |
| buildLaotouleGeometry | 0.0000 | 1.680 | 626 |
| buildSharedEbikeGeometry | 0.0000 | 1.080 | 180 |
| buildSedanGeometry | 0.0000 | 1.442 | 692 |
| buildVanGeometry | 0.0000 | 1.920 | 742 |
| buildCanopyEbikeGeometry (Wave 12) | 0.0000 | 1.664 | 340 |
| buildCanopyEbikeRiderGeometry (Wave 12) | 0.0000 | 1.664 | 420 |
| buildEnclosedTrikeGeometry (Wave 12) | 0.0000 | 1.680 | 626 |
| buildYutaiBusGeometry (Wave 12) | 0.0000 | 3.342 | 798 |

- `createVehicleKits()` kit geometries (sedan, van, ebike, ebikeRider, tricycle, laotoule, sharedEbike = 7): all minY === 0.0000.

### 1.4 Pedestrians (`src/props/pedestrians.ts`, via `assemblePropsFromIR`)

- Meshes: 4 `pedestrians-instanced` InstancedMeshes (140 + 48 + 44 + 16 instances; `stats.instancesByType.pedestrian = 248`).
- WebGL attribute slots: geometry attrs `position, normal, color, aTint, aPart, aPhase, aStride, aFlags, aCloth2, aGear` = **10** + `instanceMatrix` (mat4 = 4) + `instanceColor` (1) = **15 / 16** ✓ (1 slot headroom; keep new style data packed into `aGear.w` / existing vec4s).
- Prototype geometry local minY: **0.0000** (feet plane at origin, total height ~1.71 m); 1,078 tris per instance.

### 1.5 Trees (`src/props/trees.ts`)

Leaf / foliage atlas checks (software Canvas shim, real drawing paths exercised; 6/6 atlases opaque):

| atlas | size | pure-white (≥250³) | trZeroRGB (a=0 & rgb=0) | max channel | alphaTest (mat / depth) |
|---|---|---:|---:|---:|---|
| platanus_leaf | 1024² | 0 | 0 | 121 | 0.42 / 0.42 |
| willow_curtain | 1024² | 0 | 0 | 124 | 0.42 / 0.42 |
| poplar_atlas | 1024×2048 | 0 | 0 | 219 | 0.42 / 0.42 |
| urban_atlas | 1024×2048 | 0 | 0 | 165 | 0.42 / 0.42 |
| hedge_spray | 1024² | 0 | 0 | 121 | 0.42 / — |
| conifer_atlas | 1024×2048 | 0 | 0 | 136 | 0.42 / 0.42 |

- **dt === 0 LOD0 promotion** (`createPlaneTreeInstances.update(cameraPos, 0, 90)`, 8 near + 4 far trees):
  init 12/0 (LOD0/LOD1) → teleport far (t=0, dt=0) 4/8 → teleport back (t=0, dt=0) 8/4; variant counts A/B/C/D = 2/2/2/2. Instant promotion on teleport works with `dt === 0`.
- **Limewash lower-trunk band: NOT PRESENT at snapshot (WARN / Wave-12 target).**
  - Plane bark canvas `512×1024`: bottom 14% mean RGB `[119,106,87]` lum 107, sat 0.27 vs mid-trunk lum 117, sat 0.28 (delta −10, no bright/neutral band).
  - Bark `LOD0` vertex colors are AO/tint multipliers (upper warm ~`[1.00,0.92,0.82]` linear); no neutral near-white low band.
  - No limewash/whitewash/涂白/刷白/石灰水 source marker and no limewash-named kit key / mesh in the snapshot.
  - Probe auto-detects any of: bark canvas bottom band luminance ≥ 150 & sat ≤ 0.22 with ≥ +25 delta vs mid; neutral near-white lower-trunk vertex-color band; `lime*/wash*/white*` kit keys or instance mesh names; source marker.

### 1.6 Street furniture (`src/props/streetFurniture.ts`)

- **Luminaire warmth ≤ 235** ✓
  - `getStreetLampMaterial().emissive = #e8c896` (max channel **232**), `emissiveIntensity` ramp 0→1.5.
  - Glow mask DataTexture `4×1` texels max channel **232**.
  - Lamp kits (`buildDoubleArmLampKit` / `buildSingleArmLampKit`) vertex colors max sRGB channel **233** (double-arm @v442).
- **Zero pure-white ≤ 245** ✓ (Canvas atlases, software Canvas shim):
  - bus-shelter map `1024×512` maxChannel **244**, >245 = 0, pureWhite = 0; emissive mask maxChannel **210**.
  - road-name atlas `2048×1024` maxChannel **244**, >245 = 0, pureWhite = 0.
  - overhead direction gantry atlas (Wave-12 `createOverheadDirectionSigns`) `2048×1024` maxChannel **244**, >245 = 0, pureWhite = 0.
  - All 8 `createStreetFurnitureKits()` kit geometries vertex colors max sRGB **242** (busShelter @v516) ≤ 245.
- **Road-name sign UVs un-mirrored** ✓: `road-name-boards` 16 faces (4 sample placements × 4 faces), mirrored = 0, negative determinant = 0, min `uDir · viewerRight = 1.000`, base PlaneGeometry u increases along local +X.
- **Blue overhead direction gantry signs (Wave-12 `createOverheadDirectionSigns`)** ✓: standalone build with 3 placements (rotations 0, π/2, −0.65) → `overhead-sign-boards` 3 faces, mirrored = 0, negative determinant = 0, min dot = 1.000; stats: 2 draw calls, 1,536 support tris + 6 board tris (per 3 signs), atlas maxChannel 244. Not yet emitted by `propAssembler.ts` in snapshot (probe will also auto-check runtime `overhead-sign-boards` if/when wired in).

### 1.7 Prop assembler (`src/props/propAssembler.ts` → `assemblePropsFromIR(ir, {enableFallback:true, bounds: core})`)

- Colliders: **48** (all finite, length 4); `bounds` provided vs omitted → identical 48.
- Meshes: **47 total / 45 active** (`count > 0`), `stats.drawCallsEstimate = 37`, `totalInstances = 14,341`.
- Triangles (instanced-weighted): **4,033,616** at snapshot (4,036,404 pre-Wave-12 kit tweaks).
- **7/7 spawns clear ≥ 10.5 m** (nearest non-pedestrian prop instance):
  - default-huling2 `(-23.93,-94.65)`: 10.67 m (plane-trees-bark-lod0)
  - xiaoxian-square `(-5.95,3.18)`: 10.81 m (guardrails)
  - xizhi-bridge `(5.63,152.86)`: 11.23 m (plane-trees-bark-lod0-b)
  - renmin-plaza `(482.78,812.5)`: 43.72 m (plane-trees-bark-lod0-c)
  - county-government `(57.83,-851.95)`: 11.54 m (lamps-single-arm)
  - civic-center `(33.09,-1097.0)`: 17.70 m (stone-bollards)
  - yuxin-sinopec `(408.18,628.26)`: 13.13 m (lamps-single-arm)
  - Also no prop collider segment enters any 10.5 m spawn circle; nearest pedestrians 5.73–144.72 m.
  - Probe parses the 7 spawn points dynamically from `PROP_SPAWN_CLEARANCE_POINTS` in source.
- **`dedupeParkedEbikes` ≥ 0.9 m** ✓: `parked-ebikes` 2,402 instances, min pair distance **0.9005 m**, pairs < 0.9 m = **0**.
- **Guardrail intersection clearance — WARN / Wave-12 target at snapshot**:
  - 5,587 guardrail modules; hard invariant: min guardrail→intersection-polygon boundary clearance **+0.205 m** (int_0098) → zero guardrails inside any intersection envelope.
  - Probe band check (arterial-guarded intersections with a guardrail within 45 m, nearest guardrail→intersection center): 31 intersections → 16 in **18~28 m**, 13 too close (13.10–14.42 m: int_0005/0012/0013/0022/0025/0026/0037/0056/0060/0085/0089/0092 + 1 more), 2 too far (int_0024 36.75 m, int_0100 44.75 m).
  - Root: IR guardrails (`props_gen.py` / `propAssembler` fallback) currently clear only 13.0 m from intersection center.
- **Triangle / draw-call budget** ✓ (budgets defined in probe `EXPECT`):
  - `props active meshes` 45 ≤ 50; `props drawCallsEstimate` 37 ≤ 45; `prop tris` 4,033,616 ≤ 4,500,000.
  - `micro drawCalls` 3 headless / 4 canvas ≤ 4; `micro tris` 135,214 ≤ 165,000.
  - `landmark meshes` 54 ≤ 55; `landmark tris` 381,936 ≤ 430,000.
  - `total tris` (landmarks + micro + props) 4,550,766 ≤ 5,000,000.

---

## 2. Probe usage

```bash
export PATH="/opt/homebrew/bin:$PATH"
node /tmp/div5-w12-probe.mjs             # full PASS/FAIL/WARN/INFO report, exit 0 when no FAIL
node /tmp/div5-w12-probe.mjs --quiet     # only WARN/FAIL lines + summary
node /tmp/div5-w12-probe.mjs --json      # machine-readable JSON (exit code still verdict)
node /tmp/div5-w12-probe.mjs --strict    # treat Wave-12 target WARNs as failures (exit 1)
```

Design notes:
- One-shot Vite middleware SSR (`server.ssrLoadModule`) — no browser/Playwright, no dev port, no `pnpm build` / `audit:bot`, no repo writes (only reads `src/**` and `public/data/yutai-ir.json.gz`).
- Phase 1 runs headless (no DOM) for colliders/geometry/props/spawns/LOD/vehicles.
- Phase 2 installs an in-process software Canvas2D shim (`document.createElement('canvas')` with real pixel buffer/rasterization) to exercise CanvasTexture generators for tree leaf atlases, bark/limewash, street-furniture atlases, and road-name / overhead-gantry sign boards without launching Chromium. Total runtime ~7–11 s.
- Vehicle prototype detection is dynamic (`Object.keys(vehicles).filter(/^build.*Geometry$/)`), zero-arg or variant-arg (`0,1,2`); Wave-12 prototypes are automatically included.
- Gantry detection is dynamic: invokes exported `createOverheadDirectionSigns` standalone and also scans `propAssembler` runtime meshes for `overhead-sign-boards` / `gantry` / `direction`.
- Spawn coordinates are parsed from `PROP_SPAWN_CLEARANCE_POINTS` in `propAssembler.ts` (fallback: 7 hardcoded points).
- Current snapshot verdict: **27 PASS / 0 FAIL / 2 WARN / 12 INFO** — WARNs are the two Wave-12 targets (limewash lower trunk; guardrail 18~28 m intersection band). Use `--strict` after Wave 12 to require those to become PASS.
