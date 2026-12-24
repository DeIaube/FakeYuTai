# Wave 12 · QA-17 · Real Baidu Streetview 1:1 Ground-Truth & Reality-Gap Audit — 建设路 西 / 建设路 中 (`corridor_11`, `corridor_12`)

- **Inspector:** QA-17 (Acceptance Inspector, Division 6 · `GEMINI-N-Accept-6`)
- **Generated:** 2026-12-24
- **Mode:** Read-only against repo; writes only under `/tmp/yutai-real-streetview-gt/`
- **Fetcher run:** `/Users/bytedance/project/bike-around-yutai/.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets corridor_11,corridor_12 --slot 17`
  → `2 ok, 0 failed`; `meta/slot-17.json` written.
- **Ground-truth sources:** Baidu Streetview panoramas (repo cache z4, 4096×2048 panos rendered at 1280×720, projection matched to app yaw/pitch/fov).
- **3D comparison evidence:**
  - Paired nearest audit shot for **both** targets is `dist/audit-shots/19_huling2_2021_streetscape.png` (shot_19, 湖陵二路 · 向北, camera at (-18.66, -175.39), yaw 0.0713). **It is NOT 建设路 and NOT east-facing**: 685.34 m (corridor_11) / 252.3 m (corridor_12) away on a different road. No audit shot exists for 建设路 in `dist/audit-shots/` (22 files enumerated). It is therefore used only as evidence of engine rendering conventions; the 建设路 3D corridor itself is audited from the read-only IR (`public/data/yutai-ir.json.gz`), the compiled real-facade manifest (`public/assets/facades/facade-manifest.json`), and the builder source (`src/world/roadBuilder.ts`, `src/world/buildingBuilder.ts`, `src/props/propAssembler.ts`).
- **Important 3D data facts shared by both targets (from IR / source / manifest):**
  - `rd_0028` (the road anchored at both checkpoints) has **no `name` in IR**, `road_class=secondary`, **`profile_id=secondary_branch`**, `width_m=7.0`, `lanes=5` (noisy), `bike_lane_w=0.0`, `sidewalk_w=3.0`, `has_guardrail=false`, `has_median=false`.
  - `roadBuilder.ts` `PROFILE_SPECS.secondary_branch` (lines 253–268): widthHint 7, **lanesPerSide 1, laneWidth 3.25, bikeLaneWidth 0, doubleYellow=false, dashedLanes=false, crosswalks=false**. The 3D 建设路 is therefore built as a **7 m two-lane residential alley** with only a worn dashed white centre line + shoulder lines (`appendMinorRoadMarkings`, lines 5104–5138) — the profile calibrated for Shot 13 古亭老街, not for 建设路.
  - Hedges are hard-scoped to 湖陵二路/孝贤大道 + plaza/park/river (`generateHedges`, `propAssembler.ts:4582+`); 建设路 gets none.
  - Fallback trees only cover arterial/oldTown roads and only fire if the city has zero street_tree batches (`generateFallbackTrees` at `propAssembler.ts:3088`, gate at 3616). The city has 54 platanus batches elsewhere, so 建设路 gets **no fallback trees**.
  - Real-facade manifest has 56 tiles city-wide; corridor `jianshe_2021` has only **3 tiles total** (bld_00541 at x≈131, bld_00530 at x≈-643, bld_00534 at x≈-464), all `isStreetFront=false` (bld_00541 isStreetFront true but 380–831 m away).
- **Tree-trunk whitewash note:** In both GT photos the street trees are mature 法桐 (Platanus) whose lower trunks read **pale grey/cream with natural mottled bark** — there is **no** uniform lime "涂白" white band to ~1.2 m. Do not add a painted white band at these two checkpoints; use pale mottled bark instead.
- **E-trikes note:** **No `电瓶三轮篷车` (enclosed e-trikes) appear in either GT frame.** What is present: e-scooters/e-bikes (incl. a two-rider teal scooter at c12), shared yellow/blue bikes (c12), parked/moving cars.

---

## Target 1 — `corridor_11` · 建设路 西 (Jianshe Rd West)

