# Wave 12 Phase-0 · Real Baidu Streetview 1:1 Ground-Truth Reality-Gap Audit — Slot 16 (QA-16)

- Auditor: QA-16 · Division 6 (`GEMINI-N-Accept-6`)
- Date: 2026-12-24
- Assigned targets: `corridor_09` (湖陵二路 中), `corridor_10` (湖陵二路 南)
- Slot metadata: `/tmp/yutai-real-streetview-gt/meta/slot-16.json`
- GT fetcher: `/tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets corridor_09,corridor_10 --slot 16`
- Targets spec: `/tmp/yutai-real-streetview-gt/targets.json`
- Isolation: read-only against repo + `/tmp/yutai-sv-cache` + `/tmp/yutai-sv-freshness`; writes only under `/tmp/yutai-real-streetview-gt/` (2 PNGs, `meta/slot-16.json`, `meta/target-corridor_0x.json`, this report, `probe/` scratch crops). Zero tracked repo files, `dist/` or port 4188 touched; no builds / no browsers run.

## Slot summary

| targetId | corridor | GT PNG | paired 3D PNG | sid | captureDate | zoom | stationDistM | yaw/pitch/fov | freshnessViolation | 1:1 Fidelity |
|---|---|---|---|---|---|---|---|---|---|---|
| corridor_09 | 湖陵二路 中 (z=-940, southbound) | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_09.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` | `0901630012210706175149501HM` | 20210706 | z=4 (8×4 tiles → 4096×2048 equirect) | 8.66 m | -175.636° / +4° / 72° | false | **3.00 / 10** |
| corridor_10 | 湖陵二路 南 (z=-780, southbound) | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_10.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` | `0901630012210705181257327HM` | 20210705 | z=4 (8×4 tiles → 4096×2048 equirect) | 5.41 m | -176.094° / +4° / 72° | false | **3.20 / 10** |

**Audit-coverage caveat (important when reading the 3D side):**
- Both targets' `nearestAuditShotPng` is `11_county_government.png` (a 22 m-high free-cam hero shot of 鱼台县人民政府 at world (28.6, -815) looking north), at **128.79 m** (`corridor_09`) and **139.69 m** (`corridor_10`) from the corridor anchors. It is **not** a street-level southbound view of 湖陵二路 at z=-940 / z=-780 — there is **no audit shot anywhere on 湖陵二路 between z=-94.6 and z=-1155**.
- To judge the 3D corridor itself, this audit additionally inspected the only same-road street-level 3D renders: `dist/audit-shots/19_huling2_2021_streetscape.png` (z=-175, northbound, 2021-07 streetscape), `01_spawn_first_person.png` (z=-94.6, southbound), plus `12_civic_center.png` (z=-1155) and `16_horizon_edge.png` (z=-1190) for the northern 湖陵二路 look, and the IR (`yutai-ir.json.gz`) buildings / props / road profile / facade manifest in the two view cones.
- The shipped `dist/audit-shots/*.png` are timestamped **17:36**; the repo source now has newer Wave-12 edits (e.g. `src/props/trees.ts` mtime **22:55** with 行道树涂白 + 砖红警示环 code). The 17:36 PNGs **do not** show whitewashed trunks; the score below is against the shipped PNGs (the source edit has not been visually baked/verified in an audit render yet).

---

## Target 1 — `corridor_09` (湖陵二路 中)

