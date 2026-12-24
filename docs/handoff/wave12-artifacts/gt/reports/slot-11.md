# QA-11 · Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth Gap Audit (Slot 11)

**Targets:** `shot_20`, `shot_21` · **Slot:** 11 · **Auditor:** QA-11 / Division 6
**Method:** verified fetcher output + visual side-by-side inspection of fresh GT PNGs vs current 3D audit PNGs. No tracked repo files edited, nothing written outside `/tmp/yutai-real-streetview-gt/` (temp inspection crops created and removed).
**Global stats from `meta/slot-11.json`:** `generatedAt 2026-12-24T14:47:08+00:00`, `count 2`, both `1280×720`, both `freshnessViolation: false`, both `zoomLevel 4` (`z4 / 8x4`, pano 4096×2048, `zoomFallback: false`).

---

## Target 1 — `shot_20` (黄金时刻 · 西支河落日 / 主桥剪影)

### Metadata Header
| Field | Value |
|---|---|
| targetId | `shot_20` |
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_20.png` |
| 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/20_golden_hour_river.png` |
| sid | `09016300011603291301027595H` |
| captureDate | `20160329` (timeline `['201603']`, sole 2016 epoch; `epochFallback: false`, policy `nearest_any_epoch_2016_sole_zone`, 111 candidates) |
| zoomLevel | `4` (z4, 8×4 tiles, 4096×2048 pano) |
| stationDistM | `25.98` m (station world `(16.88, 196.63)`, stationRoadName `孝贤大道`, device height `2.32` m) |
| yawDeg / pitchDeg / fovDeg | `115.427` / `-2.755` / `72.0` |

### Real Baidu Streetview Inventory (what is actually in the 2016-03-29 photo)
- **Water / river (西支河)**: calm greenish-grey canal/河 running diagonally from centre to right foreground; stone-revetted embankment; **marina on the far/right bank with a continuous line of ~15–20 moored wooden rowing boats (cedar/wooden hulls) under white and blue tarpaulins**, moored against a stepped stone promenade; a blue-roofed floating pontoon/shed at the right end (~(1105–1140, 355–375)); green willows and spring trees lining the bank; people on the promenade.
- **Bridge / foreground**: camera on the bridge approach of 孝贤大道 (the 湖陵二路 / 西支河 crossing). Bridge parapet = **plain concrete posts/kerb with two horizontal steel pipe rails** (NOT carved stone); a **red banner with yellow characters "精益求精铸精品优质工程 创造…"** tied along the railing (~(740–1280, 370–448), right end cut by frame edge); concrete kerb; wet-look grey concrete/asphalt deck with white edge line; red dome/tent at far right edge (~(1235–1280, 355–420)); blue hoarding panel at right (~(1135–1205, 380–400)).
- **Vehicles / people (iconic Yutai)**: **two blue enclosed electric tricycles (电瓶三轮篷车)** — brand **金博** (gold door decal; "JINBO" / "B6A" side decals; red rear advertisement panel with yellow text), silver roof racks, black roof panel; a third red trike partially cut at the far left edge (~(0–20, 340–365)); a man in black shirt and a person in pink near the railing (~(580–625, 365–400)).
- **Left bank buildings**: three connected **6-storey red-brick residential slab blocks with white-painted top floor/band**, flat roofs carrying **rows of solar water heaters (太阳能热水器) and railings**, balconies + AC units; behind them further 6-storey slabs to the right; foreground **active construction site**: two yellow excavators, a crane, blue construction hoarding/fence panels, bare earth, green and pink flags on poles; concrete utility poles with 3–4 overhead power wires crossing the whole sky (left → right).
- **Riverside landmark**: a **2-storey yellow-walled, blue-facade riverside restaurant building** with a red-tile hip roof and red Chinese signboard (text best-read as "…乐合味" / 乐合味, yellow-red sign over entrance) plus a large rooftop billboard, sitting right at the bridge foot on the left bank (~(430–660, 275–350)); adjacent white/grey 2-storey shops with signs.
- **Right/far bank background**: 6-storey red-brick + white-band slabs with solar water heaters on rooflines, green willows, low white/blue sheds, distant beige apartment towers, red/white structures (~(1030–1280, 270–350)).
- **Trees / season**: **early spring (March 2016)** — deciduous street trees are mostly **bare/leafless** on the left/foreground; willows on the riverbank are greening; a few evergreens; no visible whitewashed trunks in this frame.
- **Road cross-section**: bridge deck, single grey concrete carriageway with a white edge line, raised kerb + steel-rail parapet; **no lane arrows/bike icons/机非护栏 visible in this frame** (bridge deck is simple); no green lawn — hard-paved promenade/plaza with stone tiles in front of the riverside restaurant.
- **Sky**: hazy bright white-blue midday sky; strong overhead power lines.

