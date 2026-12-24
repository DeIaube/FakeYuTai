# Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth Reality-Gap Audit — QA-12 (slot 12)

**Project:** `/Users/bytedance/project/bike-around-yutai`
**Runner:** Resident Acceptance Inspector QA-12 (Division 6 / GEMINI-N-Accept-6) — permanent beat Real-Facade Atlases, `2021-07` Baidu Panorama Freshness, `verify_wave1_division.py`
**Targets:** `corridor_01`, `corridor_02` (corridor checkpoints at spawn `(-23.927, -94.614)`, 孝贤大道 / 湖陵二路)
**Isolation:** read-only against repo/cache; **zero tracked repo edits; `dist/` untouched; port 4188 untouched; zero builds; zero browsers**. Writes only under `/tmp/yutai-real-streetview-gt/`: the 2 fetched GT PNGs, `meta/slot-12.json`, this report, and inspection crops under `/tmp/yutai-real-streetview-gt/slot-12-crops/` (rendered read-only from the cached 4096×2048 panorama).
**Fetcher command run:** `/Users/bytedance/project/bike-around-yutai/.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets corridor_01,corridor_02 --slot 12` → `[slot 12] wrote /tmp/yutai-real-streetview-gt/meta/slot-12.json (2 ok, 0 failed)`.
**Generated:** 2026-12-24

**Paired-3D screenshot caveat (applies to BOTH targets):** `targets.json` / `meta/slot-12.json` assigns `nearestAuditShotPng = dist/audit-shots/01_spawn_first_person.png` (distance 0.0 m from the spawn anchor) to both corridor checkpoints. That audit shot is a **first-person bicycle view facing SOUTH** (`stateRoadName 湖陵二路`, HUD `湖陵二路 · 向南`, yaw ≈ `-175.98°`), whereas `corridor_01` faces **NORTH** (`yawDeg 0.0`) and `corridor_02` faces **EAST** (`yawDeg -90.0`). The paired screenshot is therefore **same-position but direction-mismatched**; the audit below uses it as the mandated paired screenshot and additionally consults nearby 3D evidence in the actual corridor directions (`19_huling2_2021_streetscape.png`, north-facing 80 m up the road; `03_xiaoxian_plaza_hero.png`, plaza hero looking east/southeast; `22_aerial_city_map_170m.png` / `14_aerial_core_south.png`, aerial geometry) so that the gap assessment is fair to what the 3D scene actually contains.

---

## TARGET 1 — `corridor_01` — 「出生点·孝贤广场 北向」 (孝贤大道 / 湖陵二路, facing north)

### 1.1 Metadata header

| Field | Value |
|---|---|
| targetId | `corridor_01` (`corridor_checkpoint`) |
| corridorName / roadName | `出生点·孝贤广场 北向` / `孝贤大道（湖陵二路）` |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_01.png` (1280×720, 1,019,676 B, `meanLum 137.63`, `nonBlack 0.9988`, `nonWhite 0.9785`) |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/01_spawn_first_person.png` (1280×720, 1,261,014 B; **south-facing**, direction mismatch — see caveat) |
| Supplementary 3D in-direction | `dist/audit-shots/19_huling2_2021_streetscape.png` (north-facing at z ≈ −175), `14_aerial_core_south.png`, `22_aerial_city_map_170m.png` |
| sid | `0901630012210706175342616HM` |
| captureDate | `20210706` (TimeLine `["202107", "201603"]`, current = `20210706`; 2016 sibling sid `09016300011603291117401025H` rejected) |
| zoomLevel | `4` (`z4 (8x4)` tile grid, pano 4096×2048, `panoSource: repo_cache_z4`, `zoomFallback: false`) |
| stationDistM | `16.1` m (station world `(-9.76, -102.26)`, `stationRoadName 孝贤大道`, BD09MC `(12986276.5, 4140779.78)`, `stationDeviceHeightM 2.32`, station pitch `1.41°`, roll `0.55°`) |
| anchor / pose | anchor `(-23.927, -94.614)`; **yawDeg `0.0` / pitchDeg `4.0` / fovDeg `72.0`** (bearing `0.0°` = north) |
| moveDir / heading | `175.75°` (Baidu pano car travelling south; looking north sees the road behind the car) |
| freshnessViolation | **`false`** (`epochPolicy: nearest_2021_within_120m`, `epochFallback: false`, `candidateCount: 49`, center probe 15.44 m) |
| camera signature | Vehicle-mounted Baidu car camera: **blue hood + white roof sensor dome** visible bottom-centre; faint `©2021 Baidu` watermarks; overcast humid summer day |