### Metadata header
- **targetId**: `corridor_09` — `corridorName`: 湖陵二路 中 — road: 湖陵二路 (IR `rd_0003`, `arterial_4lane`, lanes 4, width 15.0 m, bike_lane_w 4.0 m, sidewalk_w 5.0 m, `has_guardrail: true`, `has_median: true`)
- **GT PNG**: `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_09.png` — 1280×720, RGB PNG
- **Paired 3D PNG**: `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` — 1280×720 (`nearestAuditShotId: shot_11`, 128.79 m away; same-road street-level references: `19_huling2_2021_streetscape.png`, `01_spawn_first_person.png`)
- **Station**: `sid = 0901630012210706175149501HM`, `captureDate = 20210706`, `timelineDates = ["202107"]`, `freshnessViolation = false`, `stationRoadName = 湖陵二路`, `stationWorldX/Z = -76.38 / -935.10`, `stationDistM = 8.66`, `moveDir/heading = 175.95°`
- **Render pose**: anchor `worldX/Z = -83.517 / -940.0`; `yawDeg = -175.636` (app yaw, bearing 175.64° = southbound), `pitchDeg = +4.0`, `fovDeg = 72.0`
- **Pano/zoom**: `zoomLevel = 4`, `tileGrid = 8x4` (32 × 512 px = **4096×2048** equirect), `panoSource = repo_cache_z4`, `zoomFallback = false`, `epochPolicy = nearest_2021_within_120m`

### Real Baidu Streetview inventory (2021-07-06, overcast white sky, flat light, ~2.32 m eye height in middle southbound lane)
- **Concrete signs / Chinese text visible**:
  - One **blue highway-style guide sign** (two stacked blue panels with white text/arrows) on a pole at the right edge of the carriageway ~180–250 m ahead (x≈675 px, y≈380 px). Characters are below legibility at 1280×720 output — no shop names, no street-name boards, no billboards anywhere in frame.
  - Small blue plate on a left-side lamp pole (illegible).
  - No commercial shop signage whatsoever in frame (this is a parkway / civic green-belt segment, not a shop row).
- **Buildings / stories / materials / roofs / setbacks**:
  - **Left (east) foreground-mid**: one modern **4–5 story flat-roof building** with a wide **dark-grey overhanging eave/cornice**, light blue-grey horizontal-panel facade and a top-floor recessed balcony band with glass balustrade; roughly 2/3 of the volume hidden behind the tree belt; setback ≈ **25–35 m** from the carriageway edge.
  - **Skyline ahead-left (~350–600 m)**: twin/joined **~30-story residential towers** (rose-brown / mauve-brown facade, white vertical stair-core strip with a column of small windows, dense punched windows) + an adjacent **~28-story** tower of the same palette; a **~15-story blue-grey glass** office/hotel slab behind them; a separate **~25–30-story light beige residential tower** right of centre.
  - **Right (west) side**: no buildings visible — continuous green belt + tree screen.
  - No civic landmark, monument, bridge or roofline silhouette visible; no shopfront aprons.
- **Road cross-section**:
  - Asphalt **6-lane dual carriageway (2 × 3 lanes)**, divided only by a **double-yellow centre line** (weathered/faded, bottom-left foreground). **No raised median, no median fence, no 机非隔离护栏** anywhere in the frame.
  - Southbound carriageway (ours): 3 lanes + white dashed lane dividers + **solid white right edge line**; left (northbound) carriageway: 3 lanes + dashed dividers.
  - **Separation to non-motorised traffic**: raised **boxwood hedge strip** (~0.8–1.0 m wide, ~0.5–0.7 m tall, concrete/kerbed base) along the right edge line; behind it a **separated dark-asphalt side path** (~3–4 m) where an e-bike rides; then an outer hedge + double row of street trees. Left side mirrors this (median/side hedge strip + trees + white lamp poles).
  - **非机动车道标线**: no painted bike-lane icon or bike-lane boundary line on the carriageway; bikes use the side path behind the hedge — no `门前硬化水泥坪` (no shops); the side path is paved asphalt/brick, not a wide grey-tile plaza.
- **Street trees & whitewash**:
  - Dense, near-continuous mature broadleaf street-tree canopy both sides (~8–12 m tall, canopy width ~6–8 m, spacing ~6–9 m, two rows on the right green belt).
  - **行道树树干涂白 confirmed**: trunks painted white from the base up to ~1.1–1.2 m with a **red/orange warning band** at the top of the whitewash — clearly visible on the right foreground trunks (x≈1000–1260 px) and left-side trunks.
  - Continuous boxwood hedges along both carriageway edges; a deep dark tree belt behind the right side path.