### Brutal 3D vs Real-Photo Reality Gaps (`20_golden_hour_river.png`)
1. **Boat marina absent** — real has ~15–20 moored wooden rowboats under white/blue tarps along the east bank + blue pontoon shed; 3D river is essentially **boatless** (only one ~28×26 px tarp-covered ramp at (882–910, 372–400)). Biggest single fidelity miss; also weakens the "cedar boats" beat.
2. **Riverside restaurant landmark absent** — real's yellow/blue 2-storey red-tile-roof restaurant with Chinese signboard at the bridge foot is replaced by **generic small red-roofed cottages** (3D ~(535–615, 320–360)).
3. **Wrong building typology/story count/colour** — real left bank: **6-storey red-brick slabs with white top band, flat roofs + solar water heaters**; 3D shows a single **~12-storey dark-brown monolithic apartment block** with uniform window grid, no solar water heaters, no white band, no balconies/AC clutter. Story count wrong by ~2×, color/material wrong.
4. **Construction site missing** — real has two yellow excavators, crane, blue hoarding, flags, bare earth; 3D replaced it with tidy green lawns/trees (fake lawn where real is construction/hard paving).
5. **Bridge architecture invented** — real parapet = concrete posts + 2 steel pipe rails + red banner; 3D = ornate carved stone balustrade with lotus relief panels + black-and-gold "西支河大桥" plaque; no banner; the banner text "精益求精铸精品优质工程 创造…" absent.
6. **Iconic e-trikes missing** — real two blue **金博 JINBO** enclosed e-trikes dominate the foreground road; 3D has no enclosed e-trikes (only a tiny blue blob/trike at (135–165, 368–385)).
7. **Utility poles + overhead wires missing** — real has concrete poles and 4–5 power lines crossing the sky; 3D sky is clean.
8. **Season/tree mismatch** — real is early-spring (bare deciduous trees, greening willows); 3D shows full lush summer willows / dense canopy.
9. **Promenade/props** — real has broad stone-paved promenade, blue flag banners, red tent, blue hoarding; 3D has lawn patches, generic benches, memorial stela, planters — plausible Chinese riverside furniture but not what's there.
10. **Correctly present**: river + stone revetment + bridge + residential blocks context + distant towers; intentional golden-hour TOD (sun, warm sky, water reflection column) is a deliberate stylistic choice, not a real-photo match (real is hazy midday March).

### 1:1 Real-Streetview Fidelity Score
**3.2 / 10.00** — river/bridge/residential-block skeleton is recognisable, but the defining real features (boat marina, riverside restaurant, red-brick 6-storey slabs with solar water heaters, construction site, e-trikes, steel-rail bridge parapet + red banner, power lines, early-spring trees) are missing or replaced by invented geometry. Honest 2–5 range.

### Top 3 Actionable Wave 12 Fixes
1. **[Div-3 + Div-1]** Replace left-bank monolithic brown high-rise with **6-storey red-brick + white top-band slab blocks** (flat roofs, solar water-heater rows, balconies/AC), and add the **2-storey yellow/blue red-tile-roof riverside restaurant** with red signboard (乐合味-type) at the bridge foot; add construction site (yellow excavators, blue hoarding, flags) where the real site is.
2. **[Div-4 + Div-2]** Rebuild east-bank **boat marina**: 15–20 moored wooden rowboats under white/blue tarps + floating blue-roofed pontoon along stepped stone revetment; add **two blue 金博 enclosed e-trikes** on the bridge approach, concrete utility poles + overhead wires, and swap carved balustrade for concrete-post + steel-rail parapet with the red banner "精益求精铸精品优质工程 创造…".
3. **[Div-5]** Keep golden-hour TOD but when neutral/base lighting is used match early-spring look (bare deciduous + greening willows, hazy sky); calibrate water so reflection path sits over the boat marina as in real bank geometry.

---

## Target 2 — `shot_21` (黄昏华灯 · 湖陵二路店招 / 路灯 / 泛光窗户)