### 1.2 Real Baidu Streetview inventory (2021-07-06, looking north up 孝贤大道)

**Concrete signs & Chinese text visible (honest legibility: 4096×2048 pano, 1280×720 render):**
- **Blue cylindrical glass tower rooftop sign** (~centre-right distance, 4 characters): last two characters read **`酒店`**; first two are blurry but consistent with **`鱼台`** → probable **`鱼台酒店`** (hotel; flagged "probable", not 100% resolved from pixels).
- **Cream commercial mall rooftop sign** (right side, red channel letters, ~7–8 characters along the parapet): middle glyphs resemble `…国际…`, terminal glyphs resemble `广场`/`商城`; **not fully resolvable** at pano resolution — do not quote as exact.
- **Tall beige/grey tower** (right foreground): **3–4 red vertical Chinese characters** mounted near the top of the facade (unresolved at this resolution).
- **Blue rectangular road direction sign** on a grey pole (right of the guardrail ahead): standard Chinese blue sign with white border, white header line, two-column arrow layout (straight/left-right arrows); individual characters are **not legible** at this resolution.
- **Left (west) shopfronts behind trees:** a **yellow signboard** with dark/red Chinese characters, mostly cut off/occluded by canopy — only fragments (resembling `…美…养生…`) are visible; not fully resolvable. Other storefronts show dark glass fronts and red awnings/signs, blocked by tree trunks.
- Red banners/flags at street level near the mall (right), small red storefront signs in the distance.
- Faint `©2021 Baidu` watermarks on road and sky.

**Buildings (stories / colors / materials / roofs / setback):**
- **Blue glass hotel tower (east side, mid-distance ≈ 150–250 m ahead):** ~10–14-storey **mid-rise hotel**, blue reflective curtain-wall glass, distinctive **cylindrical corner tower** (vertical glass strips) with a flat parapet/rim and the rooftop sign; a lower blue-glass slab wing extends back/left. Modern commercial landmark — the strongest silhouette in the real frame.
- **Cream commercial mall (east side, ≈ 60–120 m ahead):** **3–4-storey podium mall**, off-white/cream metal or tile cladding with horizontal ribbon bands, large glass storefront bays, flat roof with a steel gantry/frame and the long red rooftop channel-letter sign; red flags/banners at its forecourt.
- **Tall beige/grey residential/commercial tower (east side, right foreground ≈ 80–130 m):** **~18–20 storeys**, cream/beige tiled facade, regular grid of dark windows with small balconies, horizontal floor bands, flat roof with parapet; **red vertical characters** on the upper facade; a lower 3–4-storey podium in front.
- **White/grey residential slabs behind the blue tower (centre-right distance):** multiple **~15–18-storey** white/grey grid-window apartment slabs.
- **Tall grey grid tower (left-centre distance, peeking above trees):** **~18–20-storey** grey/white concrete frame tower with dense square window grid.
- **Far-left edge high-rise:** another ~18–20-storey grey residential tower (partially out of frame).
- **West side (left) low-rise:** behind the tree belt, 2–4-storey shopfront/commercial strips (dark glass, yellow sign), mostly hidden.
- **Curb setback:** east side curb → trimmed hedge belt (~1.5–2 m) → row of large street trees (~3–4 m canopy overhang) → pink-red brick / grey concrete paved apron with parked cars, white picket fence around a green utility box → 20–40 m of forecourt/podium setback to the mall/towers. West side curb → raised curb + ~1 m wide trimmed hedge strip → tree row with parked cars under canopy → pink/grey paved shopfront apron and ground-floor shops (~8–15 m setback).

