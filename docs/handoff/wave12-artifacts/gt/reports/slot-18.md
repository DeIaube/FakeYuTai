# Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth & Reality-Gap Audit · QA-18

- **Inspector:** QA-18 (Acceptance Inspector, Division 6 / `GEMINI-N-Accept-6`)
- **Slot:** 18 · **Targets:** `corridor_13` (建设路 东), `corridor_14` (湖凌三路 北)
- **Date:** 2026-12-24 · **Fetcher:** `/Users/bytedance/project/bike-around-yutai/.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets corridor_13,corridor_14 --slot 18` (exit 0, 2 ok, 0 failed)
- **Isolation:** Zero tracked repo files edited; `dist/` untouched; port 4188 untouched; zero builds; zero browsers launched. Only writes: the 2 GT PNGs (by fetcher), `meta/slot-18.json` (by fetcher), inspection crops under `/tmp/yutai-real-streetview-gt/slot-18-crops/`, and this report.
- **GT PNG dimension check:** both `1280×720` RGB (PIL-verified; corridor_13 1,207,776 B, corridor_14 1,135,173 B). Both `freshnessViolation == false`, `epochFallback == false`, `zoomFallback == false`, `panoSource == repo_cache_z4`, `panoSize == [4096, 2048]`, `tileGrid == 8x4`, `expectedEpoch == 2021-07`.
- **Scoring note:** the 1:1 Fidelity Score measures **how closely the 3D frame reproduces the real 2021 place**, not Wave 10 internal craft polish. A clean 3D scene that is the wrong place scores low.
- **Resolution honesty note:** the cached z4 panorama is 4096×2048 (≈11.4 px/deg); GT is upsampled to 1280×720 at 72° FOV (≈17.8 px/deg). Small Chinese shop-sign glyphs are therefore ~10–20 px tall and **cannot be reliably OCR'd**. Where text is illegible this report says so explicitly and does **not** invent shop names.

> **Headline finding both targets share:** there is **no matched-perspective 3D street-level render** for either corridor. `targets.json` maps `corridor_13` to `19_huling2_2021_streetscape.png` (shot_19, 湖陵二路 · 向北, camera at (-18.66, -175.39), **392.92 m** away) and `corridor_14` to `11_county_government.png` (shot_11, 鱼台县人民政府 hero shot, camera at (28.6, 22, -815), HUD 「谷亭老城街巷 · 向西北」, **598.11 m** away). Neither paired frame depicts its target corridor — they are used below only as evidence of engine rendering conventions. The 3D corridor state itself is audited read-only from the IR (`public/data/yutai-ir.json.gz`), the real-facade manifest (`public/assets/facades/facade-manifest.json`), and builder source (`src/world/roadBuilder.ts`, `tools/map-compiler/yutai_compiler/props_gen.py`).

---

## Shared 3D-corridor facts (IR / source / manifest, read-only)