### Metadata Header
| Field | Value |
|---|---|
| targetId | `shot_21` |
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_21.png` |
| 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/21_dusk_huling2_lights.png` |
| sid | `0901630012210706175342616HM` |
| captureDate | `20210706` (timeline `['202107', '201603']`; `epochFallback: false`, policy `nearest_2021_within_120m`, 48 candidates) |
| zoomLevel | `4` (z4, 8×4 tiles, 4096×2048 pano) |
| stationDistM | `16.07` m (station world `(-9.76, -102.26)`, stationRoadName `孝贤大道`, device height `2.32` m) |
| yawDeg / pitchDeg / fovDeg | `-175.978` / `0.0` / `72.0` |

### Real Baidu Streetview Inventory (what is actually in the 2021-07-06 photo)
- **Road cross-section (authoritative)**: wide **dual carriageway on 孝贤大道** —
  - **Central median: brown/red-brown decorative steel lattice guardrail** with patterned geometric panels, ~0.9–1.0 m tall, on dark base plates mounted on a **yellow-painted raised median strip**, flanked by **two solid yellow lines** painted on the asphalt.
  - **3 motor lanes per direction**: white dashed lane dividers, solid white edge line before the hedge; red sedan ahead in centre lane, silver sedan in right lane, white hatchback/SUV oncoming; further traffic ahead incl. white SUV, dark sedan, distant vehicles.
  - **Side separation = trimmed green hedge (机非绿化隔离带), ~0.8 m tall**, continuous on BOTH sides between motor lanes and the side/non-motor lane; beyond hedge a side lane with parked white/silver sedan and sidewalk; **no painted bike-lane icons visible** on the carriageway; no picket fence.
  - **No green lawn**; sidewalk/hard paving beyond hedge, grey tree pits.
- **Streetlights**: iconic **5-globe magnolia-style lamp clusters (玉兰灯)** — one upper globe + 4 globes on curved flared arms, dark tapered pole — spaced regularly on both sides of the avenue (visible left ~(405–500, 185–300) and right ~(805–855, 175–300), repeating into distance).
- **Street trees**: dense, lush **July broadleaf street trees** (large canopies, straight trunks, likely 法桐/栾树/国槐 type) in rows both sides, spacing ~8–10 m; **whitewashed lower trunks (树干涂白, white paint ~1.2–1.4 m high)** clearly visible on the right-side trees, e.g. **(1188–1210, 398–436)** and **(1042–1052, 330–422)**; continuous dark-green canopy over sidewalk.
- **Left side (opposite)**: hedge + sidewalk, stone benches along the sidewalk (~(95–173, 383–397)), pedestrians walking, **e-bike/scooter rider**, **cargo tricycle/handcart with timber planks** at left edge; blue **"P" parking sign** on a pole (~(48–62, 370–382)); distant low-rise shops with red signs behind trees; parked cars.
- **Right side**: hedge → side lane with parked white sedan → dense trees → **dark-green construction hoarding wall** behind trees (continuous, ~2.5 m high) with a **white/blue notice board** (~(1157–1180, 366–392)); low white buildings peeking above trees; **blue vertical parking/guide sign** on a pole (~(770–790, 348–385), white "P"-like glyph + 2 columns of white text).
- **Distance / centre**: **blue overhead directional sign/gantry** partially hidden behind tree canopy (~(585–640, 330–350)); distant mid-rise blocks and white buildings beyond tree line; road vanishes straight ahead.
- **Traffic (actual observed)**: white **Ford Escape/Kuga SUV** (blue plate), white hatchback, dark sedan, red sedan, silver sedan, white parked sedan in right-side lane, distant cars/van; e-bike and cargo trike on left sidewalk.
- **Sky/weather**: overcast/hazy white summer sky (2021-07-06, flat bright white-grey); the Baidu survey car's blue roof with "Baidu 百度" logo at bottom-centre (survey vehicle, not a scene object).
- **Signage text**: no large legible shop fascia in the frame — shop fronts are largely hidden behind trees/hedge; sign content limited to the blue parking/guide signs and tiny red shop signs in the distance.