### Metadata Header
| Field | Value |
|---|---|
| targetId | `corridor_11` (corridorName: 建设路 西, roadName: 建设路) |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_11.png` (1280×720, meanLum 74.17, nonBlack 0.9147) |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/19_huling2_2021_streetscape.png` (shot_19, 湖陵二路 · 向北 — **different road, 685.34 m away, not 1:1**) |
| Anchor | worldX -700.0, worldZ -249.366 (IR rd_0028 centerline) |
| `sid` | `0901630012210705140212052HM` |
| `captureDate` | `20210705` (timeline `202107`, `201604`; policy `nearest_2021_within_120m`) |
| `zoomLevel` | `4` (tileGrid 8×4, pano 4096×2048, `panoSource: repo_cache_z4`, `zoomFallback: false`) |
| `stationDistM` | `3.62` (station at world (-699.73, -252.97), device height 2.32 m, pitch 2.82°, moveDir 267.7° → pano was captured travelling WEST; the requested bearing 86.687° is the look-back direction) |
| `freshnessViolation` | `false` |
| Pose | yawDeg `-86.687`, pitchDeg `4.0`, fovDeg `72.0`, bearingDeg `86.687` (looking east along the road tangent) |

### Real Baidu Streetview Inventory (2021-07-05, summer midday, blue sky + cumulus, strong tree shadows)
**Concrete shop / institution signs & Chinese text (exact):**
- North side (image left), nearest: **"…镇银行"** over English **"… VILLAGE BANK"** — white fascia panel with black lettering and a **red band below**, red/white bank emblem at the left end; first 1–2 characters and the English prefix are occluded by a plane-tree trunk/foliage. Reads as a **village/town bank branch (村镇银行)**. A **white seated stone lion / mascot figure** sits by the bank entrance. Above: **2 upper storeys with dark wall panels and white-framed dark windows**, white trim, flat roof (bank building ≈3 storeys, ~10–11 m).
- Next row to the east (left): **"…山药店"** — **black fascia, white characters**, white square logo block (first 1–2 characters illegible); a red fascia sign immediately to its left (Baidu-blurred) and another red sign to its right; further east small white/red/black shop fascias (illegible), a red-and-white striped roadside kiosk/stall.
- South side (image right), nearest: **"王婆大虾火锅"** — **dark maroon/brown-black fascia with white brush-script characters**, circular **"王婆"** seal logo at the left end; **red lanterns** hang under the fascia; **white AC outdoor units** sit on the flat roof above. Adjacent west: a **yellow fascia** shop (illegible). Further east: red / purple / teal shop signs (illegible). Row is 1–2 storeys, flat roof.

**Buildings / setbacks:**
- Left/north: 3-storey bank (dark upper panel + white-framed windows) followed by 2-storey white-tile shop row with black window frames; **setback ≈10–14 m from the carriageway edge**, behind a continuous roadside hedge strip and a **paved parking forecourt** (concrete/asphalt, cars parked perpendicular).
- Right/south: 1–2 storey commercial strip **setback ≈5–8 m**, behind a sidewalk + tree line; a bright **light-beige paved apron (门前硬化水泥坪)** runs in front of the 王婆大虾火锅 unit; a low dark-green clipped hedge/planter borders part of the apron.

**Landmark / silhouette:**
- At the far end (~250–300 m): a **signalized intersection** with horizontal mast-arm traffic signals.
- Behind it, slightly right of the road axis: a **tall beige/cream residential tower (~18–20 storeys)** with a parapet/crown.
- Right distance: a **tall distribution pole with ~4 stacked crossarms**; **overhead power lines** cross the sky from right to left.
- Extreme left foreground: a grey metal utility/streetlight pole with a small yellow plaque.

**Road cross-section:**
- Aged grey-brown asphalt with a prominent transverse crack in the foreground and patch seams.
- **2 motor lanes per direction**; **double solid YELLOW centre line**; **dashed white lane dividers** per side; **solid white edge lines**.
- **On-road non-motor/bike strip ≈2.5–3.0 m** each side (between edge line and kerb/hedge) — **no painted bike icons/stencils visible**.
- **No `机非隔离护栏` (no physical guardrail)**, **no centre median**, no crosswalk in the foreground.
- Parked cars: left foreground black sedan at the kerb + ~5–6 white/silver SUVs parked perpendicular on the bank forecourt; right: parallel-parked white SUV + dark sedan in front of shops.

**Street trees & real Yutai props:**
- Both sides: **mature 法桐 (London plane)** rows, broad dense canopies arching over the road, spacing ≈8–10 m, trunk Ø ≈0.4–0.5 m, **pale mottled grey-cream bark** (no painted 涂白 band). Left understorey: continuous clipped **boxwood hedge ≈1.1–1.3 m**. Square tree pits in the sidewalk.
- Vehicles: woman in lilac/purple top riding an **e-scooter** toward camera in the left non-motor strip; **white compact SUV with green new-energy plate** driving away in the right (eastbound) lane; dark sedan ahead; several white/silver cars queued at the far signal; two people on an e-bike at the far right edge. **No bus, no enclosed e-trikes.**