**Road cross-section & markings (real):**
- **Divided urban arterial**, **≈ 3 motor lanes per direction** visible (plus leftmost kerbside lane where two e-scooters ride), grey asphalt, **white dashed lane dividers**, solid white edge line, and a **yellow painted edge line/curb along the central median**.
- **Central median:** a continuous **brown/maroon Chinese-lattice metal guardrail** (geometric fretwork panels, black foot bases, bronze-brown powder-coated finish) separating the two carriageways — **NOT** double yellow lines on bare asphalt. At intervals it carries **white-picket rectangular flower planter boxes full of bright pink/magenta flowers** (clearly visible at ~x 730–790, mid-frame).
- **`机非隔离护栏`:** no separate metal motor/non-motor guardrail on the west side; separation from the parking/shop apron is by raised curb + **continuous clipped hedge strip** + tree row. On the east side, separation is hedge belt + white picket fence (around utility cabinet), also no metal 机非护栏.
- **`非机动车道标线`:** **none visible** — no painted bike-lane line or bicycle icon in either direction. **Two e-scooters/motorcycles with riders in white shirts/helmets** ride in the **leftmost motor lane** (northbound inner lane, facing the camera), plus a small pedestrian at the left kerb; e-bikes mix with car lanes.
- **`门前硬化水泥坪`:** west shopfronts have a **pink/red-brick and grey concrete paved forecourt/apron** with parallel/angled parked cars (black SUV, white SUV, silver sedan), a blue shared bicycle, a green wheelie bin and a red-white traffic cone at the kerb cut; east side has a **pink-red brick paved apron** behind the hedge/trees with parked cars, a white picket fence enclosing a **teal/green utility cabinet**, and shop/mall forecourt.
- **Intersection/furniture:** far ahead traffic-signal mast arms (3-lamp heads) and overhead power/communication lines crossing the sky; a blue direction sign on a grey pole on the right; no crosswalk in the foreground.

**Street trees & vegetation:**
- Dense **mature broadleaf street trees** (~10–12 m tall, large rounded dark-green crowns, spaced ~7–9 m) on both sides, with **whitewashed lower trunks painted white (~1.0–1.5 m)** — visible under the east canopy (right side) and behind the west hedge (in `z01_left_shops` / `c01_left_wide`). Species not fully resolvable (broadleaf, consistent with 国槐/白蜡/法桐 types).
- **Continuous clipped evergreen hedge belts** (~0.8–1.0 m high, flat/rounded tops) lining both kerbs behind the curb; trimmed topiary balls; no broad open lawn in view (greenery is hedge + tree canopy); a small green lawn strip/garden appears behind the west hedge at the kerb cut.

**Traffic / props (real Yutai):**
- Moving cars: white SUV, silver/white sedans, dark SUV in the northbound lanes; a **white SUV** and a **dark-blue + bright-orange taxi** (鱼台 taxi livery: navy-blue upper body, orange lower doors/bumpers, white roof lamp, small white door decal) on the southbound side; a distant white bus/box van far ahead.
- **2 e-scooters with riders in white** in the west inner lane; 1–2 distant pedestrians; parked cars + a **blue shared bicycle** at the west kerb; green bin + traffic cone; white picket fence + teal utility box on the east.
- **Streetlights:** signature **bronze/brown ornate poles with a 5-globe white lamp cluster** (magnolia/candelabra form) along the central median and sides, ~12–15 m tall, spaced ~35–45 m; also plain grey/silver poles with straight arms for the blue road sign.
- **Enclosed e-trike (`电瓶三轮篷车`) / buses:** none clearly visible in this frame (only e-scooters/motorcycles and car traffic).
- Sky: flat **overcast/hazy white-grey** summer sky, diffuse low-contrast light, humid distance haze; saturated deep summer greens.

### 1.3 Brutal 3D-vs-real reality gaps (`corridor_01`)