| Fact | `corridor_13` (建设路 东) | `corridor_14` (湖凌三路 北) |
|---|---|---|
| Anchor road in IR | `rd_0028` — **no `name` in IR**; `road_class=secondary`, **`profile_id=secondary_branch`**, `width_m=7.0`, `lanes=5` (noisy), `bike_lane_w=0.0`, `sidewalk_w=3.0`, `has_guardrail=false`, `has_median=false`, length 1303.7 m | `rd_0002` **name `湖陵三路`** (note spelling mismatch: IR/station `湖陵三路` vs corridorName `湖凌三路`); `road_class=secondary`, `profile_id=arterial_4lane`, `width_m=15.0`, `lanes=4`, `bike_lane_w=4.0`, `sidewalk_w=5.0`, `has_guardrail=true`, `has_median=true`, length 2338.17 m |
| `roadBuilder.ts` profile (lines 224–297) | `secondary_branch`: widthHint 7, sidewalkWidth 3.0, lanesPerSide 1, bikeLaneWidth 0, **doubleYellow false**, dashedLanes false, crosswalks false, laneWidth 3.25 → 7 m two-lane old-town alley look (centre dashed white only) | `arterial_4lane`: widthHint 15, sidewalkWidth 5.0, lanesPerSide 2, bikeLaneWidth 3.0 (clamped in-envelope: 2×2.25 m motor lanes + 3.0 m side bike band), **doubleYellow true**, dashedLanes true, crosswalks true, laneWidth 3.5; white bicycle stencils on arterial (`crossSectionFor`, lines 333–362) |
| `jing_guardrail` placement (`props_gen.py` §5, lines 421–458) | none (`profile_id != arterial_4lane`) | **continuous railings along both carriageway edges** — offset `width_m/2 + 0.15 = 7.65 m` each side, skipped within 13 m of intersections |
| IR `prop_batches` within 100 m / 250 m of checkpoint | 100 m: **15** (`street_lamp/single_arm` 15 only) · 250 m: 68 (58 single-arm lamps + 10 `street_tree/willow`). **Zero** platanus, hedge, railing, signal, road sign, bus stop, parked bike, utility pole | 100 m: **268** (222 `railing/jing_guardrail`, 37 `street_tree/platanus`, 7 `street_lamp/double_arm`, 1 `road_sign/t_sign`, 1 `traffic_signal/cantilever`) · 250 m: 1117 (896 railings, 142 platanus, 30 double-arm + 29 single-arm lamps, 11 `parked_bike/ebike` + 1 `sanjiao`, 4 cantilever signals, 2 t_sign, 2 `bus_stop/shelter`) |
| Real-facade atlas tiles (`facade-manifest.json`) | corridor `jianshe_2021` = 3 tiles city-wide; nearest to checkpoint `bld_00541` (x 130.71, z −276.96, **222 m away**, streetFront true, 11.64×35.7 m). **0 tiles at the checkpoint** | corridor `huling3_2021` = **1 tile city-wide**: `bld_00512` (x −503.11, z −343.5, **440 m away**, streetFront true, 12.27×5.9 m). **0 tiles at the checkpoint** |
| IR buildings within 150 m of checkpoint | **14**: 7× `highrise_residential` (all **F12**, h 35.7 m, `real_stone_paint`, flat except 1 gabled, `#e2d8c4/#d9cdb8/#d6c7b4/#b9a68d`) + 6× `old_town_house` (F2–5, 5.7–14.7 m, hipped/flat, `painted_plaster`) + 1× `industrial_warehouse` (F2, 6.1 m, corrugated). **0 shop_units, 0 `street_shophouse`, 0 commercial** | **18**: 15× `highrise_residential` (**7× F15 h 44.7 on EAST/left side; 8× F18 h 53.7 on WEST/right side**), 3× `old_town_house` F1; `real_stone_paint` 15 / `painted_plaster` 3; flat 11 / gabled 7; colours `#c7b299/#cfc3ae/#d9cdb8/#e2d8c4/#b9a68d/#d6c7b4/#c9b79c`. **0 shop_units**, 1 front edge. Nearest tower 57 m |
| Side of nearest towers (view basis) | camera looks EAST → right = south (z > −311.3): `bld_00543` (x 366.8, z −270.2, **44 m**, F12 flat `#e2d8c4`), `bld_00545` (x 306.8, z −267.5, **61 m**), `bld_00542` (105 m), `bld_00578/00580` (104/105 m); **north/left** starts at 102 m (`bld_00458` F2, `bld_00451` warehouse, `bld_00464` F4, `bld_00435` F4, `bld_00438` F2, `bld_00461` F12 at 137 m) | camera looks SOUTH → left = east (x > −561.6): F15 towers at 57–74 m (`bld_00188/00181/00177/00180`), `bld_00195` 87 m; right = west (x < −561.6): F18 towers at 65 m (`bld_00185`), 84 m (`bld_00192`), 99 m (`bld_00197`), 100 m (`bld_00160`), 102–137 m (`bld_00193/00150/00138`) |

---

## Target 1 — `corridor_13` (建设路 东, looking east along 建设路)

### Metadata Header

| Field | Value |
|---|---|
| targetId | `corridor_13` |
| corridorName / roadName | 建设路 东 / 建设路 |
| category | `corridor_checkpoint` |
| Anchor note | IR rd_0028 centerline at x=350, looking east along road tangent |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_13.png` (1280×720) |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/19_huling2_2021_streetscape.png` (shot_19, HUD 湖陵二路 · 向北 — **different road, nearest audit shot 392.92 m away, not 1:1**) |
| `sid` | `0901630012210705135658452HM` |
| `captureDate` | `20210705` (timeline `202107` only; epochPolicy `nearest_2021_within_120m`) |
| `zoomLevel` | `4` (z4, 8×4 tiles, 4096×2048 pano, `panoSource: repo_cache_z4`, `zoomFallback: false`) |
| `stationDistM` | `6.46` m (station road 建设路; station world 343.84, −309.35; device height 2.32 m; station pitch 2.4°, roll 0.41°; moveDir 84.01°) |
| Pose | worldX `350.0`, worldZ `-311.321`, yawDeg `-86.581`, pitchDeg `4.0`, fovDeg `72.0`, bearingDeg `86.581` (≈ due east) |
| `freshnessViolation` | `false` |
| Render stats | meanLum 145.58, nonBlackFrac 0.9991, nonWhiteFrac 0.9946 |

### Real Baidu Streetview Inventory (2021-07-05, bright summer midday/afternoon, blue sky with white cumulus, hazy horizon)