- **Streetlights / furniture / vehicles**:
  - Slender **white/silver single-arm streetlight poles** with curved arm + cobra-head LED, both sides, spacing ~35–40 m; one blue-based pole on the far-left green belt; no utility poles/wires on this segment.
  - Traffic: white sedan directly ahead (right lane), red hatchback/SUV + white SUV + several white/silver sedans in the left lanes, dark car + blue car on the opposite carriageway; a small white e-bike rider at the far-left carriageway edge; an **e-bike/scooter rider (dark clothes, white bag) on the right side path** behind the hedge; a parked scooter at the left hedge. **No buses, no 电瓶三轮篷车 (enclosed e-trikes), no trucks** visible in this frame; no pedestrians clearly visible.
  - `©Baidu` road watermarks; Baidu car hood (upside-down "Baidu 百度地图") bottom-centre.

### Brutal 3D vs real-photo reality gaps (`corridor_09`)
1. **Paired 3D PNG is not this street view at all.** `11_county_government.png` is a 22 m-high hero shot of the 5F beige classical 鱼台县人民政府 with a giant grey-tiled forecourt, flanking 5–6F beige slabs and flat farmland horizon — none of which matches the tree-lined 湖陵二路 at z=-940 (the real 县政府 is ~120 m ESE at bearing 119°, outside the 104.5° horizontal FOV). There is **no audit shot at z=-940** (coverage hole 128.79 m).
2. **Wrong road cross-section.** 3D 湖陵二路 is the IR `arterial_4lane` profile (4 lanes, 15 m) with a continuous **white 京式护栏** on both sides (IR props: **178 `railing/jing_guardrail` modules within 90 m** of the anchor; visible in `01_spawn_first_person.png` and `19_huling2_2021_streetscape.png`). Real corridor: **6 lanes (2×3)**, **zero metal guardrail**, double-yellow only — separation is raised **hedge strips + separated side path + deep tree belt**. 3D has no roadside hedge strip, no separated side path, and the sidewalk is an oversized light-grey tile slab with a yellow tactile strip (real: hedge strip + asphalt/brick side path).
3. **Vegetation lacks the real parkway character & whitewash.** Real: near-continuous tall canopy + 2 tree rows + continuous hedge strips + **whitewashed trunks with red band**. 3D shipped PNGs: sparse stylized platanus (27 `street_tree/platanus` within 90 m ≈ half the real density), brown bare trunks, big faceted canopies, **no whitewash / no red ring visible in any 17:36 audit PNG** (Wave-12 `trees.ts` whitewash edit at 22:55 is not reflected in the shipped audits), no roadside hedge strip.
4. **Skyline & buildings wrong scale/type.** Real ahead-left: **~28–32F rose-brown towers (~85–95 m) + ~15F blue-grey glass slab + beige ~25–30F tower**. 3D: **zero buildings within 200 m** in the view cone; the tallest in-cone structures are **12F / 35.7 m beige `highrise_residential` at x≈137–168, z≈-617…-393** — roughly **2.5× too short**, wrong colour, and 250–550 m away (only 3 `civic_compound` slabs ≤5F / 17.7 m within 200 m); the real left-side **4–5F grey-blue flat-roof building with dark overhanging eave** is absent. `facade-manifest.json`: **0 real-facade atlas entries within 160 m** — every building here is a procedural box.
5. **Missing props / dynamics / weather.** Missing: blue two-panel direction sign on the right; moving traffic (3D street shots show an empty road — 0 cars; real has 9–10 vehicles) and the 2 e-bike riders (one on the separated side path); blue-based lamp poles; **overcast white sky** (GT09 is 2021-07-06 overcast/flat; 3D renders are sunny blue-sky afternoon with hard shadows).
6. **HUD truthfulness (paired 3D PNG)**: top-left readout says 「谷亭老街巷 · 向西北」 on a shot targeting 县政府 / 湖陵二路 — the free-cam hero shot copies the parked rider's road text, not the viewed corridor (Div-5).

