# Wave 12 · Div5 Slot 19 Recon — 全城护栏路口开口（18–28 m）与防卡死碰撞体安全规范

**Read-only recon.** Inspected `dist/data/yutai-ir.json.gz`, `src/props/propAssembler.ts`, `src/props/streetFurniture.ts`, `src/world/roadBuilder.ts`, `src/materials/roadShader.ts`, `src/physics/spatialCollision.ts`, `src/physics/bikePhysics.ts`, `src/props/vehicles.ts`, `src/main.ts`, `tools/map-compiler/yutai_compiler/props_gen.py`. No repo file was modified; no build / build-audit / port 4188 action was taken.

---

## 0. TL;DR — what Slot 10 should implement

1. **Corridor identity (important):**
   - `孝贤大道` is the **north segment of `rd_0003`** (same IR road as `湖陵二路`; planning convention `z <= bridge z ≈ +197`, i.e. `s <= ~1437` on `rd_0003`). Generate `rd_0003` **once**, not once per alias.
   - `观鱼大街` is the streetview alias of `rd_0005` (`观鱼大道` in IR); the `西支河桥` part of that corridor is `rd_0004`, a `bridge:true` road that must carry **no generic guardrail**. (The streetfront audit's `观鱼大街` corridor id list also mentions `rd_0001`, but that road is `北环路` — its rail rows are legacy/other-road, not part of the `观鱼大街` geometry.)
   - `建设路 = rd_0015`; `湖陵二路 = rd_0003` (full length).
2. **Per target road place 3 continuous 2 m kit lines:**
   - `median` at `lateral = 0`.
   - Bike-lane / roadside lines at `lateral = ±(halfWidth + 0.15)` for `arterial_4lane` (`±7.65 m` for 15 m carriageways) — **this is the current IR/curb convention and avoids moving-traffic lanes** (see §1.4; do **not** use ±4.5 m unless `vehicles.ts` lane offsets are changed).
   - For `建设路` (`secondary_branch`, no painted bike lane): edge lines at `lateral = ±(halfWidth + 0.25) = ±3.75 m` (on sidewalk, `y = 0.15`), median `y = 0.02`.
   - `y = 0.02` on carriageway; module local `+X` along road tangent; `rotation = atan2(-tz, tx)`.
3. **Replace, don't stack, old rows on target roads.** Current IR `railing` rows on `rd_0003` (2,155) and `rd_0005` (666) are single curb-side lines at ±7.65. Drop these rows on target roads when emitting the new 3-line layout (otherwise 4–5 parallel rails with duplicate gaps). Keep the same `collected.guardrail` bucket → **still 1 InstancedMesh / 1 Draw Call**.
4. **Gap windows (per road, applied identically to all 3 lines):**
   - Junction / T-junction: polygon longitudinal span **+ 6.7 m at each end** (covers 0.8 m edge gap + 3.2 m zebra + 1.25 m stop-line back + 0.42 m stop line + 1.0 m buffer), expanded symmetrically to **≥18 m** if smaller. Result is naturally **31.5–52.1 m** on target roads (see §5).
   - Mid-block painted crosswalk: band center `c = inner + 1.6`; gap **`[c − 11, c + 11]` = 22 m** (inside 18–28).
   - Landmark access: **24 m** centered on projection (single), or **28 m** centered on midpoint of a landmark cluster (e.g. 中石化 + 建设小学; span 17.0 m).
   - Spawn exclusion: generation radius **10.75 m** (0.25 m safety margin over the 10.5 hard rule); widest line constraint yields **20.6–21.1 m** gaps (inside 18–28).
   - Elevated / bridge: full `sampleY > 0.03` span **+2 m each side** = 145.2 m on `rd_0003` (`1369.2–1514.8`); whole `rd_0004` skipped.
   - Road ends / core-boundary dead ends: **18 m** end caps `[0, 18]` and `[L−18, L]`.
   - Merge all intervals; merge intervals separated by **< 12 m** (`MIN_RAIL_ISLAND_M = 12`) so no tiny visual/collider island remains. Run lengths after merge are whole 2 m modules centered in each kept interval.
5. **Target-road results:** `rd_0003` 17 kept rail runs / 18 gaps; `rd_0005` 6 runs / 7 gaps; `rd_0015` 1 run / 2 gaps. All point-feature gaps are **18, 21.1, 22, 24, or 28 m**; larger gaps are junction envelopes / merged safety windows — never narrow a junction gap to 28 m (that would put a guardrail inside the junction/crosswalk).
6. **Collider policy (against the exact current 48):**
   - Current `props.colliders.length === 48` = **12 bus shelters × 4 edges** (verified; `planterColliders = 0`, `balustrade = 0`, guardrail = 0 colliders).
   - Keep those 48 entries first and unchanged. Append **per-run** guardrail chain colliders: ~**600** segments at 12 m chunking → **`48 + 600 = 648`**, well below `MAX_COLLIDERS = 1600` (cap guardrails at 800). Do **not** pass `collected.guardrail` to the existing global `pushChainedModuleColliders` (cross-line chaining, no output for short runs).
   - All guardrail colliders are flat (`sampleY <= 0.03`), clipped to whole runs, aligned at the same gap windows; none inside a gap or within 10.5 m of any spawn.

---

## 1. Current-state audit (facts, with line references)

### 1.1 Exact 48 colliders — derivation and verified source

`src/props/propAssembler.ts`:

- `MAX_COLLIDERS = 1600` — line 611.
- Final collider build — lines 8216–8224:
  ```ts
  const colliders: Array<[number, number, number, number]> = [];
  for (const pl of collected.busShelters) pushOrientedRectCollider(... 2.75*sc, 1.15*sc); // 4 edges each
  for (const p of collected.planterColliders) pushAxisRectCollider(...);                   // 4 edges each
  pushChainedModuleColliders(colliders, collected.balustrade);                            // ~10 m chain segs
  ```
- `collected.guardrail` is **never** passed to any collider emitter → **guardrails currently have 0 colliders** (they are visual-only).
- Current IR `prop_batches` types/counts:

  | prop_type | count |
  |---|---:|
  | `railing` (`jing_guardrail`) | 6,757 |
  | `parked_bike` | 4,911 |
  | `street_tree` | 2,040 |
  | `street_lamp` | 1,401 |
  | `traffic_signal` | 90 |
  | `road_sign` | 44 |
  | `bus_stop` (`shelter`) | **12** |

- There are **no `planter` batches** and **no stone/balustrade batches** in the IR. Because `railing` is populated, `applyFallback()` (lines 3607–3623) never calls `generateFallbackRailings()`; therefore `collected.balustrade.length === 0`.
- **`12 bus shelters × 4 oriented-rect edges = 48`** — exactly the current `propAssembler` collider count. Bus shelter half extents are `2.75 × 1.15 m` (5.5 × 2.3 m footprint), `pushOrientedRectCollider` lines 4047–4068.
- `main.ts:1962-1967` maps every `props.colliders` tuple to `{kind:'obstacle'}` with **no height/minY/maxY**; therefore a prop guardrail collider is 2.5D and would block a rider at any elevation — another reason elevated/bridge guardrails must be skipped.

### 1.2 Current guardrail / gap implementation

- `case 'railing'` — `propAssembler.ts:2800–2857`:
  - kind `guardrail` (anything not matching `/stone|balustrade|river|bank|石|望柱/`) → `y = row.y ?? 0.02`.
  - Drops if `isCrosswalkStation(proj.road, proj.s, 3.5)` (only **7 m** station window; actual module-center gaps measured **8–10 m**).
  - Drops Shot 04 4 m gaps (`isShot04GuardrailEntranceGap`, lines 536–555).
  - Drops elevated (`sampleY > 0.03`) and `proj.road.isBridge`.
  - Relocates carriageway-intruding rows to `halfWidth + 0.15`, then requires `intersectionClearance >= 0.35`; non-intruding rows drop only if `interClear < 0.2`.
- `isCrosswalkStation()` — lines 4562–4576: period/offset `170/55` for `arterial_4lane`, `130/35` for `old_town_commercial`; `halfSpan = 3.5` → `[s0−3.5, s0+3.5]`.
- `generateFallbackRailings()` — lines 3351–3407 (only runs when no IR railing): arterial rows at `halfWidth + 0.15`, skips `nearIntersection(13)` and `intersectionClearance < 0.5`.
- IR generator `tools/map-compiler/yutai_compiler/props_gen.py:425–455`: for every `arterial_4lane` road, two curb-side lines at `sep_off = width_m/2 + 0.15`, 2 m pitch, skipping any point within `13 m` of an intersection point. **No median line is generated.**
- `roadBuilder` / `roadShader` geometry:
  - `PROFILE_SPECS` `arterial_4lane.bikeLaneWidth = 3.0` (`roadBuilder.ts:205–219`) even though IR `bike_lane_w` says 4.0; road shader paints the bike-lane boundary solid line at `halfWidth − 3.0 = 4.5 m` (`roadShader.ts:366–374`). Current guardrails at `±7.65 m` are on the curb, not on that line.
  - Crosswalk bands (`computePeriodicCrossingBands`, `roadBuilder.ts:4332–4370`): 3.2 m band at raw `s0 = offset + k·period`, **skipped when within 9.5 m of a junction range or when elevated**.
  - Intersection approach crossings (`appendIntersectionMarkings`, lines 4173–4300): zebra starts `0.8 m` outside polygon, runs `3.2 m`; stop line starts `1.25 m` beyond outer zebra and is `0.42 m` thick → painted influence extends `0.8 + 3.2 + 1.25 + 0.42 = 5.67 m` beyond the junction polygon. Current gap ends at polygon `+ ~0.2 m`, so rails can currently stand on/inside the outer zebra/stop-line band.
- Current measured gaps on target roads (from actual IR rows after current filters):

  | road | side | periodic-crosswalk gaps | intersection gaps | bridge/elevated gap |
  |---|---|---|---|---|
  | `rd_0003` | +1 / −1 | 8–10 m (0.8 m asymmetry between sides) | 33.9–36.1 m | 1349–1531 m (≈175–181 m) |
  | `rd_0005` | +1 / −1 | 8–10 m, plus a 3.2 m sliver at 588.0–591.2 on + side | 28.6–40.3 m (asymmetric at int_0012) | — |
  | `rd_0015` | both | none | no guardrail at all (0 rows) | — |

### 1.3 Problems this slot must fix

1. Crosswalk openings (8–10 m) are below the 18 m minimum; 8 m is barely enough to notice/enter with the 0.45 m rider disc.
2. Directional asymmetry at intersections (e.g. `rd_0005` int_0012 + side 195.1–235.5 vs − side 202.0–230.6) and isolated 3.2 m slivers.
3. No central median guardrail; old 2-line curb-only layout does not separate opposing flows.
4. `rd_0015` (建设路) has zero guardrails.
5. Junction gaps ignore the intersection approach zebra/stop-line outward extent (`+5.67 m`), so guardrail can sit on the crossing paint.
6. 4 m Shot 04 entrance gaps (lines 536–555) are below 18 m; they are only pedestrian entrances, so either keep them as **additional** non-vehicular cuts or widen them into the merged opening (recommended: drop the special 4 m logic for the new target layout and use 18 m slots only where safety requires; Shot 04 z 478–512 lies between gaps 1655–1702 and 1745–1767 on `rd_0003`, so a dedicated 18–22 m gap at that station is safer than five 4 m slits).
7. `PROP_SPAWN_CLEARANCE_M = 10` (line 246) and `pruneSpawnClearance` checks module **centers** only; a module adjacent to the circle can protrude ~1.17 m inside. Must use ≥10.5 m distance from the **module/collider segment**, not just its center.

### 1.4 Moving-traffic lane conflict (must respect in Slot 10)

`src/props/vehicles.ts:3794–3804`:
- Cars/vans on a 4-lane road use `lateral = laneWidth * (0.5 + laneIdx)` with `laneWidth = 3.5, lanes = 4` → **lane centers at ±1.75 m and ±5.25 m**.
- Dynamic ebikes use `lateral = 3.5 * 2 + 0.85 = 7.85 m`; moving tricycles use `7.0 + 2.4 = 9.4 m` (`propAssembler.ts:3719–3722`).
- Therefore a "true" motor/bike line at **±4.5 m would run through the outer car lane at ±5.25 m** (car half-width ≈0.9 m → 4.35–6.15 m). Since Slot 10 only owns `propAssembler.ts`, **keep bike-lane/roadside guardrails at the curb line (`halfWidth + 0.15 = 7.65 m`)** where they are outside all car centers and match the current IR images. Median at `0` is clear of the ±1.75 m inner lanes by `0.68 m` (1.75 − 0.9 − 0.17).
- Note as pre-existing, out-of-scope: dynamic ebikes at 7.85 m already graze/cross the existing 7.65 m curb rail; this recon does not worsen it. If the team later fixes traffic lane offsets to the road profile (2.25 m lanes, 3 m bike lane), revisit the bike-rail lateral.

---

## 2. Target road geometry / coordinate conventions

World coordinates: `+X = east, +Z = south`; `-Z = north`. Road station `s` runs from `centerline[0]` to `centerline[n-1]`; tangent `(tx,tz)`; road-normal offset `n = (-tz, tx)`:
```
x(s, lat) = cx(s) + (-tz(s)) * lat
z(s, lat) = cz(s) + ( tx(s)) * lat
yaw(s)     = atan2(-tz(s), tx(s))      // local +X → road tangent
```
(Matches `roadNormalOffset` at `propAssembler.ts:2217–2221` and the guardrail rotation in fallback at line 3380.)

| corridor (brief) | IR road id / name | profile | width | halfWidth | bike lane (roadBuilder) | length (m) | s=0 → s=L geometry | target rail lines `(lat, y)` |
|---|---|---|---:|---:|---:|---:|---|---|
| 湖陵二路 (full) / 孝贤大道 (north alias) | `rd_0003` 湖陵二路 | `arterial_4lane` | 15 | 7.5 | 3.0 | 2338.54 | s=0 `(-103.74,-1233.74)` north → s=L `(72.78,1096.06)` south | median `(0, 0.02)`; bike± `(±7.65, 0.02)` |
| 观鱼大街 / 观鱼大道 | `rd_0005` 观鱼大道 | `arterial_4lane` | 15 | 7.5 | 3.0 | 733.01 | s=0 `(1201.11,-743.04)` east → s=L `(476.21,-739.53)` west | median `(0, 0.02)`; bike± `(±7.65, 0.02)` |
| 西支河桥 (on 观鱼大街) | `rd_0004` 西支河桥 | `arterial_4lane`, `bridge:true` | 15 | 7.5 | 3.0 | 131.93 | `(344.57,-730.71)` → `(476.21,-739.53)` | **no generic rails** (bridge/own rail; skip `road.isBridge`/`sampleY>0.03`) |
| 建设路 | `rd_0015` 建设路 | `secondary_branch` | 7 | 3.5 | 0 | 272.65 | s=0 `(929.65,-349.14)` west → s=L `(1201.11,-323.71)` east | median `(0, 0.02)`; edge± `(±3.75, 0.15)` |

Notes:
- `rd_0003` bridge/elevated segment spans `s ∈ [1371.2, 1512.8]` (`sampleY > 0.03`, peak 1.5 m) — skip generic rails there and rely on `roadBuilder` bridge railing colliders. `rd_0004` is bridge for its full length (`centerline_y` peak 1.182 m).
- 孝贤大道 vs 湖陵二路: one geometry, no duplicate rails. If reporting per-corridor, `s ∈ [0, ~1437]` is 孝贤大道 (north of bridge) and the whole `rd_0003` is 湖陵二路.
- Guardrail kit (`streetFurniture.ts:1156–1223`): module length **2.0 m** along local `+X`; base footprint **0.34 × 0.34 m** (half-width 0.17 m); total height ~1.2 m. Base bottom is local `y = 0`; place at `y = 0.02` on asphalt (matches current IR convention), `y = 0.15` on sidewalk for 建设路 edge lines.

---

## 3. Gap algorithm (exact, deterministic)

### 3.1 Constants

```ts
const RAIL_MODULE_M = 2.0;
const RAIL_HALF_WIDTH_M = 0.17;
const GAP_MIN_POINT_M = 18.0;        // hard minimum for any single point-feature opening
const GAP_MAX_POINT_M = 28.0;        // nominal maximum for one point feature (merges may exceed)
const CROSSWALK_GAP_M = 22.0;        // mid-block zebra opening (safe mid of 18–28)
const LANDMARK_GAP_M = 24.0;         // single landmark access
const LANDMARK_CLUSTER_GAP_M = 28.0; // clustered landmark access (e.g. Sinopec + school)
const JUNCTION_APPROACH_PAD_M = 6.7; // 0.8 + 3.2 + 1.25 + 0.42 + 1.0 buffer
const BRIDGE_PAD_M = 2.0;            // expand sampleY>0.03 span
const MIN_RAIL_ISLAND_M = 12.0;      // merge any rail island shorter than 6 modules
const SPAWN_CLEAR_MIN_M = 10.5;      // hard QA clearance
const SPAWN_GEN_RADIUS_M = 10.75;    // generation margin so trimmed ends end up >= 10.5
```

### 3.2 Gap-interval meaning

A gap interval `[g0, g1]` means **no rail geometry and no rail collider anywhere in `[g0, g1]`** for that road (all three lines). Kept runs are trimmed to a whole number of 2 m modules centered inside the kept interval:
```
usable = floor((b - a) / 2) * 2
start  = a + ((b - a) - usable) / 2      // symmetric centering; start/end remain inside [a,b]
centers = start + 1.0 + 2k, k = 0..usable/2-1
```
This avoids 2 m grid phase jitter and guarantees exact opening widths (nearest module edges are at `a − ε`, `b + ε`, not up to 2 m inside the gap).

### 3.3 Step-by-step builder `buildRoadRailGaps(road, ctx)`

1. **Junction / T-junction ranges**
   - Include every IR intersection where `road.id ∈ inter.road_ids`, **plus** any nearby intersection whose polygon crosses the road corridor (project all polygon vertices to road; keep if `lat` range overlaps `[−halfWidth−2, +halfWidth+2]` and centerline distance ≤ `halfWidth + 18`). This captures the overlapping intersection clusters on `rd_0005` (`int_0013` with `int_0017`, `int_0014` with `int_0020`).
   - Compute `sMin/sMax` over projected polygon vertices; sort/cluster intervals overlapping or within 0.5 m.
   - `gap = [max(0, sMin − 6.7), min(L, sMax + 6.7)]`; if `length < 18`, expand symmetrically about `(sMin+sMax)/2` to 18, clamped to `[0,L]`.
   - **Do not cap at 28 m** when the junction polygon itself spans 33.7–38.7 m; doing so would place a rail inside the junction or on the zebra/stop line. The resulting target-road junction gaps are 31.5–52.1 m (§5).
2. **Mid-block painted crosswalks**
   - Match `roadBuilder.computePeriodicCrossingBands`: `arterial_4lane` period 170 / offset 55; `old_town_commercial` period 130 / offset 35; band length 3.2 m; keep only if band is **not** within 9.5 m of any junction range and all of `[inner−1.2, inner, mid, outer, outer+1.2]` have `sampleY <= 0.03`.
   - If `inner + 3.2 + 3.5 < L` and kept: `c = inner + 1.6`, add `[c − 11, c + 11]` (22 m). Stop lines extend to `outer+1.67` and `inner−1.67`, so 22 m covers them with >8 m margin each side.
   - This intentionally drops raw stations that roadBuilder suppresses (e.g. `rd_0003` s=1075 near int_0060, s=1585 near int_0098, s=1415 elevated).
3. **Elevated / bridge spans**
   - Scan `s` at `0.25 m` (or use the same bridge sample function) for `sampleY(s) > 0.03`; union spans; add `[sStart − 2, sEnd + 2]`. On `rd_0003`: `[1369.2, 1514.8]`. On `rd_0004` (`road.isBridge`) the entire road is skipped (no generic rails), so no interval bookkeeping is needed beyond skipping emission.
4. **Landmark access gaps**
   - Resolve the 5 IR landmarks + 2 micro-scene landmarks with the table in §5.1 (nearest frontage road within 30 m of centerline; bridge is covered by step 3). Single feature: **24 m** centered on the projected station. Cluster of landmarks on the same road whose projected centers span ≤28 m: one **28 m** gap centered on the cluster midpoint. If no road frontage exists (飞跃时代广场, 市民中心), add no gap; rely on spawn clearance. Do **not** use `carve_radius_m` directly (it would carve 68–88 m holes).
5. **Spawn clearance windows**
   - For each of the 7 spawn points `(sx, sz)`, project onto this road. If within influence of any rail line (`|lat_spawn − lineLat| < SPAWN_GEN_RADIUS_M`):
     ```
     h = max over lineLat of sqrt(SPAWN_GEN_RADIUS_M^2 - (lat_spawn - lineLat)^2)
     add [s_spawn - h, s_spawn + h]   // applied to all lines for aligned ends
     ```
   - Using nearest-line lateral `|±7.65 − 5.5| = 2.15 m` gives `h = 10.53`, gap length 21.06 m. On `建设路` this is not triggered by any spawn.
   - This is intentionally a **corridor-wide** window even if only the near-side line is physically inside 10.5 m, so the opposite-side line does not get a stray 5 m hole.
6. **End caps**
   - Always add `[0, 18]` and `[L−18, L]` for each target road. If a junction gap is already at the end, merging covers it; this guarantees a dead-end / core-boundary U-turn slot and prevents pinching between a rail end and the rideable boundary.
7. **Merge**
   - Sort all intervals, clip to `[0,L]`, merge overlaps and any two intervals whose separation is `< 12.0 m`. This removes slivers (`rd_0003` crosswalk 2085.6–2107.6 + int_0125 2116.4–2163.6 were separated by 8.8 m → merged to 78.0 m; `int_0094` + `int_0098` were separated by 0.8 m → merged into the bridge opening; `int_0115` + crosswalk 1925 → 64.5 m; 孝贤广场 + crosswalk 1245 → 33.5 m).
   - Hard checks after merge: every gap from a point source is ≥18 m; any gap <18 m is a bug (except none expected); every kept run is ≥12 m by construction.
8. **Legacy / non-target rails (city-wide consistency)**
   - For all other roads that still carry IR `railing` rows (北环路 `rd_0001`, 湖陵三路 `rd_0002`, etc.), run the same gap builder and drop any 2 m module whose segment overlaps a gap interval, then drop remaining visual runs shorter than 12 m. Those legacy rows stay visual-only (no new colliders) to keep collision budget focused on the named corridors.
   - Do **not** run this replacement for `rd_0004` (bridge) or elevated rows.
9. **Emission**
   - For each kept run and each line (`median`, `bike+`/`edge+`, `bike−`/`edge−`), create `usable/2` placements at `centers`; transform with the formulas in §2. Mark a deterministic `lineKey = roadId + ':' + layer` in a parallel metadata map (needed for per-run collider generation without cross-line chaining).

### 3.4 Reference TypeScript pseudocode

```ts
type GapSource = 'endcap' | 'crosswalk' | 'junction' | 'landmark' | 'spawn' | 'elevated';
interface Gap { a: number; b: number; source: GapSource; }

function buildRailGaps(road: RoadInfo, ctx: FallbackContext, sampleY: (x,z)=>number): Gap[] {
  const L = road.poly.length;
  const gaps: Gap[] = [];
  // (1) junctions - project every candidate polygon vertex onto road.poly; cluster; pad 6.7; min 18
  // (2) crosswalk bands - period/offset from road.profile; skip near junction(+/-9.5) or elevated; 22m
  // (3) elevated spans - sampleY > 0.03 -> [s0-2, s1+2]
  // (4) landmarks - frontage table; 24m single / 28m cluster; off-network skip
  // (5) spawns - Rgen 10.75 per line lateral; max h; corridor-wide
  // (6) endcaps [0,18], [L-18,L]
  // (7) clip, sort, merge if next.a - cur.b < 12
  return merged;
}
```

---

## 4. Coordinate specification — exact target-road gap tables

All `s` below are metres along the IR `centerline` in its stored order (see §2 for orientation). World coordinates in parentheses are the **median line (`lat = 0`)** gap boundary points; for bike±/edge± lines use the same `s` and apply the lateral offsets in §2 with the same normal formula. Every gap applies to **all three lines**.

### 4.1 `rd_0003` — 湖陵二路 (full) / 孝贤大道 (north alias), length 2338.54 m

Gap table (18 gaps; 17 kept rail runs):

| s range (m) | len | cause / source | median world `(x,z)` start → end |
|---|---:|---|---|
| `0.00–18.00` | 18.00 | endcap (north core boundary) | `(-103.74,-1233.74) → (-103.02,-1215.75)` |
| `45.60–67.60` | 22.00 | crosswalk @ s=55 (55–58.2) | `(-101.92,-1188.18) → (-100.87,-1166.20)` |
| `215.60–237.60` | 22.00 | crosswalk @ s=225 | `(-89.55,-1018.64) → (-87.87,-996.70)` |
| `385.60–407.60` | 22.00 | crosswalk @ s=395 | `(-76.92,-849.11) → (-75.45,-827.16)` |
| `491.38–538.59` | 47.21 | int_0026 北环路 × 湖陵二路 (poly 498.1–531.9 ±6.7) | `(-69.82,-743.57) → (-66.36,-696.48)` |
| `555.60–577.60` | 22.00 | crosswalk @ s=565 | `(-64.82,-679.54) → (-62.82,-657.64)` |
| `725.60–747.60` | 22.00 | crosswalk @ s=735 | `(-49.34,-510.25) → (-47.33,-488.34)` |
| `895.60–917.60` | 22.00 | crosswalk @ s=905 | `(-35.68,-340.81) → (-34.19,-318.86)` |
| `1048.52–1095.89` | 47.37 | int_0060 湖陵二路 × 双拥路 (T, poly 1055.2–1089.2) | `(-25.06,-188.26) → (-21.71,-141.01)` |
| `1131.45–1152.51` | 21.06 | spawn `default-huling2` (s=1141.98, lat=+5.50, Rgen=10.75) | `(-19.19,-105.54) → (-17.70,-84.53)` |
| `1224.10–1257.60` | 33.50 | 孝贤广场 28 m `[1224.10,1252.10]` + spawn `xiaoxian-square` + crosswalk @1245 → merge | `(-12.62,-13.12) → (-10.25,20.29)` |
| `1342.66–1583.25` | 240.59 | int_0089 + bridge elevated `[1369.2,1514.8]` + spawn `xizhi-bridge` + int_0094 + int_0098 (0.8 m merge) | `(-0.03,104.53) → (16.30,342.90)` |
| `1655.50–1702.65` | 47.15 | int_0105 湖陵二路 × 古亭老街 (poly 1662.2–1696.0) | `(22.23,414.91) → (26.10,461.90)` |
| `1745.60–1767.60` | 22.00 | crosswalk @ s=1755 | `(29.61,504.71) → (31.41,526.63)` |
| `1873.10–1937.60` | 64.50 | int_0115 湖陵二路 × 鱼新一路 + crosswalk @1925 (merge) | `(40.07,631.78) → (44.85,696.10)` |
| `2085.60–2163.60` | 78.00 | crosswalk @2095 + int_0125 湖陵二路 × 鱼新二路 (8.8 m island <12 → merge) | `(55.16,843.74) → (60.60,921.55)` |
| `2255.60–2277.60` | 22.00 | crosswalk @2265 | `(67.00,1013.33) → (68.53,1035.27)` |
| `2320.54–2338.54` | 18.00 | endcap (south core boundary) | `(71.53,1078.11) → (72.78,1096.06)` |

Kept rail runs (each ≥ 17.0 m; per-line):
`18.00–45.60, 67.60–215.60, 237.60–385.60, 407.60–491.38, 538.59–555.60 (17.01), 577.60–725.60, 747.60–895.60, 917.60–1048.52, 1095.89–1131.45, 1152.51–1224.10, 1257.60–1342.66, 1583.25–1655.50, 1702.65–1745.60, 1767.60–1873.10, 1937.60–2085.60, 2163.60–2255.60, 2277.60–2320.54`.

- 孝贤广场 nominal 28 m gap: `[1224.10, 1252.10]` (center s=1238.10, z≈0.8). It fully contains the xiaoxian spawn clearance window `[1230.31, 1251.37]`. The merged gap extends to 1257.60 only because crosswalk @1245's 22 m window ends there.
- Mid-block crosswalk station `1245` is **inside** the plaza gap, so no separate rail break is needed; `1075` is suppressed by int_0060, `1585` by int_0098, `1415` by elevation (these are not extra gaps).
- `int_0089` (T with 西支河北路), `int_0094` (T with 西支河南路) and `int_0098` (T with 古亭老街) plus bridge produce one continuous no-rail zone `1342.66–1583.25`; this is the 西支河大桥 landmark opening (see §5.2).

### 4.2 `rd_0005` — 观鱼大街 / 观鱼大道, length 733.01 m

| s range (m) | len | cause / source | median world start → end |
|---|---:|---|---|
| `0.00–18.00` | 18.00 | endcap (east core boundary x=1201.11) | `(1201.11,-743.04) → (1183.22,-745.03)` |
| `45.60–67.60` | 22.00 | crosswalk @55 | `(1155.79,-748.09) → (1133.93,-750.52)` |
| `189.49–241.57` | 52.08 | int_0012 北环路 × 观鱼大道 (poly 196.2–234.9 ±6.7) | `(1012.78,-763.90) → (967.01,-764.01)` |
| `385.60–407.60` | 22.00 | crosswalk @395 | `(823.11,-757.87) → (801.13,-756.93)` |
| `555.60–577.60` | 22.00 | crosswalk @565 | `(653.27,-750.61) → (631.29,-749.68)` |
| `601.42–649.43` | 48.01 | int_0013 + int_0017 (北环路 × 观鱼大道 T; traverses 608.1–642.7) | `(607.52,-748.16) → (559.61,-745.01)` |
| `701.50–733.01` | 31.51 | int_0014 + int_0020 西支河桥 × 观鱼大道 bridge_head + endcap | `(507.65,-741.60) → (476.21,-739.53)` |

Kept rail runs (6): `18.00–45.60 (27.60), 67.60–189.49 (121.89), 241.57–385.60 (144.03), 407.60–555.60 (148.00), 577.60–601.42 (23.82), 649.43–701.50 (52.07)`.

- Raw crosswalk @225 is suppressed by roadBuilder because it lies within 9.5 m of int_0012 → no extra gap.
- The `rd_0004` bridge continuation of the corridor has **no generic rails** (full bridge skip). Its own bridge railing colliders remain owned by `roadBuilder.ts`.

### 4.3 `rd_0015` — 建设路, length 272.65 m

| s range (m) | len | cause / source | median world start → end |
|---|---:|---|---|
| `0.00–18.00` | 18.00 | int_0053 建设路 × 文昌路 (poly 0.0–7.9 +6.7 = 0–14.6, expanded to 18) + endcap | `(929.65,-349.14) → (947.57,-347.46)` |
| `254.65–272.65` | 18.00 | endcap (east core boundary x=1201.11) | `(1183.19,-325.39) → (1201.11,-323.71)` |

Kept rail run (1): `18.00–254.65` (236.65 m, 118 modules per line, 354 modules). No periodic crosswalks on `secondary_branch`, no landmarks or spawns within influence.

---

## 5. Landmark access gaps and 7-spawn clearance

### 5.1 Landmark mapping (all 7 named landmarks + off-network findings)

Use **projected access station**, not `carve_radius_m` (using the raw radius would carve 68–88 m holes at 孝贤广场/人民商场 and blow past 28 m). A landmark is "on-road" only if its center is within ~30 m of a road centerline (fits 孝贤 11.7 m, 县政府 29.1 m to local `rd_0031`, 中石化 21.0 m, 建设小学 12.3 m, bridge 1.5 m; excludes 飞跃 63.5 m and 市民中心 130.1 m).

| landmark (IR / micro-scene) | world `(x,z)` | road / projection | gap rule and exact interval |
|---|---|---|---|
| 孝贤广场 (`xiaoxian_square`) | `(0, 0)` | `rd_0003`, `s=1238.10`, `lat=-11.7` | **28 m** centered `s=1238.10` → `[1224.10,1252.10]`; merged with crosswalk/spawn → final `[1224.10,1257.60]` (33.50 m). Spawn `xiaoxian-square` inside this gap. |
| 湖陵二路西支河主桥 (`huling2_xizhi_bridge`) | `(14.61, 197.47)` | `rd_0003`, `s=1437.0`, `lat=-1.5`; plus `rd_0004` bridge | No separate gap needed: full elevated/bridge clear `[1369.2,1514.8]` + `int_0089`/`int_0094` merges to `[1342.66,1583.25]` (240.59 m). `rd_0004` whole-road skip. |
| 鱼台县政府 (`yutai_county_government`) | `(28.62, -876.63)` | nearest carriageway `rd_0031` (unnamed `secondary_branch`, 7 m), `s=158.94`, `lat=+29.10` | **24 m** `[146.94,170.94]` if guardrails are extended to `rd_0031`. Spawn `county-government` on same road `s=131.18, lat=+2.80` → spawn gap `[120.7,141.6]`; island between 141.6 and 146.9 is 5.3 m < 12 → merge to **`[120.7,170.9]` (50.2 m)**. Target corridors have no rail within 134.6 m; required only for city-wide branch implementation. |
| 飞跃时代广场 / 人民商场 (`renmin_plaza_feiyue_era`) | `(480.18, 741.07)` | **No road frontage**: nearest centerline is a 5 m riverside trail at 63.5 m; nearest old-town carriageway `rd_0010` is 121.9 m; footprint bbox `x[448.5,511.86], z[709.39,772.75]` | **No road guardrail gap** (no guardrail can be in front of it). Spawn `renmin-plaza` `(482.78,812.5)` is 428.8 m from `rd_0003`, 50.5 m from `rd_0010` centerline → untouched by target-road guardrails and hard clearance passes. |
| 鱼台市民中心 (`yutai_civic_center`) | `(30.49, -1155.04)` | **No road frontage**: nearest `rd_0003` 130.1 m, `rd_0041` 194.7 m | **No road guardrail gap.** Spawn `civic-center` `(33.09,-1097.0)` is 128.3 m from `rd_0003` → clearance passes automatically. |
| 中石化 (`sinopec`, micro-scene) | `(441.14, 602.26)` | `rd_0009` 鱼新一路, `s=782.62`, `lat=+21.0` | Cluster with 建设小学: midpoint `s=774.105`; **28 m** → `[760.11, 788.11]`; both projections (`765.59`, `782.62`) lie inside. Only relevant if guardrails are extended to 鱼新一路. |
| 建设小学 (`jiangshen-school-gate`, micro-scene) | `(460.30, 634.39)` | `rd_0009`, `s=765.59`, `lat=-12.3` | Same 28 m cluster gap `[760.11, 788.11]`. Spawn `yuxin-sinopec` on `rd_0009` `s=817.20, lat=-2.80` needs separate spawn gap `[806.8, 827.6]` (~21 m at Rgen=10.75); island 788.1→806.8 = 18.7 m ≥12 so keep two gaps. |

(5 IR landmarks + 中石化 + 建设小学 = the 7 named landmark driveways.)

### 5.2 7 spawn points — exact clearance verification

Spawn coordinates are `PROP_SPAWN_CLEARANCE_POINTS` (`propAssembler.ts:247–255`). Hard requirement **≥10.5 m** from any visual guardrail module **and** any guardrail collider segment. Set `PROP_SPAWN_CLEARANCE_M = 10.5` (currently 10, line 246) and add `+ 1e-6` or use `<=` so exactly 10.5 is rejected. Replace center-only pruning for guardrails with **point-to-segment distance** (`min distance(spawn, moduleSegment) >= 10.5`), because a 2 m module whose center is 10.51 m away can still reach 9.5 m.

| spawn id | coords | relevant line geometry | generated gap (Rgen=10.75) | verified clearance after gaps/trim |
|---|---|---|---|---|
| `default-huling2` | `(-23.93,-94.65)` | `rd_0003` s=1141.98, lat=+5.50; lines 0, +7.65, −7.65 → lateral diffs 5.50, 2.15, 13.15 | `[1131.45, 1152.51]` (21.06 m) | nearest is +7.65 line/edge: `sqrt(10.53² + 0.02²)` ≥ 10.5; with whole-module centering margin +0.0–1.0 m; **≥10.5** |
| `xiaoxian-square` | `(-5.95, 3.18)` | `rd_0003` s=1240.84, lat=−5.50; nearest −7.65 diff 2.15 | spawn gap `[1230.31,1251.37]` lies wholly inside plaza gap `[1224.10,1252.10]` → final merged gap ends `1257.60` | nearest rail edge s distance `≥ 16.7 m` (≫10.5) |
| `xizhi-bridge` | `(5.63, 152.86)` | `rd_0003` s=1391.03, lat=+5.50; inside bridge opening `[1342.66,1583.25]` | spawn gap `[1380.50,1401.56]` inside bridge zone | nearest rail edge `≥ 48 m` (≫10.5) |
| `renmin-plaza` | `(482.78, 812.5)` | target roads: `rd_0003` 428.8 m, `rd_0015` 1244.6 m, `rd_0005` 1552 m | none needed on target corridors | min distance to any target-road rail line `> 420 m` |
| `county-government` | `(57.83, -851.95)` | target `rd_0003` 134.6 m; local `rd_0031` s=131.18, lat=+2.80 | target: none; local branch if used: `[120.7,141.6]` (spawn circle), merged with govt driveway to `[120.7,170.9]` | target ≥129.9 m; local ≥10.5 by construction |
| `civic-center` | `(33.09, -1097.0)` | target `rd_0003` 128.3 m | none needed | ≥123.6 m to nearest target line |
| `yuxin-sinopec` | `(408.18, 628.26)` | target roads: nearest centerline `rd_0003` 367.2 m; local `rd_0009` s=817.20, lat=−2.80 | target: none; local `rd_0009`: `[806.8,827.6]` at Rgen 10.75 | target `> 350 m`; local ≥10.5 by construction |

- Current `PROP_SPAWN_CLEARANCE_POINTS` uses 10 m and `pruneSpawnClearance()` at lines 7754–7785 checks only `(item.x, item.z)` centers — upgrade to `10.5 m` and, for guardrails/colliders, check segment distance.
- All spawns are verified by construction; the only spawn-generated opening on the named target corridors is `default-huling2` (`[1131.45,1152.51]`, 21.06 m), with `xiaoxian-square` and `xizhi-bridge` absorbed by bigger feature gaps.

---

## 6. Collider policy — lightweight, deterministic, zero snagging

### 6.1 Baseline ledger (keep this invariant explicit)

| source | count | notes |
|---|---:|---|
| bus shelters (`collected.busShelters`) | **48** | 12 IR `bus_stop/shelter` × 4 oriented-rect edges (`2.75×1.15 m` half extents) |
| `planterColliders` | 0 | no `planter` prop batches in current IR |
| stone balustrades (`collected.balustrade`) | 0 | no stone/bank railing batches; fallback never runs while `railing` populated |
| legacy guardrails (`collected.guardrail`) | 0 | deliberately not passed to collider builders today |
| **current total** | **48** | `props.colliders.length === 48` |

### 6.2 Recommended new policy (guardrails collide, but only new target runs)

Keep the flat `colliders` tuple output (main maps to `kind:'obstacle'`), **first 48 entries untouched**, then append guardrail chain segments:

- **Scope:** only the three new target-corridor line sets (`rd_0003`, `rd_0005`, `rd_0015`) get colliders. Legacy guardrails on other roads remain visual-only (current behavior). Bridge/elevated segments get none (bridge own colliders from `roadBuilder.ts`).
- **Per-run grouping:** group placements by `(roadId, layer)` and by contiguous kept run. Never call global `pushChainedModuleColliders(collected.guardrail)` — it links any nearest modules within 2.9 m and can bridge layers or skip runs <10 m (no collider emitted). Write a new `pushRunCollider` that consumes a run's module list:
  ```
  // run trimmed to whole modules: s0 .. s0 + 2*N
  // chunk into <= 6 modules (12 m) per collider segment
  for k in 0..ceil(N/6)-1:
      a = s0 + k*12
      b = min(s0 + N*2, a + 12)
      emit segment on the layer lateral from (s=a,lat) to (s=b,lat)
      // exact shared endpoints between adjacent chunks; split earlier if yaw change > 2°
  ```
- **Coverage:** segment endpoints span the full run from first module outer edge to last module outer edge (not merely module centers), so no half-module is uncollided. At chunk joints reuse identical coordinates (optionally 0.02 m overlap); `resolveCircleCollisions` resolves face-interior contacts before endpoints, preventing backward kicks at collinear joints.
- **Count:** per-line modules from §4: `rd_0003` 767, `rd_0005` 256, `rd_0015` 118 → 3,452 modules total (≈6,904 m of rail per line total). At 12 m chunking → **405 + 135 + 60 = 600 collider segments**; `48 + 600 = 648` total, `MAX_COLLIDERS = 1600` leaves ample margin. Add a guardrail budget `MAX_GUARDRAIL_COLLIDERS = 800` and count check; if ever exceeded, skip whole runs (never partial) and log.
- **Do not emit collider-only or visual-only orphans:** every kept run ≥12 m gets its own collider chunks; any run <12 m was merged away. Every collider segment is within a visual run.
- **No collider inside gap:** a module/collider may approach the gap boundary no closer than the trimmed run's actual `start`/`end`; assert `segEnd <= gap.a - 0.02 || segStart >= gap.b + 0.02` using the exact gap table. On straight approaches gaps are 18–28 m, so with rider disc radius 0.45 m there is ≥17.1 m clear width for the rider center (min U-turn diameter is only `2 × 1.05/tan(32°) ≈ 3.36 m`).
- **No pinches:** min separation between adjacent parallel lines is 3.75 m (`建设路` 0 / ±3.75) or 7.65 m (`arterial` 0 / ±7.65) — always ≫ `2×RIDER_RADIUS = 0.9 m`. Gap ends across all three lines share the same `s` window, so turning lines are perpendicular to all rails (no staggered S-traps).
- **Spawn hard check (applies to colliders too):** after building, assert for all 7 spawn points and every collider segment `pointSegmentDistance >= 10.5`. Generation used 10.75 radius on all affected lines; trim-to-even-modules only widens distances.
- **Elevation:** skip colliders when `road.isBridge || sampleY(x,z) > 0.03`; prop colliders have no `minY/maxY` (`main.ts:1962-1967`), so a collider on the 西支河桥 ramp would block the deck/approach rider at all elevations. Flat ground only.
- **Order/determinism:** sort appended segments by road order `rd_0003 → rd_0005 → rd_0015`, layer order `median → bike+/edge+ → bike−/edge−`, then ascending `s`. This makes `props.colliders` reproducible across runs and preserves the first 48 bus-shelter entries.

### 6.3 Why this is non-snagging

- Colliders are 1D segments of a 0.34 m-wide rail; rider is a 0.45 m disc with 3-round projection relaxation (`RIDER_RADIUS = 0.45`, `WALL_SLIDE_ROUNDS = 3`, `resolveCircleCollisions` `spatialCollision.ts:587+`; called from `bikePhysics.ts:664+`). Endpoints are handled by radial push-out and face interiors are solved first, so collinear 12 m chunk joins do not catch a wheel.
- The default bot route (`RIGHT_LANE_OFFSET_M = 5.5`, `main.ts:321`, `computeSliceRoute` at 933+) stays in the bike lane center at lat 5.5; with curb rail at 7.65 its edge is at 7.48, leaving `7.48 − (5.5+0.45) = 1.53 m` clearance. Median at 0 is `5.5−0.45−0.17 = 4.88 m` away. On `建设路`, bot offset = 2.8 m; edge rail at 3.75 (edge 3.58) leaves `3.58 − (2.8+0.45) = 0.33 m` and median leaves `2.18 m`.
- Every transition between a rail and open asphalt is either a ≥18 m feature gap with straight (normal) ends or a 18 m endcap at the core boundary; no diagonal rail ends, no sub-12 m islands, and no collider inside crosswalk/stop-line paint.

---

## 7. Acceptance checklist for Slot 10

1. `rd_0003`/`rd_0005`/`rd_0015` each have exactly 3 line layers (`median`, `bike+/edge+`, `bike−/edge−`); no duplicate 孝贤大道 / 观鱼大街 emission; no generic rails on `rd_0004` or elevated `rd_0003` samples.
2. Old IR `railing` rows on target roads are dropped before emission; non-target legacy rows remain and are gap-clipped if city-wide pass enabled.
3. All junction gaps include polygon span + 6.7 m pads and never enter a junction / approach crosswalk / stop line; point gaps are 18/21.1/22/24/28 m; no gap <18 m; all kept runs ≥12 m and even-module trimmed.
4. All 18/7/2 gap intervals in §4 match (tolerance ±0.05 m; use `atan2(-tz,tx)` rotation and `(-tz,tx)` lateral offset).
5. All 7 spawns have point-to-segment clearance ≥10.5 m for both visual modules and collider segments; `PROP_SPAWN_CLEARANCE_M` upgraded to 10.5; spawn pruning checks segment distance, not just centers.
6. `props.colliders`: first 48 entries are the original bus-shelter rect edges; appended guardrail segments = per-run 12 m chunks (~600; 648 total) ≤ `48 + 800`, ≤ `MAX_COLLIDERS`; no segment in any gap; no collider at elevated sample.
7. Draw calls unchanged (same `collected.guardrail` → `buildGuardrailKit()` one `InstancedMesh`; target modules ≈3,452 vs old target rows 2,821, total guardrail instances ≈7,388 incl. legacy).
8. Off-network landmarks 飞跃时代广场 and 市民中心 are documented as no-frontage (no phantom gap); 中石化/建设小学 and 县政府 gap rules are available only if the city-wide rail extension covers `rd_0009` / `rd_0031`.

---

## 8. Primary source references

- `src/props/propAssembler.ts`: spawn points 246–278; constants 181–201, 608–611; railing batch handling 2800–2857; fallback railings 3351–3407; crosswalk helper 4562–4576; collider helpers 4047–4152; final collider output 8215–8224; spawn prune 7750–7785.
- `src/props/streetFurniture.ts`: `GUARDRAIL_MODULE_LENGTH = 2.0` 1156; `buildGuardrailKit()` 1163–1223 (base 0.34 m × 0.34 m, rails/height).
- `src/world/roadBuilder.ts`: `PROFILE_SPECS` 205–276 (`arterial_4lane` bike lane 3.0); crosswalk constants 104–106; junction/approach markings 4173–4300; periodic crosswalk bands 4332–4370; curb/sidewalk 0.15 m.
- `src/materials/roadShader.ts`: bike boundary line at `halfWidth − uRoadBikeLaneWidth` 366–374.
- `src/physics/spatialCollision.ts`: `RIDER_RADIUS = 0.45`; `resolveCircleCollisions` 587+; segment kinds/minY semantics 28–52.
- `src/physics/bikePhysics.ts`: collision integration 664–810; min steering radius inputs 58–70.
- `src/props/vehicles.ts`: traffic lane laterals 3794–3804 (car ±1.75/±5.25, ebike 7.85); `propAssembler.ts:3719–3722` tricycle lateral.
- `src/main.ts`: `RIGHT_LANE_OFFSET_M = 5.5` 321; prop collider mapping 1962–1967; slice route 933+.
- `tools/map-compiler/yutai_compiler/props_gen.py`: current IR railing generation 425–455.