| # | Real 2021-07-06 (GT) | Current 3D (paired `01_spawn_first_person.png` + north-facing `19_huling2_2021_streetscape.png` + aerials) | Verdict |
|---|---|---|---|
| 1 | **Urban high-rise skyline**: blue-glass cylindrical hotel tower (`…酒店` roof sign), cream 3–4-storey mall with long red rooftop sign, ~18–20-storey beige tower with red vertical chars, ~18–20-storey grey grid tower left-centre, white residential slabs | Paired 01 (south): only 5–6-storey beige residential boxes + blank shop strips, no high-rises, no glass tower. North-facing 19: generic 2-storey colour-strip shop row + 5–6-storey beige/red-brick blocks, **zero high-rise skyline**, **no blue glass hotel tower**, no mall tower signage | **Landmark skyline absent** — the defining north view is missing entirely |
| 2 | **Central median**: brown/bronze Chinese fretwork guardrail + white planter boxes of pink flowers + yellow median line; ornate **bronze 5-globe cluster streetlights** along median/sides | 3D road has a **double yellow centre line only** (no median fence, no planter boxes); curb-side **white metal guardrails** instead; streetlights are generic slim white twin-arm cobra poles | **Median system + signature lamps wrong** |
| 3 | **Continuous clipped hedge belts** (~0.8–1 m) on both kerbs; dense 10–12 m mature canopy forming a green corridor; **whitewashed trunks (~1.0–1.5 m white)** | Sparse low-poly trees with **bare tan/brown trunks (no whitewash)**, no continuous kerb hedge belt, open sky; wide empty **grey-tile sidewalk** with yellow tactile strip on the right instead of hedge + brick apron | **Yutai tree/hedge/whitewash identity absent** |
| 4 | **Brick/concrete shopfront apron** with parked cars, shared bikes, green bin, traffic cone; white picket fence + teal utility box on east side | Uniform wide grey stone-tile sidewalk with white curb guardrail, **no parked cars, no apron props, no picket fence/utility box**, no shopfront plaza detail | **Kerb-zone detail missing/fabricated** |
| 5 | Active street life: moving cars (taxi, SUVs, sedans), **2 e-scooters with white-shirt riders in the inner lane**, pedestrians, parked cars | **Zero vehicles, zero people, zero parked cars, zero e-bikes** | **Empty, lifeless** |
| 6 | Camera: 2.32 m vehicle-mounted pano (blue hood + white dome bottom-centre), facing **north** | Paired 01: 1.52 m bicycle first-person (handlebar/basket/bell/phone HUD) facing **south**; north view not captured at spawn | **Paired viewpoint/direction mismatch** |
| 7 | Facades: blue reflective curtain wall, cream mall cladding + red channel letters, beige tower with balconies/red vertical chars, dark shop glass + yellow shop sign | Flat procedural beige/brown boxes with repeated window grids, blank sign bands; generic red-brick pillar fences; no glass curtain wall, no rooftop lettering, no shop signs | **Procedural placeholder facades** |
| 8 | Overcast hazy white sky, humid soft light | Bright blue sky with sculpted clouds in 01/19 | **Atmosphere mismatch** (also true for GT: overcast) |
| 9 | Blue road direction sign + overhead power lines + distant signal mast arms | None of these in 3D view | **Road furniture missing** |

### 1.4 1:1 Real-Streetview Fidelity Score

**`2.50 / 10.00`** — the 3D renders a plausible generic Chinese county road (asphalt, dashed lanes, trees, low-rise boxes), but the north-facing skyline that defines this exact view (blue glass hotel tower, mall with red roof letters, ~18–20-storey towers), the median guardrail + flower planters, the 5-globe bronze lamps, the hedge belts, the whitewashed tree trunks, the parked-car/brick apron, and all traffic/street life are absent; the mandated paired screenshot even faces the opposite direction. No credible 1:1 match.

### 1.5 Top 3 actionable Wave 12 fixes (`corridor_01`)