**Positives (credit where due):** road is at the right world position/orientation; double-yellow centre + white dashed lines + white edge line exist; street trees + lamp posts exist; 3D correctly has no shop row on this parkway segment.

### 1:1 Real-Streetview Fidelity Score
**corridor_09 = 3.00 / 10** — only the coarse "wide double-yellow arterial with trees and lamps" archetype matches; cross-section (4-lane + 京式护栏 vs 6-lane + hedge strip/side path), vegetation (bare sparse trees vs dense whitewashed double-row canopy + hedges), skyline (2.5× under-scaled beige 12F vs 30F rose-brown towers + glass slab), missing sign/traffic, and the paired 3D PNG being a different view altogether all pull it to the low end.

### Top 3 actionable Wave 12 fixes (`corridor_09`)
1. **Div-2** — Rebuild the 湖陵二路 north-leg (z∈[-1000,-700]) cross-section: 2×3 lanes + double-yellow, **remove 京式护栏** (IR `has_guardrail:true` is wrong for this stretch), add raised **boxwood hedge strips + separated asphalt/brick side path + green belt**, replace the oversized grey-tile sidewalk / yellow tactile strip, add the right-side **blue direction sign** (2 panels).
2. **Div-4** — Restore the parkway vegetation: double-row mature 法桐/国槐 canopy (8–12 m), **whitewashed trunks 0→1.15 m (#e4e2da ≤242) + 4 cm brick-red ring 1.15–1.19 m** (verify the 22:55 `trees.ts` Wave-12 edit is actually rendered in the next audit rebuild — shipped 17:36 PNGs show none), continuous 0.5–0.7 m hedges both edges; add moving white/red sedans + 2 e-bike riders (one on the side path) and white single-arm lamp poles.
3. **Div-3 (+Div-1)** — Fix skyline & left-side building: upscale the in-cone 12F/35.7 m beige towers to ~28–32F rose-brown with white vertical stair-core strips + a ~15F blue-grey glass slab; add the left-side 4–5F grey-blue flat-roof building with dark overhanging eave behind the tree belt; bake real 2021-07 facades for this corridor (today 0 real-facade entries within 160 m).

---

## Target 2 — `corridor_10` (湖陵二路 南)

### Metadata header
- **targetId**: `corridor_10` — `corridorName`: 湖陵二路 南 — road: 湖陵二路 (IR `rd_0003`), approaching the IR signalized intersection 北环路(观鱼大街) × 湖陵二路 at (-68.23, -720.02), ~60 m ahead
- **GT PNG**: `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_10.png` — 1280×720, RGB PNG
- **Paired 3D PNG**: `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` — 1280×720 (`nearestAuditShotId: shot_11`, 139.69 m away; same-road street-level references: `19_huling2_2021_streetscape.png`, `01_spawn_first_person.png`)
- **Station**: `sid = 0901630012210705181257327HM`, `captureDate = 20210705`, `timelineDates = ["202107","201603"]`, max-TimeLine `0901630012210705181257327HM` selected, `freshnessViolation = false`, `stationRoadName = 湖陵二路`, `stationWorldX/Z = -67.57 / -777.33`, `stationDistM = 5.41`, `moveDir/heading = 176.94°`
- **Render pose**: anchor `worldX/Z = -72.27 / -780.0`; `yawDeg = -176.094` (bearing 176.09° = southbound), `pitchDeg = +4.0`, `fovDeg = 72.0`
- **Pano/zoom**: `zoomLevel = 4`, `tileGrid = 8x4` (4096×2048), `panoSource = repo_cache_z4`, `zoomFallback = false`, `epochPolicy = nearest_2021_within_120m`

### Real Baidu Streetview inventory (2021-07-05, sunny blue sky with clouds, soft shadows, ~2.32 m eye height in rightmost through lane)
- **Concrete signs / Chinese text visible**:
  - **Hedge-island garden sign** (right-turn slip lane, right foreground): dark bark/polygonal frame, white/blue-sky/green landscape print, red-brown text **「积极争创 / 省级食品安全县」** (two lines; smaller red/blue sub-lines and a small landscape caption below are illegible). Mounted in the boxwood hedge with a **black-and-white striped kerb edging**.
  - **Overhead gantry**: blue **triangular warning sign** (white pedestrian/children pictogram + small plate) on a long horizontal arm carrying ~6 white/black **camera pods** (ANPR / surveillance), with green signal heads on a second arm behind.
  - **Right background commercial building**: white 2–3F building with a **red circular emblem/logo + blue characters 「鱼台农商…」** (reads like 鱼台农商银行), partly occluded by trees.
  - Far-left lawn: light-green/white publicity board (illegible); white steel canopy shelter with a **red banner** on the right sidewalk (illegible); red decorative wall behind it; green traffic lights (3) + far-left red signal.
  - No shop-row signage in frame (consistent with the green-belt / civic setting).
- **Buildings / stories / materials / roofs / setbacks**:
  - **Ahead-left (~400–550 m)**: twin **~30–32F residential towers** (rose-brown/beige-brown facades, white vertical stair-core strip with small windows, stacked balconies) + a third **~28–30F** tower of the same style; a grey-blue **~18–20F** slab tucked behind trees; distant beige mid-rises.
  - **Right background**: a beige **~24F** residential tower; 5–6F grey/white apartment blocks; the white 2–3F red-logo/blue-sign commercial building; red-brick/white low blocks behind the tree belt.
  - **Right foreground-mid**: white **steel canopy shelter with flared roof + red banner** (~60–70 m ahead on the right sidewalk); a **golden-yellow carved pillar sculpture with red base** behind the sign island; **white ornamental balustrade fence** (stone-look) along the right side road; low white-and-red fence walls.
  - **Left mid-ground**: dark green tree belt (poplars/willows), **white ornamental balustrade fence** along a side path/parking area, small white canopy pavilion.
  - Roofs: flat roofs on towers/slabs; flat/hip on low blocks; flared steel canopy on the shelter. Setbacks: right sidewalk ~5–6 m pinkish-red brick; trees ~1–3 m behind hedge; buildings 25–40 m behind the tree screen.
- **Road cross-section**:
  - Signalized 4-leg intersection ~60 m ahead (**观鱼大街/北环路 × 湖陵二路**). Our southbound carriageway: ≥3 through lanes (two visible lanes with **large white straight-ahead arrows**, solid white lane dividers) + a **right-turn slip lane** separated by a raised **hedge island** (boxwood hedge, black-white striped kerb, carrying the food-safety sign); left side: a **median hedge strip with low dark ornamental fence** and the opposing carriageway beyond; **double-yellow centre line** visible at bottom-left edge.
  - **机非隔离护栏**: no metal 京式 guardrail — separation by hedge islands, low ornamental fence and the white balustrade on the side road. **非机动车道标线**: no painted bike-lane icon visible; e-bikes use the slip lane / side roads. **门前硬化水泥坪**: none (no shops) — sidewalks are pinkish-red/grey brick tiles with tree pits.
- **Street trees & whitewash**:
  - Large mature broadleaf trees (法桐/国槐-type) along the right side, canopy closing over the sidewalk/slip lane, spacing ~7–9 m; **trunks whitewashed to ~1.15–1.2 m with a red band** — 3 right-foreground trunks clearly show white base + red ring.
  - Continuous boxwood hedge strips (~0.6 m) along the road edge/islands; a tall dense poplar/willow belt in the left distance; dark tree belt behind the right sidewalk.
- **Streetlights / furniture / vehicles**:
  - White **double-arm ornamental lamp posts** at the intersection corners (white poles, twin curved arms) + standard white poles; a **tall lattice telecom mast** (~35–40 m) right of centre in the background; overhead camera gantry pole; white fence/balustrade; no utility wires.
  - Traffic: **white SUV ahead in the left lane (blue plate 鲁H…)** + white sedan directly ahead and several white cars queued at the light; white cars on the left side road; a **pink/red enclosed electric trike** crossing the side road on the left; an **e-bike rider (white shirt) on the right-turn slip lane**; more scooters near the right sidewalk; **no bus** visible.
  - `©Baidu` road watermarks; Baidu car hood bottom-centre.

### Brutal 3D vs real-photo reality gaps (`corridor_10`)
1. **Paired 3D PNG is the same unrelated hero shot** (`11_county_government.png`, 139.69 m away) — the 县政府 plaza from 22 m, not the 观鱼大街 × 湖陵二路 intersection view; no audit shot exists at z=-780.
2. **Intersection detail missing.** Real: right-turn **slip lane + raised hedge island** with black-white striped kerb and the **「积极争创 省级食品安全县」** garden sign; **overhead camera gantry** (blue triangle warning + ~6 camera pods) + corner double-arm signals; white **balustrade fence** along the right side road; white **flared steel canopy shelter with red banner**; **golden carved pillar sculpture**; white 2–3F building with **red round logo + blue 「鱼台农商…」** sign. 3D IR/props near the anchor only contain: **2 cantilever traffic signals, 1 `road_sign/t_sign`, 1 `bus_stop/shelter` (at -52.5, -826.5 — 47 m behind the camera), 268 京式护栏 modules** (which do not exist in the real photo). No slip lane, no hedge island sign, no camera gantry, no balustrade, no canopy at the corner, no gold pillar, no red-logo commercial building.
3. **Skyline scale & horizon wrong.** Real ahead-left: twin **~30–32F rose-brown towers with white stair-core strips** + third ~28–30F + beige ~24F tower right. 3D cone's tallest: **12F / 35.7 m beige `highrise_residential` at x≈137–168, z≈-617…-393** (260–410 m, pushed to the left edge) — ~2.5× too short and wrong colour; the distant 3D horizon degenerates into flat beige/olive farmland + cypress rows (see `11_county_government.png` / `16_horizon_edge.png`), not a dense county-town skyline. `facade-manifest.json`: **0 real-facade entries within 160 m** (and 0 in the visible tower cluster).
4. **Trees / sidewalk / whitewash.** Real: big canopy trees with **whitewashed trunks + red ring** in pinkish-red brick sidewalk; hedge islands/median hedge + low dark fence; tall poplar belt left. 3D shipped PNGs: flat grey-tile sidewalk + yellow tactile strip, brown bare-trunk stylized platanus (44 within 90 m), **no whitewash/red ring rendered in the 17:36 PNGs**, no hedge island, no median hedge/fence, no poplar belt; sidewalk material wrong (grey tile vs red brick).
5. **Lanes / markings / dynamics.** Real: two through lanes with large white **straight arrows** + slip lane + solid white lines + double yellow; queued white SUV/sedans; pink e-trike; e-bike on slip lane; black-white striped kerbs. 3D: 4-lane arterial with 京式护栏, no lane arrows / slip lane / striped kerb in the corridor renders, and **0 moving/parked vehicles** in the 3D street shots (empty road in `01_spawn` / `19`).
6. **What 3D gets right:** the IR does carry the **signalized 北环路 × 湖陵二路 node at (-68.23, -720.02)** with 2 cantilever signals + 1 road sign, street trees, double-arm + single-arm lamps, and a bus shelter nearby; the GT10 sky (sunny blue) matches the 3D afternoon lighting. Also HUD copy on the paired 3D PNG again reads 「谷亭老街巷 · 向西北」 (wrong road for this location, Div-5).

### 1:1 Real-Streetview Fidelity Score
**corridor_10 = 3.20 / 10** — the signalized intersection exists at the right spot and the wide-road + trees + white lamp posts archetype survives, so it edges `corridor_09`; but the signature slip-lane hedge island + food-safety sign, camera gantry, canopy shelter, balustrade, gold pillar, red-logo bank building, 30F rose-brown skyline (vs 12F beige), whitewashed trunks, brick sidewalk, lane arrows and all vehicles/e-trikes are missing from the shipped 3D.

### Top 3 actionable Wave 12 fixes (`corridor_10`)
1. **Div-2 + Div-3** — Detail the 观鱼大街 × 湖陵二路 node: right-turn **slip lane + raised hedge island with black-white striped kerb + 「积极争创 省级食品安全县」 sign**, overhead **camera gantry** (blue triangle warning plate + camera pods) and corner double-arm signals, **remove 京式护栏** through the intersection, add straight-ahead lane arrows + solid lane lines + double-yellow; wire these onto the existing IR signalized node at (-68.23, -720.02).
2. **Div-3 (+Div-1)** — Landmark & skyline substitution: white **flared steel canopy shelter with red banner**, golden carved pillar sculpture, **white ornamental balustrade fence** along the right side road, white 2–3F commercial building with **red round logo + blue 「鱼台农商…」** sign; upscale the cone's 12F/35.7 m beige towers (x≈137–168, z≈-617…-393) to twin **30–32F rose-brown towers with white vertical stair-core strips** + beige 24F right + poplar belt; eliminate the flat farmland horizon around the town core; add real 2021-07 facades (0 real-facade entries today).
3. **Div-4 + Div-5** — Right-side **pinkish-red brick sidewalk** with tree pits + continuous hedge strips (island + median with low dark ornamental fence); big-canopy street trees with **whitewashed trunks + 4 cm brick-red ring** (confirm the Wave-12 `trees.ts` edit renders in the next audit rebuild); add white double-arm intersection lamps + lattice telecom mast; traffic: queued white SUV/sedans, **pink/red enclosed e-trike** on the side road, e-bike rider on the slip lane; fix the HUD road readout on free-cam hero shots (「谷亭老街巷」 is wrong for 县政府 / 湖陵二路).

---

## Cross-target systemic notes (for Manager triage)
1. **Audit-coverage hole on 湖陵二路 north leg**: the 22 audit shots jump from `shot_21`/`01_spawn` (z=-94.6) to `shot_11`/`shot_12` (z=-815/-1155 heroes). Add street-level southbound audit shots at `corridor_09` (z=-940) and `corridor_10` (z=-780) so future real-vs-3D 1:1 comparisons use same-pose pairs instead of a 130 m-off hero shot.
2. **IR road profile for 湖陵二路 north leg is inaccurate vs 2021-07 imagery**: `rd_0003` says `arterial_4lane`, width 15 m, `has_guardrail: true`, `has_median: true` — real z∈[-1000,-700] is a 2×3-lane parkway with double-yellow only, **no metal guardrail**, and hedge-strip-separated side paths. This single IR profile error drives both corridor's cross-section mismatch (Div-2 + IR owner).
3. **Whitewash timing**: the 17:36 audit PNGs predate the 22:55 `trees.ts` 行道树涂白 edit — any Wave-12 fix verification must re-render audit shots; do not treat the source edit as delivered.
4. **Towers under-scaled globally**: IR caps residential towers at 12–18F (35.7–53.7 m); the real Yutai 2021 skyline on 湖陵二路 is dominated by 28–33F rose-brown towers (~85–95 m) with white stair-core strips — a city-wide Div-3 skyline calibration item.
5. **Zero real-facade atlas entries** within 160 m of either anchor — Div-1 should extend the 2021-07 `spine_2021` facade bake to the northern 湖陵二路 civic/parkway segment.