### Brutal 3D vs Real-Photo Reality Gaps
1. **Wrong road class/width/paint (Div-2 / IR data).** At the checkpoint the 3D 建设路 is `secondary_branch`: **7 m carriageway, 1 lane per side, no bike band, no double-yellow, no lane dashes, no crosswalks, no bike stencils** — only a worn dashed white centre line. Real: ~15–17 m kerb-to-kerb, 2+2 lanes, double solid yellow, dashed white dividers, ~2.5–3 m painted bike strips. The 3D corridor is literally an old-town alley, not 建设路.
2. **Zero real facades / zero shop content at the checkpoint (Div-1).** Within 150 m of (-700, -249.4) IR has 21 buildings: 19× `old_town_house` residential (5–6 F, 14.7–17.7 m painted plaster) + 2× `highrise_residential` (14 F); **0 `street_shophouse` (nearest 152 m), 0 shop units within 150 m (first at 152 m, 1 unit)**. The single real-facade entry within 120 m is **bld_00530 edge 3 (79 m away, `isStreetFront=false`, facing 194°, 12.7×14.7 m)**. None of "…镇银行 VILLAGE BANK" (red-white fascia, dark upper panel, white-framed windows), "…山药店" (black fascia), or "王婆大虾火锅" (maroon brush script, red lanterns, roof AC) can exist. In their place: uniform beige/grey plaster residential boxes, taller than the real 1–3 F shopfronts and with no ground-floor shopfronts at all.
3. **Zero street trees, hedges, lamps, props (Div-4).** IR has **0 props within 250 m** of the checkpoint (no platanus, no street lamp, no railing, no parked bike, no signal, no bus shelter). Hedges are hard-scoped to 湖陵二路/孝贤大道; fallback trees are arterial/oldTown-only and globally gated off (54 street_tree batches exist elsewhere). Result: a bare 3 m sidewalk with no tree canopy, no 1.1–1.3 m hedge strip, no lamps, no utility pole/power lines. This is the single most visible killer — real 建设路 is a full green tunnel of 法桐.
4. **Missing hardscape & vehicles (Div-2/Div-4).** No hedge-screened **parking forecourt** with perpendicular-parked white SUVs on the north side; no light-beige tile/concrete **shopfront apron** under 王婆大虾火锅; no parked/e-scooter/e-bike traffic in the non-motor strips; no overhead wires or crossarm pole.
5. **Landmark & intersection mismatch (Div-3).** The real far-end signalized intersection with mast-arm signals + ~18–20 F beige tower is replaced by IR's generic 14 F (41.7 m) slabs 97/124 m away at unspecified orientation — no mast-arm signals are placed at 建设路 (0 signal props within 250 m).
6. **Little overlap with the "paired" 3D shot.** The paired screenshot is 湖陵二路·向北 685 m away: it even shows white 机非隔离护栏, a zebra crossing, red-brick compound walls + lawn, 5–6 F beige apartments and 2 F shops with garbled colourful signs — none of which correctly represents 建设路 either. (The 3D's guardrail/zebra are engine conventions, not reality for this corridor: real 建设路 has no guardrail and no foreground zebra.)
7. **Tone/light mismatch (Div-5).** Real photo is harsh 2021-07 summer midday with deep tree-shadow contrast and aged cracked asphalt; 3D at this corridor is clean uniform asphalt in flat afternoon light.

### 1:1 Real-Streetview Fidelity Score (0.00–10.00)
**2.5 / 10** — Only the east-west road axis, straight low/mid-rise county-town streetscape gestalt, and sidewalk existence are right. Road cross-section, all commercial signage, all real facades, all street-tree/hedge/prop content, the forecourt/apron, the vehicles, the far signalized intersection and the beige high-rise are absent or wrong. If you spawned on 建设路西 in the current build you would see an empty 7 m residential lane with beige 5–6 F plaster blocks — the Baidu photo is a 4-lane, tree-tunnelled, village-bank/hotpot commercial street.

### Top 3 Actionable Wave 12 Fixes
1. **[Div-2] Re-profile rd_0028 to a true 4-lane secondary arterial cross-section** — width ≈15–16 m, 2×2 lanes, double solid yellow centre, dashed white lane dividers, solid white edge lines, ~2.5–3.0 m painted on-road non-motor bands (with bike stencils) both sides, crosswalks at the rd_0028 intersections (int_0051/54/55/56); keep `has_guardrail=false` (no 机非隔离护栏), no median; drop the `secondary_branch` dashed-centre alley look. Give rd_0028 its name (`建设路`) so HUD/road signs work.
2. **[Div-1 + Div-3] Rebuild the 建设路西 streetwall as 2–3 F commercial shophouses with real 2021-07 facades/signs** — north side: 3 F bank building (dark upper panel, white-framed windows, white **"…镇银行 / … VILLAGE BANK"** fascia with red band, white stone lion, ~10–14 m setback behind hedge + paved parking forecourt); 2 F white-tile row with black **"…山药店"** fascia; south side: 1–2 F strip with maroon **"王婆大虾火锅"** brush-script fascia + round 王婆 seal + red lanterns + roof-top AC units + neighbouring yellow fascia, on a light-beige tile/concrete apron; add the ~18–20 F beige tower + mast-arm signal gantry at the far intersection and the tall crossarm utility pole with overhead wires.
3. **[Div-4] Avenue planting & street life** — mature 法桐 rows both sides at ≈8–10 m spacing with broad overhanging crowns and pale mottled grey-cream trunks (no lime band), continuous clipped hedge ≈1.1–1.3 m on the north kerb behind a tree-pit sidewalk, grey utility/street lamp poles; place the perpendicular-parked white/silver SUVs on the bank forecourt, a black sedan at the north kerb, a white SUV with green plate and a dark sedan in the eastbound lanes, a lilac-top e-scooter rider in the north non-motor band, and a two-person e-bike — no enclosed e-trikes.

---

## Target 2 — `corridor_12` · 建设路 中 (Jianshe Rd Central)

### Metadata Header
| Field | Value |
|---|---|
| targetId | `corridor_12` (corridorName: 建设路 中, roadName: 建设路) |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_12.png` (1280×720, meanLum 108.96, nonBlack 0.9591) |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/19_huling2_2021_streetscape.png` (shot_19, 湖陵二路 · 向北 — **different road, 252.3 m away, not 1:1**) |
| Anchor | worldX -250.0, worldZ -276.072 (IR rd_0028 centerline) |
| `sid` | `0901630012210705135518792HM` |
| `captureDate` | `20210705` (timeline `202107`, `201604`; policy `nearest_2021_within_120m`) |
| `zoomLevel` | `4` (tileGrid 8×4, pano 4096×2048, `panoSource: repo_cache_z4`, `zoomFallback: false`) |
| `stationDistM` | `4.4` (station at world (-251.13, -271.82), device height 2.32 m, pitch 2.99°, moveDir 88.26° → pano faces the direction of travel, east) |
| `freshnessViolation` | `false` |
| Pose | yawDeg `-86.85`, pitchDeg `4.0`, fovDeg `72.0`, bearingDeg `86.85` (looking east) |

### Real Baidu Streetview Inventory (2021-07-05, bright hazy pale-blue sky, soft long tree shadows)
**Concrete shop / institution signs & Chinese text (exact):**
- South side (image right), foreground → west:
  1. **"芳香世家"** — white fascia, **round black logo + black Chinese characters**, closed beige rolling shutter below (beauty/skincare chain store).
  2. **"…uma 吕大姐女装"** — **olive-gold fascia, white Latin logo "ouma/Luma" + white Chinese "吕大姐女装"** (women's clothing), lit display windows with mannequins/garments.
  3. **"…婚纱城馆"** — **olive-gold fascia, white circular emblem + white characters "婚纱城馆"** (bridal/photo studio hall).
  4. **"…火锅"** — red fascia, white text (first characters illegible).
  5. Further west: small white / red / black shop fascias (illegible).
- Above the sign strip: a **4-storey modern commercial building** — light grey/white stone panels, large dark-glass windows, flat roof; partly hidden by tree crowns.

**Buildings / setbacks / landmark silhouette:**
- North side (image left): a **brown-red brick apartment block ≈11–12 storeys** with white/grey concrete bands and enclosed white-panelled balconies (far-left foreground); behind it a **cream/beige residential tower ≈18 storeys**, flat roof + small parapet, gable face with a vertical strip of windows/small balconies and a regular window grid on the south face; further back **several white/cream residential towers ≈18–25 storeys**.
- Mid-distance north: a **blue-glass curtain-wall building ≈10 storeys** with white vertical mullions and a **rounded/cylindrical corner bay** at its east end: **red rooftop signage (~6–8 characters, illegible at distance)** plus smaller white rooftop lettering on the west wing; lower west floors carry white horizontal balcony/ledge bands. This is the corridor's key landmark.
- South side: 3–4 F commercial strip (grey/white), **setback ≈6–8 m** behind tree line + sidewalk + hedge; north side towers set well back (≈25–40 m) behind hedge, tree lawn, sidewalk and a low boundary wall with brick piers; a **blue/purple billboard** stands at the low wall in the left foreground.
- Road end: the carriageway runs straight to a distant **white/light-grey structure/canopy (gate or cross-street building)** flanked by trees.

**Road cross-section:**
- Smooth grey asphalt with clean tree shadows; **2 motor lanes per direction**; **double solid YELLOW centre line**; **dashed white lane divider** each side; **solid white edge lines**.
- **On-road non-motor/bike lane ≈2.5 m each side** (no painted bike icons visible); **no physical 机非隔离护栏**, **no centre median**, no crosswalk in frame.
- Parked cars (black / red-maroon / silver sedans & SUVs) **parallel along the south apron** in front of the clothing shops.

**Street trees & real Yutai props:**
- Both sides: **法桐 (plane)** rows — **hard-pruned compact conical/oval crowns ≈7–8 m spacing** on the north side, **large broad round crowns overhanging the carriageway** on the south side; **pale grey mottled trunks** (no painted 涂白 band).
- **Continuous clipped hedges** both sides: ≈0.8–1.0 m along the north kerb, ≈0.7 m along the south kerb behind the bike lane.
- North sidewalk: **~8–10 yellow shared bikes + ~4 blue shared bikes** parked along the hedge line; a **green trash bin**; a **blue-and-white vertical signboard** on a white pole; **tall white single-arm streetlight poles**; a motorcyclist in black on a dark/orange scooter riding east in the north non-motor lane.
- South: a white/green **vertical post sign** (bus stop / street-name) near the shops; waiting pedestrians not prominent.
- Mid-distance right: a **utility pole with ~5 stacked crossarms** + **overhead wires** crossing the sky.
- Vehicles: **white sedan oncoming (north inner lane, foreground left)**, black sedan + white sedan oncoming further back; **white crossover SUV** eastbound in the south inner lane; dark blue/black sedan eastbound outer lane; distant cars at the vanishing point; **two riders on a teal/white e-scooter** (one white top, one red top) eastbound in the south non-motor lane. **No bus, no enclosed e-trikes.**

### Brutal 3D vs Real-Photo Reality Gaps
1. **Wrong road class/width/paint (Div-2 / IR data).** Same defect as corridor_11: `rd_0028` renders as `secondary_branch` **7 m two-lane alley** with a faded dashed white centre line; no double-yellow, no white lane dashes, no bike bands/stencils, no crosswalks. Real 建设路中 is a 4-lane arterial (~15–17 m kerb-to-kerb) with double yellow + painted 2.5 m non-motor lanes each side.
2. **Skyline & land-use completely wrong (Div-3 / IR data).** IR within 150 m of (-250, -276): 44 buildings = **34× `old_town_house` residential (1–6 F, 3.2–17.7 m)** + **10× `industrial_warehouse` (corrugated steel)**, **0 `highrise_residential` (nearest 234.7 m)**, **0 `street_shophouse` (nearest 245.8 m)**, **0 `commercial_mall` (nearest 190.9 m)**. The real corridor has **12–20 F residential towers** immediately alongside the north side, a **10 F blue-glass curtain-wall landmark with rounded corner and red rooftop sign**, and a **4 F grey/white commercial strip** on the south side. The 3D instead shows low plaster houses and corrugated sheds — the blue-glass landmark and all towers are absent.
3. **Zero shop signs / zero shopfronts / zero real facades (Div-1).** 0 shop units within 150 m (nearest 190.9 m); the 3 real-facade `jianshe_2021` tiles are at x≈-464 (214 m), x≈-643 (394 m) and x≈+131 (381 m), none street-fronting. None of **"芳香世家"**, **"…uma 吕大姐女装"**, **"…婚纱城馆"**, **"…火锅"** exist, nor the closed rolling shutters, lit display windows, sign-carrying 4 F building above, or tile shopfront apron.
4. **Zero trees, hedges, lamps, bikes, poles (Div-4).** **0 props within 250 m** of the checkpoint (nearest railing at 276 m, at y≈0). No plane-tree avenue (conical north / big round-crown south), no continuous kerb hedges, no white streetlight poles, no yellow/blue shared bikes, no green bin, no blue vertical signboard, no crossarm utility pole + wires. Real 建设路中 is a full green corridor; the 3D corridor is bare.
5. **Vehicle & rider life missing (Div-4).** No teal two-rider e-scooter in the south bike lane, no oncoming white/black/white sedans, no eastbound white crossover SUV, no parked cars along the south apron (fallback parked-bike placement requires `shop_units`, which is 0).
6. **Paired 3D shot not on this road.** `19_huling2_2021_streetscape.png` is 湖陵二路·向北, 252 m away: its beige 5–6 F slabs, red-brick compound wall + lawn + iron fence, white 机非隔离护栏, zebra crossing, tactile yellow strip and garish 2 F shop sign strips are all engine output from another street — none of it matches 建设路中's real photo (no guardrail, no foreground zebra, grey/white 4 F commercial base + towers).
7. **Lighting/atmosphere (Div-5).** Real is bright but hazy 2021-07 midday with soft long tree shadows crossing the right half of the carriageway; 3D uses flat crisp afternoon light and no dappled tree shadow (no trees to cast it).

### 1:1 Real-Streetview Fidelity Score (0.00–10.00)
**2.0 / 10** — Road axis (east-west), the presence of a sidewalk and roughly "built-up street" gestalt are the only matches. The 3D corridor gets the cross-section wrong (7 m alley vs 4-lane arterial), populates the roadside with corrugated warehouses and 1–6 F plaster houses instead of 12–20 F residential towers + the 10 F blue-glass landmark + 4 F commercial shop strip, and lacks every tree, hedge, sign, shared-bike row, lamp and vehicle in the real photo. Spawning here in the current build would show almost nothing recognisable from the Baidu panorama.

### Top 3 Actionable Wave 12 Fixes
1. **[Div-3] Rebuild 建设路中 skyline & south shop strip** — north: brown-red brick 12 F apartment block (white bands, enclosed balconies), cream 18 F tower, distant white 18–25 F towers, and the **10 F blue-glass curtain-wall building with rounded corner bay + red rooftop sign + white west-wing roof lettering**; south: replace the 10 corrugated `industrial_warehouse` sheds and 1–2 F houses with a 4 F grey/white stone-panel commercial strip (large dark windows) behind the tree line, set back ~6–8 m; keep a low brick-pier boundary wall + blue/purple billboard on the north foreground and the distant white gate/canopy structure at the road end.
2. **[Div-1 + Div-2] Real 2021-07 shopfront atlases + 4-lane road profile** — re-profile rd_0028 to 15–16 m, 2×2 lanes, double yellow, white lane dashes, 2.5 m painted bike bands with stencils, crosswalks at junctions, no guardrail/median; add real fascia textures (left→right): **"芳香世家"** white/black + closed beige roller shutter, **"…uma 吕大姐女装"** olive-gold with lit display windows + mannequins, **"…婚纱城馆"** olive-gold with white emblem, **"…火锅"** red fascia; add the light-grey tile/concrete shopfront apron with parallel-parked black/maroon/silver cars.
3. **[Div-4] Green corridor + street life** — full 法桐 avenue both sides (north: hard-pruned conical crowns ≈7–8 m spacing; south: broad round crowns overhanging the road; pale mottled grey trunks, no lime band), continuous kerb hedges (0.8–1.0 m north, 0.7 m south), ~8–10 yellow + ~4 blue shared bikes parked along the north hedge, green trash bin, blue-and-white vertical signboard + white/green post sign, tall white single-arm streetlights, 5-crossarm utility pole + overhead wires; place the two-rider teal e-scooter in the south bike lane, a black-clad motorcyclist on the north non-motor lane, oncoming white/black/white sedans and an eastbound white crossover SUV (no enclosed e-trikes).

---

## Summary table

| targetId | corridorName | sid | captureDate | zoom | stationDistM | freshnessViolation | GT PNG | Paired 3D PNG (dist) | Fidelity |
|---|---|---|---|---|---|---|---|---|---|
| corridor_11 | 建设路 西 | 0901630012210705140212052HM | 20210705 | 4 | 3.62 m | false | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_11.png` | `dist/audit-shots/19_huling2_2021_streetscape.png` (685.34 m, other road) | **2.5 / 10** |
| corridor_12 | 建设路 中 | 0901630012210705135518792HM | 20210705 | 4 | 4.4 m | false | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_12.png` | `dist/audit-shots/19_huling2_2021_streetscape.png` (252.3 m, other road) | **2.0 / 10** |