1. **`Div-1` (real facades/atlases):** Bake 2021-07-06 station `0901630012210706175342616HM` + neighbouring 孝贤大道 pano crops into the manifest/atlases for the east-side landmarks: the blue-glass cylindrical **`…酒店`** tower (incl. roof sign billboard), the cream **3–4-storey mall** with its red rooftop channel-letter sign, the **~18–20-storey beige tower** with red vertical chars, and the grey/white high-rise slabs; give west-side shops real signboard atlases (yellow `…养生…` shop, dark-glass fronts) instead of blank bands.
2. **`Div-2` (road cross-section/lanes/guardrails/aprons):** Replace the double-yellow-only median with the **brown Chinese-lattice median guardrail + white planter boxes of pink flowers + yellow median edge line**; remove/replace the white curb-side guardrail look with **continuous 0.8–1.0 m hedge belts** over a **pink-red brick / concrete shopfront apron**; add the blue road-direction sign, overhead cables and far signal mast arms; keep ~3 lanes per direction.
3. **`Div-4` (trees/whitewash/vehicles/props) + `Div-3` (buildings/setbacks/landmarks):** Paint tree trunks **white (~1.0–1.5 m)** with dense 10–12 m broadleaf canopies; add the **bronze 5-globe cluster streetlights** along median/edges; add real traffic & props — **blue/orange 鱼台 taxi**, white SUV/sedans, **2 e-scooters with white-shirt riders in the inner lane**, parked cars under the west trees, blue shared bike, green bin, traffic cone, white picket fence + teal utility box; set the high-rise towers back 20–40 m behind the mall podium/tree belt and fix the skyline silhouette (`Div-3`).

---

## TARGET 2 — `corridor_02` — 「出生点·孝贤广场 东向」 (孝贤大道 / 湖陵二路, facing east)

### 2.1 Metadata header

| Field | Value |
|---|---|
| targetId | `corridor_02` (`corridor_checkpoint`) |
| corridorName / roadName | `出生点·孝贤广场 东向` / `孝贤大道（湖陵二路）` |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_02.png` (1280×720, 1,091,370 B, `meanLum 139.13`, `nonBlack 0.9995`, `nonWhite 0.9285`) |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/01_spawn_first_person.png` (1280×720, 1,261,014 B; **south-facing**, perpendicular to this east view — see caveat) |
| Supplementary 3D in-direction | `dist/audit-shots/03_xiaoxian_plaza_hero.png` (孝贤广场 hero, looking east/southeast), `22_aerial_city_map_170m.png` (aerial showing plaza east of road), `14_aerial_core_south.png` |
| sid | `0901630012210706175342616HM` (same station as corridor_01) |
| captureDate | `20210706` (TimeLine `["202107", "201603"]`, current = `20210706`) |
| zoomLevel | `4` (`z4 (8x4)`, pano 4096×2048, `panoSource: repo_cache_z4`, `zoomFallback: false`) |
| stationDistM | `16.1` m (station `(-9.76, -102.26)`, `stationRoadName 孝贤大道`, `stationDeviceHeightM 2.32`) |
| anchor / pose | anchor `(-23.927, -94.614)`; **yawDeg `-90.0` / pitchDeg `4.0` / fovDeg `72.0`** (bearing `90.0°` = east) |
| moveDir / heading | `175.75°` |
| freshnessViolation | **`false`** (`epochPolicy: nearest_2021_within_120m`, `epochFallback: false`) |
| camera signature | Same vehicle-mounted pano camera; camera is positioned just west of the **central median guardrail**, so the brown lattice rail runs across the bottom foreground; overcast humid summer day |

### 2.2 Real Baidu Streetview inventory (2021-07-06, looking east across 孝贤大道)

**Concrete signs & Chinese text visible:**
- **Blue square parking sign on a pole** (right-centre, near the parked truck): white **`P`** with a white vertical bar/icon beside it and small sub-text (parking / `P` 停车场 sign; sub-text not legible).
- **Kiosk/pavilion plaque** above the door: dark plate with small characters — **not legible** at pano resolution.
- **Background building signage** (top-left, partially visible above trees): the same **tall beige tower with 3–4 red vertical characters** near the crown (unresolved); a grey/white mid-rise behind the trees with a faint roof/facade sign strip (unresolved).
- Faint `©2021 Baidu` watermarks on the guardrail/road.