**Signage / Chinese text actually legible at 1280×720**
- **No shop name is reliably legible** at 1280×720 (glyphs ≈10–20 px; do not fabricate). Foreground of the **south/right 2–3-storey commercial podium** carries, left→right:
  - a **red signboard** with white/yellow characters (illegible);
  - a **white horizontal signboard** with a **gold/brown stylised emblem** + gold Chinese characters, 3–4 glyphs, **partially occluded by a street tree** — first glyph resembles 「山」 or a similar peaked mark; **remainder not reliably readable**;
  - a **blue signboard** at the right frame edge with a **red circular emblem/seal** + large white/red characters — **cut off by the frame edge and not reliably legible**;
  - a **red horizontal banner** on a low wall/fence at ground level in front of the podium (white text, illegible).
- **Red metal-framed roadside notice board (宣传栏)** on the **north/left** side: red steel frame, white inner poster with small text (illegible at this resolution).
- No overhead road-guide sign or direction board is visible in this frame.
- Baidu street-view car hood (blue, upside-down 「Baidu 百度」 logo) intrudes at bottom centre.

**Buildings: story counts, colours, materials, roofs, setbacks**
- **South/right side (dominant):** a high-rise residential complex immediately beside the road:
  - two tall towers whose tops are cropped by the frame — **at least 18–24 storeys visible**; one tower (further west/left in frame) has a **cream/white tile façade** with a dense grid of small windows; the nearer tower is **grey-blue with white vertical bands** and rows of dark windows, with a **dark-grey side wall and a white vertical stair/elevator strip**; external AC units on some walls; **flat roofs** with simple parapets.
  - street-level **2–3-storey commercial podium** in **grey stone/tile cladding** with dark glazing and the fascia signs above; setback small — podium frontage sits roughly **10–15 m from the kerb** behind a **clipped green hedge strip (~1–1.5 m high)** and a **roadside parking strip** with parked cars.
- **North/left side (opposite):** **no buildings in the near/mid field** — a continuous **green belt / tree belt** with mature broadleaf trees, grass/scrub and open green land (looks like undeveloped fields or a tree nursery) behind the trees; a small white structure far back in the distance. Far horizon: low grey/white mid-rise blocks (~4–6 F) and a tree line at the vanishing point.
- **No landmark, no bridge, no river, no civic silhouette in this frame.**

**Road cross-section**
- Wide **asphalt carriageway** with heavy **large dark asphalt patches/repairs** (weathered, mottled surface), running straight to the east vanishing point.
- **Double solid yellow centre line** (curving gently from bottom-left to centre distance) — **no raised physical central median, no centre guardrail**.
- **Approx. 2 lanes each direction** (eastbound right of the double yellow, westbound left) plus a **roadside parking/shoulder band on the right** separated by a **short dashed white line**, with a **solid white edge line** along the parked-car row.
- **机非隔离护栏: NONE visible** anywhere in the frame (no metal motor/non-motor guardrail).
- **非机动车道标线 (bike-lane markings/icons): NONE visible** — no bicycle pictogram or painted bike band; the scooter rider simply rides in the right motor lane.
- **Left (north) side:** at the foreground a **side-road mouth** curves in with a **pink/red brick-paved turning island/gore** and a **white zebra crosswalk** across the side road; beyond it, a **paved brick/paver edge** and grass verge to the tree belt.
- **No 门前硬化水泥坪 (hardened cement shopfront apron) directly on the street** — the shop podium is screened by the hedge + parked-car strip; the parking strip surface reads as asphalt/concrete; the sidewalk/apron behind the hedge is hidden.
- Streetlights: grey/silver curved-arm poles along both sides; **concrete utility poles with crossarms and multiple high-voltage overhead wires** crossing the sky diagonally on the right and at the left.

**Street trees & real Yutai props/traffic**
- **North/left:** continuous belt of **large mature broadleaf trees** (dense rounded canopies, ~8–12 m, spacing ~5–8 m; species not distinguishable at 1280×720 — appear plane/locust/poplar-type broadleaf), with **younger/planted trees carrying white tripod support stakes (树木支撑架)** along the front line.
- **South/right:** medium broadleaf street trees planted in the hedge strip in front of the podium (spacing ~6–8 m, canopies ~5–7 m); **lower trunks read pale/whitish with darker mottling** — ambiguous between **树干涂白 whitewash** and natural pale mottled bark at this resolution; **not conclusively verifiable — do not add a painted lime band until confirmed at higher-res**.
- **Vehicles/props:** silver **compact flatbed light truck** (minivan cab + drop-side cargo bed with **red/white reflective strips**) in the left foreground (westbound); **black Audi A6 sedan** (blue plate) at the left side-road mouth; **rider on a red/black electric scooter/moped** in a **white floral-pattern sun-protection jacket + cap** riding away eastbound in the right lane; a dark e-bike/scooter further ahead near the right kerb; a **yellow compact car** parked far left; **parked rows** along the right kerb (white Ford Focus hatchback nearest, silver sedan, white SUVs, dark cars) and along the far left; a white van/box car far ahead.
- **3 green plastic wheelie dumpsters (垃圾桶)** lined up on the left paved edge near the side-road mouth; **red metal-framed 宣传栏 notice board** nearby.
- **No 电瓶三轮篷车 (enclosed e-trikes) and no bus** clearly visible in this frame.