### Brutal 3D vs Real-Photo Reality Gaps (`21_dusk_huling2_lights.png`)
1. **Road cross-section wrong** — real is a **6-lane divided boulevard**: brown lattice central median guardrail on yellow base + **3 lanes each way** + **continuous hedge separators** + side lanes. 3D is a **2-lane undivided road with double-yellow centre line**, a **white picket fence** on the right sidewalk edge, **no central guardrail, no hedge separator, no side lanes** — and adds a yellow tactile strip/planter rows not visible in the real frame. This is the #1 reality gap.
2. **Streetlights wrong family** — real **5-globe magnolia 玉兰灯** clusters; 3D modern single/double-arm LED cobra fixtures (one cream-lit head at top). Iconic Yutai silhouette missing entirely.
3. **Trees wrong** — real dense lush broadleaf rows both sides with **whitewashed trunks**; 3D has sparse hero trees with dark unwhitewashed trunks, and a giant foreground trunk; no whitewash anywhere; canopy density far below real.
4. **Invented architecture** — real right side is construction hoarding + low white buildings behind trees; real left side is low-rise shops behind trees. 3D invents a **multi-tier traditional pavilion complex on the left** and **residential estate blocks with gabled roofs on the right**; neither matches the real corridor.
5. **No traffic / no street-life props** — real is full of cars (white Ford SUV, red/silver/white sedans), pedestrians, e-bike rider, cargo tricycle, stone benches, parked cars; 3D road is empty at dusk (one pedestrian silhouette) and lacks benches/hoarding/signs.
6. **Signage/road furniture missing** — real has blue "P" parking signs, blue vertical guide sign, overhead blue directional sign, green hoarding + notice board; 3D shows none of these, instead generic small illuminated shop signs far right.
7. **Fake lawns / planting strips** — real has hedges + hard paving + tree pits, **no green lawns**; 3D places green lawns/shrub beds and a plaza-pavilion forecourt.
8. **Sidewalk/furniture** — real grey hard paving with stone benches and hedge border; 3D wide tiled pavement with yellow tactile band, picket fence, planters.
9. **Lighting/TOD** — real photo is overcast daylight (2021-07-06); 3D is dusk with lit windows/warm lamps — deliberate TOD styling, acceptable, but geometry underneath still doesn't match.
10. **Correctly present**: straight wide avenue with trees both sides, hedges/planters (partial), streetlamps repeated into distance, distant blocks, bike cockpit/HUD (app layer).

### 1:1 Real-Streetview Fidelity Score
**2.7 / 10.00** — same corridor type (wide tree-lined avenue) but the defining real elements — central lattice guardrail on yellow median, 3 lanes each way, hedge separators, 玉兰灯 5-globe lamps, whitewashed tree trunk rows, construction hoarding, blue P/guide signs, and dense traffic — are absent or contradicted by invented pavilion/estate geometry. Honest 2–5 range.

### Top 3 Actionable Wave 12 Fixes
1. **[Div-2]** Rebuild the cross-section: **dual carriageway 3 lanes/direction**, brown lattice **central median guardrail on yellow-painted base + double yellow lines**, continuous **0.8 m trimmed hedge separators** both sides, side/non-motor lanes, white dashed lane dividers + solid edge lines; remove picket fence and double-yellow centerline; no lawns.
2. **[Div-4]** Replace streetlights with the **5-globe 玉兰灯** cluster family; upgrade street trees to dense broadleaf rows **with whitewashed lower trunks (~1.2 m)**; add traffic/props: white Ford Escape-like SUV, red/silver/white sedans, parked cars, e-bike rider, cargo tricycle, stone benches.
3. **[Div-3 + Div-1]** Delete the invented left pavilion + right residential estate; restore the real frontage: low-rise shops with red signs behind trees on the left, **green construction hoarding with notice board** + low white buildings on the right; add blue parking "P" sign, blue vertical guide sign, blue overhead directional sign; align architecture to the overcast 2021-07 canopy.

---

## Summary
| Target | sid | captureDate | zoom | freshnessViolation | stationDistM | 1:1 Fidelity Score | Verdict |
|---|---|---|---|---|---|---|---|
| shot_20 | `09016300011603291301027595H` | 20160329 | z4 (8×4) | false | 25.98 m | **3.20 / 10** | REALITY GAP — major rebuild needed |
| shot_21 | `0901630012210706175342616HM` | 20210706 | z4 (8×4) | false | 16.07 m | **2.70 / 10** | REALITY GAP — major rebuild needed |

Both GT PNGs verified `1280×720`, non-black fraction ≥ 0.9998, `freshnessViolation: false`, zoom fallback not triggered. Zero grade inflation: scores sit in the low 2–3 band because the real street's defining Yutai features (boat marina + riverside restaurant + red-brick solar-heater slabs + e-trikes + steel-rail bridge on shot_20; central lattice guardrail + 3+3 lanes + hedges + 玉兰灯 + whitewashed tree rows + hoarding + traffic on shot_21) are absent or contradicted in the current 3D render.