**Buildings / landmarks (stories / colors / materials / roofs / setback):**
- **Kiosk/pavilion (east plaza edge, centre ≈ 35–45 m from camera):** a neat **single-storey white-and-navy pavilion** (~5–6 m wide × 3 m deep), **dark-blue glazed-tile hip roof** with ridge/ornament, **white plaster walls** with a **dark navy-blue lower wall band** and dark-blue door/window frames, glass double door + sidelights, white vertical trim; raised on a low grey stone step/plinth; backed by a **low grey-brick retaining wall/planter wall** (grey stone cap). Looks like a park management kiosk / public toilet / service station.
- **East-side plaza/park (孝贤广场 edge):** behind the kiosk, a **pink-red brick paved plaza/apron** (~6–10 m wide), then **manicured park**: clipped hedges, spherical topiary/round shrubs, curved garden beds, dense park trees, faint distant white statue/monument silhouette and a distant white high-rise peeking above the canopy (centre-left).
- **Left (north-east) background:** corner of the **~18–20-storey beige/cream residential tower** (dark windows, balconies, red vertical crown chars); a grey/white 7–10-storey mid-rise block with signs behind the trees; another grey tower edge at far left.
- **Foreground left:** a **white metal picket fence** enclosing a small paved yard with a **teal/green utility cabinet** (electrical/transformer box) and a dark gate/booth; a person in red sitting on a bench nearby.
- **Right (south-east) background:** dense park trees, park lighting poles, pale-green/white shared-bicycle row or bollards near the `P` sign, greenery.

**Road cross-section & markings (real):**
- **Foreground (nearest camera, bottom ~25% of frame):** the **brown/maroon Chinese-lattice median guardrail** — top rail + geometric fretwork panels in bronze-brown steel, posts with small cylindrical caps, black/dark foot bases; it is the central median fence separating northbound (camera side) from the southbound carriageway. (This is NOT a 机非护栏; it is the central divider.)
- **Southbound carriageway beyond the guardrail:** **≈ 3 motor lanes**, grey asphalt, **white dashed lane dividers**, solid **white edge line** at the east curb; **no painted bike-lane marking or bicycle icon** visible in any lane; **no separate 机非隔离护栏** on the east side — separation from the plaza edge is by the **hedge belt** only.
- **Traffic on the carriageway:** a **dark-blue + bright-orange 鱼台 taxi** (navy upper body, orange lower doors/fenders/bumpers, white roof lamp, small white door decal text illegible) moving left (southward) in the near southbound lane; a **white SUV** (Ford Kuga-like, blue plate) moving right in the middle lane. No bus, no e-trikes on the road.
- **East kerb zone:** continuous **trimmed evergreen hedge belt (~0.8–1.0 m high, ~1.5–2 m deep)** right along the curb; behind it the **pink-red brick paved plaza apron / 门前硬化坪**, with trees, benches, kiosk and parked vehicles.
- **`非机动车道标线`:** none visible; e-scooters are **parked** near the benches/kiosk off-road (pink/white/purple e-scooters), not riding in a painted bike lane.
- **`门前硬化水泥坪`:** the pink-red brick pavement of the plaza apron in front of the kiosk/benches is the hardened apron; the sidewalk area is pink/red brick, not grass.
- Parked vehicles on the apron (right/north-east): a **white cab-over water tanker/sprinkler truck** with white cylindrical tank + beige/tan tail bed, and a **small orange three-wheeled utility cart/trike** (no canopy) parked beside it; a person in pink walking nearby; another person with a scooter.

**Street trees & vegetation:**
- **Row of mature broadleaf street/plaza trees** (~9–12 m, rounded dense crowns, planted in the apron right behind the hedge and around the kiosk, spacing ≈ 6–8 m). **Signature feature: thick white whitewash painted on the lower trunks AND up into the main forks (~1.2–1.8 m)** — very prominent in the foreground (trunks look painted white like birch). Occasional **red cloth strips/ribbons** tied to branches.
- **Continuous clipped evergreen hedge** (~0.8–1 m) along the entire curb, plus rounded **topiary balls**, layered park hedges, lawn patches and mixed park trees/ornamentals in the background.