### Brutal 3D vs Real-Photo Reality Gaps
1. **No matched-perspective 3D render exists (Div-3/audit infra).** The paired `19_huling2_2021_streetscape.png` is **392.92 m away on 湖陵二路 · 向北** — a dense 5–6 F shopfront commercial street with white metal guardrails, foreground zebra, red-brick compound wall + green lawn, and big blobby trees. Real corridor_13 is the **east peripheral stretch of 建设路**: open green belt/fields on the left, high-rise towers + podium on the right, no guardrail, no foreground zebra, no red-brick wall/lawn. The frame shares nothing with the target place.
2. **Wrong road class/width/paint (Div-2 / IR).** `rd_0028` is built as `secondary_branch`: **7 m carriageway, 1 lane per side, doubleYellow=false, dashedLanes=false, crosswalks=false, bikeLaneWidth 0** — a narrow residential alley with a dashed white centre line, **and no road `name`** (HUD/minimap can't label 建设路). Real: ~15–17 m kerb-to-kerb wide asphalt, **double solid yellow**, 2+2 lanes, dashed white lane/parking separation + white edge line, pink-brick side-road island + zebra, heavily patched dark asphalt. The 3D corridor is literally a different road type.
3. **Buildings & streetwall wrong (Div-1 + Div-3).** Real south side: **18–24 F** cream-tile / grey-blue residential towers + **2–3 F grey stone commercial podium with four visible fascia/banner signs**. IR south side has 7× `highrise_residential` **F12 (35.7 m)** — **too short by 6–12 storeys**, flat generic `#e2d8c4` `real_stone_paint` facades, **0 shop_units**, no podium, no fascia signs, no real facade tile (nearest `jianshe_2021` tile is `bld_00541` **222 m away**). North side: real is **green belt/open land with no buildings**; IR places 6× `old_town_house` (2–5 F plaster, hipped) + 1× corrugated warehouse starting **102 m** away — **fake houses in what should be a green belt**.
4. **Zero trees/hedges/props near the checkpoint (Div-4).** Within 100 m IR has **only 15 single-arm street lamps**; within 250 m: 58 lamps + 10 `street_tree/willow`. Real: continuous large-canopy **tree belt** on the left with **white tripod tree stakes**, **hedge + street-tree row + roadside parking** on the right, **3 green dumpsters**, **red 宣传栏**, **concrete utility poles + high-voltage wires**. 3D gives a bare 3 m sidewalk with no canopy, no hedge, no dumpsters, no notice board, no poles, no overhead wires.
5. **Road geometry dead-ends (Div-2/Div-3).** `rd_0028` ends at `(480.74, −365.72)` — **~140 m east of the checkpoint** (at the 西支河 riverside); a separate `rd_0015` named 建设路 restarts at x≈929.65. The real road runs straight to a distant low-buildings/trees vanishing point. Spawning here, the 3D street stops dead ~140 m ahead.
6. **Traffic & street life missing (Div-4).** No oncoming silver flatbed mini-truck with red/white reflective strips, no black Audi A6 at the side road, no e-scooter rider in white floral sun jacket, no dark e-bike, no parked-car rows (Ford Focus hatchback, silver sedans, white SUVs), no yellow compact. (No enclosed e-trikes should be added — none in GT.)
7. **Tone/light mismatch (Div-5).** Real is harsh bright summer midday, heavily patched mottled asphalt, hazy horizon, power lines across the sky; 3D is clean uniform asphalt in flat afternoon light.

### 1:1 Real-Streetview Fidelity Score (0.00–10.00)

**2.2 / 10** — Matched-perspective 3D evidence: **0/10 (does not exist; paired shot is 392.92 m away on a different road)**. IR-level thematic overlap: ~2.2/10 — the 3D does put F12 high-rise residential towers on the **correct (south/right) side** 44–61 m from the anchor, but they are 6–12 storeys too short, have **no podium and 0 shop units / 0 real facades**, the road is a **7 m two-lane alley without double yellow** instead of a wide 4-lane arterial with double yellow + parking shoulder, the north side is fake 2–5 F plaster houses/warehouse instead of open green belt, and there are **no trees (except 10 distant willows), no hedges, no dumpsters, no notice board, no poles/wires, no vehicles** within 100 m. Spawning on 建设路东 in the current build would show almost nothing recognisable from the 2021 Baidu panorama.

### Top 3 Actionable Wave 12 Fixes
1. **[Div-2 · road cross-section]** Re-profile `rd_0028` and give it `name: 建设路`: upgrade from `secondary_branch` (7 m alley) to a ~15–16 m **4-lane (2+2) secondary arterial** — **double solid yellow centre**, white dashed lane dividers, solid white edge lines, a **right-side parking/shoulder band** separated by a short dashed white line, a **pink/red brick-paved side-road turning island + zebra** at the left side-road mouth, and a **weathered/patched dark-asphalt** material; keep `has_guardrail=false`, no centre median, no bike-lane icons (none in GT). Extend 建设路 east past x≈481 so the road does not dead-end 140 m ahead.
2. **[Div-1 + Div-3 · real facades + buildings/setbacks]** South/right streetwall: rebuild the towers as **18–24 F** cream-tile / grey-blue residential towers (dense small-window grid, white vertical stair band, dark-grey side wall, external AC units, flat parapet roofs) standing behind a **2–3 F grey stone-tile commercial podium** with real 2021-07 fascia atlases: white sign w/ gold emblem + gold chars (partially tree-occluded), blue sign w/ red circular emblem + white/red chars, red sign + ground-level red banner (names illegible in GT — crop/derive at higher source). Set podium ≈10–15 m from the kerb behind a hedge + parking strip. **Remove the 6 `old_town_house` + 1 warehouse on the north side** and make it a **green belt / tree belt / open fields**.
3. **[Div-4 · trees/props/traffic]** North/left: continuous mature broadleaf tree belt (~8–12 m, ~5–8 m spacing) + **young trees with white tripod support stakes**, a **red metal-framed 宣传栏 notice board**, **3 green wheelie dumpsters**, concrete crossarm utility poles + multi-wire overhead lines; right/south: hedge strip (~1–1.5 m) + street-tree row (pale mottled trunks — do NOT add a lime whitewash band unless verified at higher res) + parked-car rows; traffic: oncoming **silver flatbed mini-truck with red/white reflective strips**, **black Audi A6** at the side road, **e-scooter rider in white floral sun jacket**, dark e-bike, yellow hatchback, white Ford Focus hatchback/silver sedans/white SUVs parked right; no enclosed e-trikes. (Div-5: harsh summer midday light + hazy horizon.)

---

## Target 2 — `corridor_14` (湖凌三路 北, looking south along 湖陵三路)

### Metadata Header

| Field | Value |
|---|---|
| targetId | `corridor_14` |
| corridorName / roadName | 湖凌三路 北 / 湖凌三路 (IR road name `湖陵三路`; station road 湖凌三路) |
| category | `corridor_checkpoint` |
| Anchor note | IR rd_0002 (湖陵三路) centerline at z=-780, looking south along road tangent |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_14.png` (1280×720) |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` (shot_11, 鱼台县人民政府 hero, HUD 谷亭老城街巷 · 向西北 — **different location, nearest audit shot 598.11 m away, not 1:1**) |
| `sid` | `0901630012210705181405466HM` |
| `captureDate` | `20210705` (timeline `202107` current, `201603` historical; epochPolicy `nearest_2021_within_120m`) |
| `zoomLevel` | `4` (z4, 8×4 tiles, 4096×2048 pano, `panoSource: repo_cache_z4`, `zoomFallback: false`) |
| `stationDistM` | `5.43` m (station road 湖凌三路; station world −556.38, −778.69; device height 2.32 m; station pitch 2.66°, roll 0.39°; **moveDir 357.76° = north**) |
| Pose | worldX `-561.648`, worldZ `-780.0`, yawDeg `-177.361`, pitchDeg `4.0`, fovDeg `72.0`, bearingDeg `177.361` (≈ due south) |
| `freshnessViolation` | `false` |
| Render stats | meanLum 99.5, nonBlackFrac 0.9859, nonWhiteFrac 0.9925 |
| Orientation note | Station moveDir is **north** but the perspective looks **south (rearward)**. The camera sits in the **east (northbound) carriageway**; therefore **left of frame = east** (`x > −561.6`) and **right of frame = west**. Northbound vehicles approach the camera (facing it), southbound traffic recedes beyond the double yellow on the right. |

### Real Baidu Streetview Inventory (2021-07-05, overcast/cloudy pale blue-grey sky, bright diffuse light, soft shadows)

**Signage / Chinese text actually legible at 1280×720**
- **Red recruitment banner** (white Chinese characters) tied across the **east/left side median hedge and tree trunks**: legible portion **「…跃报名应征」** (likely 「踊跃报名应征」 — first glyph cropped/illegible) and smaller line **「鱼台县人民武装部…」** (rest illegible at 1280×720 — do **not** invent the remaining characters). This is a **conscription/public notice banner**, not a shop sign.
- At the intersection ahead: a **small blue street-name plate** on the signal-gantry pole (text illegible), and a dark horizontal (blank-looking) plate on the gantry arm.
- **No shopfront/retail fascia is legible in this frame** — the nearest commercial block is the **dark charcoal 2–3 F podium** at the base of the white slab tower on the right with a **dark fascia band** (no readable text). No 门前硬化水泥坪 shopfront apron exists in this frame.
- Baidu street-view car hood (blue) at bottom centre.

**Buildings: story counts, colours, materials, roofs, setbacks**
- **West/right side (dominant landmark):** a **large white/cream ~18–20-storey slab tower** — regular grid of small square windows (~20 bays wide), flat roof with a distinctive **white steel-lattice/truss crown/frame** along the top, and a slim **mast/tower-crane** at its right edge. In front of it sits a **dark charcoal-grey 2–3-storey commercial podium** (dark horizontal fascia band, dark glazing) and the **west side-median hedge + tree row + frontage parking**. Setback ≈40–60 m from the centreline.
- **Centre-right beyond the intersection:** a second **~16–18-storey white/cream apartment block** with a repeating window grid and white top frame; a dark low-rise commercial base; and a **white pyramidal/tensile canopy/tent** at the right corner of the intersection. Ornamental **multi-globe 玉兰灯 (magnolia-cluster) lamp** near the corner.
- **East/left side:** a large **open parking lot/plaza** packed with parked cars (white SUVs/sedans, dark vans), pedestrians and scooter riders, backed by a **dense tree belt**. Behind the trees: a long **red-brown/red-brick 6-storey residential slab block** (repeated sections, pale-grey vertical stair bands, flat roofs) with a **cream/beige ~15–18-storey tower** rising behind it; a **long elevated concrete viaduct/bridge deck on columns under construction** spanning the mid-ground; behind it an **unfinished concrete-frame building** with yellow-orange/beige sections (~8–10 F). At the extreme left edge: a **light-grey stone-clad classical-style civic/institutional building** (only a sliver visible — not identifiable). Ornamental multi-globe lamp at the plaza edge.
- **No traditional tiled roofs; flat roofs dominate.**

**Road cross-section**
- **Dual carriageway with planted side medians, not a centre median** (three-part layout):
  1. **East frontage/service road + large open parking plaza** (left of frame) — parked cars, pedestrians, scooters, green bin.
  2. **East side median green strip**: raised **grey concrete kerb** + continuous **clipped low green hedge (~0.8–1 m)** + row of **mature broadleaf street trees** (dark rough trunks). The red banner is tied across this strip.
  3. **Northbound carriageway (camera side):** **2 lanes**, asphalt; **solid white edge line** at the left kerb; **white dashed lane divider** down the middle; **double solid yellow centre line** to the right of the camera.
  4. **Southbound carriageway (right of the double yellow):** 2+ lanes with **white dashed lane dividers**, **solid white edge line** on the far side, and **white straight-ahead lane arrows** painted approaching the intersection.
  5. **West side median green strip** (right of the southbound lanes): raised kerb + low hedge + row of (smaller) street trees separating the main lanes from the **west frontage/service road & parking** (a dark van and cars parked).
  6. Beyond the west strip: frontage parking + the white slab tower / dark podium.
- **机非隔离护栏: NONE visible** — no metal motor/non-motor guardrail anywhere in frame; separation is by kerbed green side medians and frontage roads.
- **非机动车道标线 (bike-lane markings/icons): NONE visible** — no bicycle pictogram or painted bike band; the dashed white line on the camera side divides the two northbound motor lanes; non-motor traffic uses the carriageway / frontage roads.
- **Intersection ahead:** signalized — a **horizontal cantilever signal gantry arm** extending from the east (left) pole across the northbound lanes with multiple vertical signal heads (+ dark horizontal plate), **red signals lit** in the distance, crosswalks across the junction.
- **No 门前硬化水泥坪 shopfront apron** — frontage is parking/frontage road + hedged side medians (arterial, not a shopfront street).

**Street trees & real Yutai props/traffic**
- **Side-median trees:** mature broadleaf street trees (~8–10 m) on the east strip, smaller ornamental broadleaf trees (~5–7 m) on the west strip, both planted in **continuous low hedges**; **trunks dark grey-brown — NO lime whitewash (树干涂白) visible** in this frame. Species not distinguishable at 1280×720 (broadleaf; likely plane/locust/ash-type — do not overclaim).
- **Tree belt** behind the east parking lot (~10–12 m canopy wall).
- **Streetlights:** tall grey curved-arm single/double poles along both sides + **ornamental multi-globe 玉兰灯 clusters** at the plaza edge and right intersection corner.
- **Vehicles:** **white Toyota Camry sedan** (blue plate) approaching in the adjacent northbound lane, **maroon/dark-red sedan** behind it (both northbound, facing camera); **white SUV** southbound moving away beyond the double yellow; assorted distant cars; a **blue-and-white large vehicle (bus-like/truck)** in the east parking area; rows of parked cars in the east plaza and along the west frontage (dark van etc.).
- **People/props:** pedestrians and a rider on an **orange/red scooter** in the east plaza; white canopy/tent at the right corner; **green bin** in the plaza.
- **No 电瓶三轮篷车 (enclosed e-trikes)** clearly visible; **no bus on the main carriageway** clearly identifiable.

### Brutal 3D vs Real-Photo Reality Gaps
1. **No matched-perspective 3D render exists (Div-3/audit infra).** The paired `11_county_government.png` is the 鱼台县人民政府 hero shot **598.11 m away** (HUD 「谷亭老城街巷 · 向西北」): 4-storey beige neoclassical block with colonnade, rooftop 「鱼台县人民政府」 sign, huge grey-tiled plaza, geometric planters, balustrades, lollipop trees — **zero shared landmarks, road geometry or frontage** with the real 湖陵三路 north corridor. Used below only as engine-convention evidence.
2. **Cross-section partly right, but the real three-part layout is missing and the guardrail/bike band are wrong (Div-2 / IR).** 3D builds `arterial_4lane` 15 m carriageway (2×2.25 m lanes + 3.0 m painted bike band with white bicycle stencils each side), double yellow, dashed lanes, crosswalks + **896 `jing_guardrail` railings within 250 m** (222 within 100 m) at **7.65 m each side**. Real: 2×2 motor lanes + double yellow + dashed white dividers + solid edge lines + straight-ahead arrows, then **raised kerbed green side medians (low hedge + trees) on BOTH sides**, then **parallel frontage/service roads & a big east parking plaza** — **NO metal guardrail and NO painted bike band/bike stencils** in the real photo.
3. **Signature landmarks missing (Div-3).** Real west side is defined by the **~18–20 F white/cream slab tower with a white steel-lattice/truss crown + mast**, standing behind a **dark charcoal 2–3 F podium**; beyond the junction a second **16–18 F white/cream slab** and a **white pyramidal canopy/tent**. Real east side has the **red-brown 6 F residential slabs + cream 15–18 F tower**, a **long elevated concrete viaduct under construction + unfinished yellow/beige concrete-frame building**, and a **light-grey stone-clad civic building** at the far left edge. IR has 15 generic `highrise_residential` boxes (F18 h 53.7 west, F15 h 44.7 east, `real_stone_paint`, gabled roofs on 7 of them!) with **0 shop_units**, **no podium**, **no truss crown**, **no viaduct**, **no red-brick slabs**, **no stone civic building**, **no plaza/parking**. A matched render would look like generic beige towers, not this skyline.
4. **Zero real facades at the checkpoint (Div-1).** The entire `huling3_2021` corridor has **1 tile city-wide** (`bld_00512`, 12.27×5.9 m, **440 m away**); the nearest curb-side landmarks (white slab tower, dark podium, red-brick slabs, stone building) have **no 2021-07 photo-derived facades**. No shop content exists (0 shop_units), so the dark podium fascia and any signage cannot appear.
5. **Trees/hedges/props/traffic mismatch (Div-4).** 3D has 142 platanus trees + 30 double-arm/29 single-arm lamps + 2 bus stops + 11 e-bikes + 1 sanjiao within 250 m — reasonable quantities, but: real street trees sit **inside two continuous clipped low-hedge side medians** with a **dense tree belt behind the east plaza** (3D hedges are hard-scoped to 湖陵二路/孝贤大道 + plaza/park/river — see slot-17 finding — so 湖陵三路 gets **no side-median hedges**), real trees have **dark trunks with no whitewash** (keep it that way), real lamps include **ornamental multi-globe 玉兰灯 clusters** at plaza/intersection (not in IR prop list), real street life = **rows of parked cars in the east plaza + pedestrians + orange/red scooter rider + white Camry/maroon sedan/white SUV**, whereas 3D IR has no parked-car/plaza props at this checkpoint. The **real red banner 「…跃报名应征 / 鱼台县人民武装部…」** on the east median is absent.
6. **Building roof/style noise (Div-3).** 7 of the 15 IR high-rises near the checkpoint have `roof_type=gabled` (F15/F18) — real high-rise slabs are **flat-roofed** with parapets/truss crowns; gabled high-rises are a visible artefact.
7. **Tone/light mismatch (Div-5).** Real is **overcast bright pale blue-grey** with soft diffuse light and no hard shadows; 3D conventions in the paired shots use crisp afternoon sun. (The real corridor also carries a faint haze toward the horizon.)

### 1:1 Real-Streetview Fidelity Score (0.00–10.00)

**3.0 / 10** — Matched-perspective 3D evidence: **0/10 (does not exist; paired shot is 598.11 m away showing a civic hero shot on another street)**. IR-level partial credit: the 3D **does model 湖陵三路 as a 4-lane arterial with double yellow, dashed lanes, crosswalks, cantilever signal, T-sign, platanus rows, double-arm lamps and 15/18-storey residential towers on both sides** — the general "wide urban arterial with high-rise residential" gestalt is right, hence ~3.0/10. But the live corridor is **partly wrong and mostly missing**: continuous jing_guardrails + painted 3 m bike band/stencils are **not in reality**, the defining **hedged side medians + frontage roads + east parking plaza** are absent, the **white slab tower with truss crown + dark podium + second slab + white canopy**, the **red-brick 6 F slabs + cream tower**, the **elevated viaduct + unfinished frame building**, the **stone civic building**, the **ornamental 玉兰灯**, the **parked-car rows/plaza life**, the **red recruitment banner** and **all real facades** are missing, and 7 towers carry wrong gabled roofs. Spawning here would show a generic beige high-rise arterial — recognisable as "a county arterial" but not as this 2021 Yutai place.

### Top 3 Actionable Wave 12 Fixes
1. **[Div-2 · road cross-section]** Rebuild 湖陵三路 to the real **three-part cross-section**: 15 m main carriageway with **double solid yellow centre**, white dashed lane dividers, solid white edge lines, and white **straight-ahead arrows** approaching the junction; then on **BOTH sides** a **raised kerbed side-median green strip** (low clipped hedge ~0.8–1 m + mature tree row); then **parallel frontage/service roads & parking** (east: large open **parking plaza**; west: frontage parking). **Remove the continuous `jing_guardrail` railings** (896 within 250 m) and the **painted 3 m bike band + bicycle stencils** — neither exists in the real frame. Keep the cantilever signal gantry + T-sign + crosswalks; fix the `湖陵三路` vs `湖凌三路` naming inconsistency so HUD matches GT metadata.
2. **[Div-3 + Div-1 · landmarks/real facades]** Build the real skyline: **west** — ~18–20 F white/cream slab tower with dense square-window grid + **white steel-lattice/truss crown** + mast, over a **dark charcoal 2–3 F commercial podium** (dark fascia, no readable text), a second 16–18 F white/cream slab beyond the junction, and the white pyramidal canopy/tent at the right corner; **east** — red-brown **6 F residential slabs** with pale-grey stair bands, a cream 15–18 F tower behind, the **long elevated concrete viaduct on piers** + unfinished yellow/beige concrete-frame building, and the light-grey stone-clad civic building at the far-left edge. Replace the 15 generic F15/F18 boxes (fix the 7 gabled high-rise roofs → flat with parapets); add the one needed 2021-07 real-facade tile for the slab tower/podium (currently `huling3_2021` has 1 tile, 440 m away).
3. **[Div-4 · trees/props/traffic + Div-5 · mood]** Add the two **low clipped hedge side medians** + mature broadleaf street trees (dark grey-brown trunks — **NO lime whitewash**) + the dense tree belt behind the east plaza; add **ornamental multi-globe 玉兰灯** clusters at the plaza edge and right intersection corner; populate the east plaza and west frontage with **rows of parked cars** (white SUVs/sedans, dark vans), pedestrians, an orange/red scooter rider, and a blue-white bus-like vehicle in the lot; roadway traffic: **white Toyota Camry sedan + maroon sedan northbound**, **white SUV southbound**; add the **red banner across the east median hedge/trees reading 「…跃报名应征 / 鱼台县人民武装部…」** (only the legible portion; do not invent the rest); set an **overcast pale blue-grey diffuse-light** preset (soft/no shadows, light haze) instead of hard afternoon sun.

---

## Summary table

| targetId | corridorName | sid | captureDate | zoomLevel | freshnessViolation | stationDistM | GT PNG | Paired 3D PNG (dist) | 1:1 Fidelity Score |
|---|---|---|---|---|---|---|---|---|---|
| `corridor_13` | 建设路 东 | `0901630012210705135658452HM` | 20210705 | 4 (z4 8×4) | false | 6.46 m | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_13.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/19_huling2_2021_streetscape.png` (392.92 m, 湖陵二路·向北 — **not this corridor**) | **2.20 / 10** |
| `corridor_14` | 湖凌三路 北 | `0901630012210705181405466HM` | 20210705 | 4 (z4 8×4) | false | 5.43 m | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_14.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` (598.11 m, 谷亭老城街巷·向西北 hero — **not this corridor**) | **3.00 / 10** |

**Slot-18 mean 1:1 fidelity: 2.60 / 10** — both target corridors have **zero matched-perspective 3D street-level render**; both 3D corridors exist in the IR but diverge from the 2021 Baidu ground truth on cross-section, real facades/signage, skyline/landmarks, vegetation/hedges and street life.