**Traffic / props (real Yutai):**
- **People:** small group seated/resting under the trees near the kiosk — a person in a **red top**, one in **pink/purple**, one in **white**, a person on a scooter; a person in dark clothing at the left tree/pole; a woman in a **pink top** walking near the truck; a **red-clad person** on a bench at far left by the white fence.
- **Vehicles:** blue/orange taxi, white SUV (moving); white water tanker truck + orange three-wheel utility cart (parked); several parked e-scooters.
- **Streetlight:** a tall **bronze/brown square-section ornate pole** (Chinese-style collars/bands, small yellow tag/label on the shaft) topped with **5 white globe lamps on curved arms** (magnolia/candelabra cluster) — dominant vertical element left-centre; smaller park lamp poles in the park behind.
- **Other:** white picket fence + teal utility cabinet at left; blue `P` parking sign; overhead wires absent in this view; flat overcast white sky; humid summer light.

### 2.3 Brutal 3D-vs-real reality gaps (`corridor_02`)

| # | Real 2021-07-06 (GT, east view) | Current 3D (paired `01_spawn_first_person.png` + `03_xiaoxian_plaza_hero.png` + `22_aerial_city_map_170m.png`) | Verdict |
|---|---|---|---|
| 1 | **Foreground brown Chinese-lattice median guardrail** crossing the whole bottom of frame, with bronze-brown posts | 3D has **double-yellow centre line** only, no median fence at all; white guardrails sit at the kerbs instead | **Signature median guardrail missing** |
| 2 | **Dark-blue + bright-orange 鱼台 taxi** and **white SUV** driving on the 3-lane southbound carriageway; 2–3 lanes with white dashed dividers | 3D road (01/19/22): 2 lanes per direction, **zero vehicles** (taxi/SUV absent), no lane traffic life | **Real Yutai traffic absent; road hierarchy thinner** |
| 3 | **Continuous curb hedge belt** + **pink-red brick paved plaza apron** + **row of mature trees with whitewashed trunks & forks (~1.2–1.8 m white)** + occasional red ribbons | 3D (01/03/22): **no hedge belt** along curb, **no pink-red brick apron** (grey stone tiles / flat green lawn), **no whitewashed trunks** (bare brown low-poly trunks), no red ribbons | **Tree/hedge/apron identity absent** |
| 4 | **White-and-navy single-storey kiosk/pavilion** with dark-blue glazed hip roof, raised on plinth, backed by low grey-brick retaining wall; **white picket fence + teal utility cabinet** at left; benches with sitting people (red/pink/white tops), parked e-scooters; **white water tanker truck + orange three-wheel cart + blue `P` parking sign** | 3D plaza (03/22) is a **large open grey-tile square** with a big traditional pagoda pavilion (`孝贤阁`), bronze statue, black medallions and a `24-char` wall; **no small white/navy kiosk**, no white picket fence/utility cabinet, no benches with people (only sparse generic pedestrian props in hero shot), no tanker truck/trike/`P` sign | **Plaza-edge inventory missing / substituted with different landmark set** |
| 5 | **Bronze square-section 5-globe magnolia streetlight** right at the kerb, plus park lamp poles | 3D streetlights are **slim white twin-arm cobra poles** on the road; plaza has white multi-globe lamps in the hero shot (some globes at the plaza, but not the bronze Chinese pole + yellow tag at the kerb) | **Signature streetlight wrong at corridor edge** |
| 6 | Camera: 2.32 m vehicle-mounted pano facing **east** from just behind the median; foreground rail occupies bottom 25% | Paired 01 is a 1.52 m bicycle first-person view facing **south** (handlebar/basket/bell/phone); no east-facing 3D checkpoint screenshot at spawn | **Paired viewpoint/direction mismatch** |
| 7 | Background: cross-road corner of ~18–20-storey beige tower w/ red vertical chars, 7–10-storey grey mid-rise, distant white high-rise; dense park canopy, topiary, lawn | 3D (01/03/22): ring of generic beige/brown 5–6-storey residential blocks around the plaza, sparse low-poly trees, flat lawns; **no high-rise corner tower with red signage**, different skyline | **Skyline & facade realism absent** |
| 8 | Overcast hazy white sky, soft humid light | Bright blue sky + sculpted clouds in 01/03 | **Atmosphere mismatch** |

**What 3D does get topologically right:** an open **plaza/park with a traditional pavilion (`孝贤阁`)** does sit on the **east side of 湖陵二路** at the spawn latitude (`22_aerial_city_map_170m.png`, `03_xiaoxian_plaza_hero.png`), opposite the spawn — matching the real east-side 孝贤广场/park land use at the broadest level. Everything at street-edge resolution (guardrail, taxi, hedge, whitewashed trees, kiosk, people, truck, lamps) is missing or substituted.

### 2.4 1:1 Real-Streetview Fidelity Score

**`2.30 / 10.00`** — broad land-use topology is right (park/plaza east of the road), but the actual east-facing street edge — brown lattice median fence in the foreground, blue/orange taxi & white SUV on 3 southbound lanes, continuous hedge belt, pink-brick plaza apron, whitewashed-trunk trees, white/navy tile-roof kiosk, benches with sitting people, water tanker + orange trike + blue `P` sign, white picket fence + teal cabinet, bronze 5-globe streetlight — has essentially no counterpart in the 3D scene, and the paired 3D screenshot is a south-facing cyclist view rather than the east checkpoint.

### 2.5 Top 3 actionable Wave 12 fixes (`corridor_02`)

1. **`Div-4` + `Div-3` (props/vegetation + plaza-edge furniture/landmarks):** Add the east plaza-edge inventory: **white/navy tile-roof kiosk on a raised stone plinth + low grey-brick retaining wall**, white picket fence + teal utility cabinet, benches with seated people (red/pink/white clothing), parked e-scooters, **white water tanker truck + orange three-wheel cart**, blue **`P`** parking sign, shared-bike row; plant a **row of mature trees with whitewashed trunks & forks (1.2–1.8 m white)** + red ribbon accents and a **continuous 0.8–1.0 m hedge belt**; replace the open grey plaza edge with **pink-red brick paving** and layered park lawn/topiary/statue silhouette.
2. **`Div-2` (road cross-section/lanes/guardrails):** Build the **brown Chinese-lattice central median guardrail** (bronze-brown fretwork panels, posts with caps, dark bases) running down 湖陵二路, give the southbound carriageway **3 lanes with white dashed dividers + solid white edge line**, and place the **blue/orange 鱼台 taxi** and **white SUV** in motion on the lanes (vehicles can be `Div-4` props, lane layout `Div-2`).
3. **`Div-4` + `Div-1` + `Div-5`:** Install the **bronze square-section 5-globe magnolia streetlight** (with yellow pole tag) at the east kerb + smaller park lamps (`Div-4`); bake real 2021-07 facades for the background **beige ~18–20-storey tower with red vertical crown characters**, grey 7–10-storey mid-rise and distant white high-rise (`Div-1`); switch the lighting/sky to **overcast humid white-grey haze with soft diffuse light** and add an **east-facing 3D checkpoint screenshot at spawn** so the corridor check is direction-matched (`Div-5`).

---

## 3. SCORE SUMMARY

| Target | sid | captureDate | zoomLevel | freshnessViolation | GT PNG | Paired 3D PNG | 1:1 Fidelity Score |
|---|---|---|---|---|---|---|---|
| `corridor_01` (北向) | `0901630012210706175342616HM` | `20210706` | `4` (z4 8×4) | `false` | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_01.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/01_spawn_first_person.png` | **`2.50 / 10.00`** |
| `corridor_02` (东向) | `0901630012210706175342616HM` | `20210706` | `4` (z4 8×4) | `false` | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_02.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/01_spawn_first_person.png` | **`2.30 / 10.00`** |

**Notes on honesty / legibility:** Both GT PNGs are 1280×720, `freshnessViolation=false`, from cached z4 4096×2048 panos (`repo_cache_z4`, no zoom fallback). Sign lettering was inspected on additional read-only perspective re-renders from the same cached pano at narrower FOVs (`slot-12-crops/z*`, `x*`). Characters reported as "probable" (`鱼台酒店` on the blue tower; `…国际…` mall roof sign; yellow shop `…养生…`) are **not** pixel-certain and are flagged as such; all other reported ground truth (colors, story counts, guardrail, planter boxes, whitewashed trunks, hedge belts, pink-brick apron, kiosk, taxi livery, tanker truck, orange trike, `P` sign, 5-globe bronze lamps, people) is directly observable in the images.
