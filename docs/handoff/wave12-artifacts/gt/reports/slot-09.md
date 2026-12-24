# Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth Reality-Gap Audit — QA-9 (slot 09)

**Project:** `/Users/bytedance/project/bike-around-yutai`
**Runner:** Resident Acceptance Inspector QA-9 (Division 6 / GEMINI-N-Accept-6) — permanent beat Shots 16 & 19
**Targets:** `shot_16`, `shot_19`
**Isolation:** read-only against repo/cache; **zero tracked repo edits; `dist/` untouched; port 4188 untouched; zero builds; zero browsers**. Writes only under `/tmp/yutai-real-streetview-gt/`: the 2 fetched GT PNGs, `meta/slot-09.json`, this report, and read-only PIL zoom crops under `/tmp/yutai-real-streetview-gt/slot-09-crops/`.
**Fetcher command run:** `/Users/bytedance/project/bike-around-yutai/.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets shot_16,shot_19 --slot 09` → `[slot 09] wrote /tmp/yutai-real-streetview-gt/meta/slot-09.json (2 ok, 0 failed)`.
**Generated:** 2026-12-24

---

## TARGET 1 — `shot_16` — 「北缘地平线 · 白杨林带 / 远景剪影 / 高度雾」

### 1.1 Metadata header

| Field | Value |
|---|---|
| targetId | `shot_16` |
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_16.png` (1280×720, 1,062,778 B, `meanLum 135.56`, `nonBlack 0.9986`, `nonWhite 0.9306`) |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/16_horizon_edge.png` (1280×720, 969,901 B, mtime 2026-12-24 17:36:53) |
| sid | `0901630012210706170246626HM` |
| captureDate | `20210706` (timeline `["202107"]`, `isCurrent: true`) |
| zoomLevel | `4` (`z4 (8x4)` tile grid, pano 4096×2048, `panoSource: repo_cache_z4`, `zoomFallback: false`) |
| stationDistM | `0.98` m (station `(-95.23, -1190.62)`, stationRoadName `湖陵二路`) |
| yawDeg / pitchDeg / fovDeg | `0.723°` / `-0.206°` / `72.0°` (cameraType `street_level`, shot pos `[-96, 14, -1190]`, lookAt `[-110, 10, -2300]`, bearing `359.277°`) |
| freshnessViolation | **`false`** |
| epoch | expected `2021-07`; `epochPolicy: nearest_2021_within_120m`; `epochFallback: false`; `candidates: 15`; `moveDir/heading 172.84°`; `stationDeviceHeightM 2.32` (vehicle-mounted: blue car hood + white roof sensor dome visible at frame bottom, faint `©2021 Baidu` watermarks) |

### 1.2 Real Baidu Streetview inventory (what is actually at the northern edge of 湖陵二路, 2021-07-06, looking north)

**Context / land use:** This is NOT a rural fringe. It is a **built-up urban arterial intersection** on the north edge of the county seat: wide 6+ lane asphalt road with signalised intersection, large civic/office building, multiple high-rise towers and an active construction site.

**Signs & Chinese text visible:**
- Blue/white **public notice board** on the left corner island (`~(485–525, 365–395)` in frame): blue header bar + white body with multiple lines of small text — text illegible at 1280/zoom.
- **City bus** (white body with red/white ad wrap) on the left cross street — ad text illegible.
- **Red rooftop sign/logo** on the 10–11-storey tan mid-rise at right-centre (small red characters/emblem at rooftop, `~(672–688, 264–270)`); **two red emblems** on the roof of the white 18+ storey tower to its right — illegible at this distance.
- **Small parapet emblem/sign plate** on the 12-storey white office building roof centre — illegible.
- Overhead gantry: **blue rectangular direction sign** seen edge-on/back (appears triangular at `~(950–978, 148–178)`), traffic-light heads (3-lamp vertical) + camera clusters; a second signal gantry on the far left.
- Green/yellow construction hoarding text on the right (`~(1030–1280, 345–365)`) — illegible. No shopfront signs in this view.

**Buildings (stories / colours / materials / roofs / setback):**
- **Right foreground-mid**: 12-storey (≈11–12 window rows) **cream-white office/civic block** (~45 m tall): light cream tile/paint facade with regular grid of recessed windows (dark blue-grey glass), horizontal floor bands, stepped parapet with small central penthouse + emblem; a lighter white 2–3 storey podium base with tall vertical bays; set back ~15–20 m behind a tree row and low white plaza wall/balustrade (`~(1030–1280, 300–360)`).
- **Behind/right of it**: **18–20-storey white/cream residential tower** (vertical bay rhythm, small balconies) at the right frame edge (`~(1150–1280, 150–330)`).
- **Right-centre distance**: **10–11-storey tan/grey mid-rise** with a **red rooftop sign** (`~(1010–1090, 250–330)` in the office crop) plus a **tower crane** (orange lattice mast + jib, `~(800–900, 170–260)`) rising directly behind it → active construction.
- **Left distance**: rows of mature trees along both sides of the road; distant white/grey mid-rise blocks and a low green construction fence; a red-banner structure / flags near the left corner.
- **Curb setback**: the main carriageway edge → narrow planted strip with **trimmed hedges** (~2–3 m wide) → **red-brick paved non-motor/sidewalk path** (~4 m) → green lawn/hedge belt with big trees → sidewalk/shops further left. On the right: carriageway → green **hedge island/triangular corner planting** with clipped shrubs + small trees + green dumpster → construction hoarding → plaza wall → tower setback.

**Road cross-section & markings (real):**
- **Wide arterial**: ~4 lanes per direction visible at the intersection (northbound approach has left-turn + 2 through + right-turn layout; painted **lane direction arrows** visible in the distance: left-turn, straight, right-turn), white dashed lane dividers, solid white edge lines, **double white lines** separating the main lanes from the right-turn slip lane (`~(900–1280, 430–470)`), no double-yellow centre line in the foreground (the road is split by a wide planted **central median with trees/hedges** further north on the road ahead).
- **Signalised intersection** with overhead traffic-signal gantries spanning lanes (both sides), pole-mounted cameras, street-name/guide signs; white painted **dashed guide lines** curving through the junction.
- **Pedestrian crossing / corner islands** with small white spherical bollards and clipped round shrub balls; no raised median guardrail in the foreground (the planted strips + hedges serve as separation).
- **非机动车道**: the red-brick paved side path on the left (separated from the carotid carriageway by a raised curb + continuous hedge strip) carries **e-scooters / enclosed e-trikes** — no painted bike-lane icon visible at this distance.
- **门前硬化坪**: not a shopfront street here; the relevant hardstand is the light-grey **concrete/tile plaza apron** in front of the white office podium on the right.

**Street trees & vegetation:**
- Mature **broadleaf street trees** (dense rounded crowns, ~10–12 m tall; 法桐/国槐/栾树 type — species not resolvable) in a row along both sides; **lower trunks are whitewashed white (~1.2 m) with a painted red/dark band at the top of the white-wash** — a signature Yutai trunk-painting pattern clearly visible on the left trees (`~(55–70, 380–440)`, `~(140–160, 375–445)`, `~(210–230, 330–400)`), plus the trees on the far right/median.
- Continuous **trimmed boxwood-style hedges** (~0.8–1.2 m high, rounded/flat tops) bordering the left side path, the median strip, and the right corner island; plus low topiary balls and small trees on the islands; green lawn belt behind the left hedge.

**Traffic / props (real Yutai):**
- **City bus** (white/red livery, route display on the front, ad wrap on the side) on the left cross street near a **bus stop / shelter kiosk** (dark blue-green structure + blue/white info board).
- **2 e-scooters / enclosed e-trike** (one dark covered trike with canopy, one grey/blue e-scooter) riding on the left red-brick path (`~(180–300, 365–395)`).
- **Red-clad cyclist** on the right corner (`~(1045–1060, 345–365)`), a **pedestrian** near the left corner board, white cars in the distance (2–3), a **green dumpster** at the right construction edge, **red/pink hoarding** and **green construction fence**, tower crane.
- **Streetlights**: tall **white/grey double-arm poles** with slim twin lamp heads (both sides, ~30 m spacing); **traffic signal heads** on horizontal grey gantry arms; overhead wires absent/minimal in this view.
- Sky/atmosphere: **overcast/hazy near-white summer sky** (bright, diffuse, low contrast), humid haze fading the distance.

### 1.3 Brutal 3D-vs-real reality gaps (`shot_16`)

| # | Real (2021-07-06) | Current 3D `16_horizon_edge.png` | Verdict |
|---|---|---|---|
| 1 | Urban arterial intersection with a **12-storey cream-white office block**, an **18–20-storey residential tower**, a **10–11-storey mid-rise w/ red roof sign**, a **tower crane** and red/green construction hoarding on the right | **Rural farmland** with 1–2 storey red-roofed cottages scattered across fields, a **plaza with planter beds** on the right, **no high-rises, no office block, no crane, no hoarding** | **Total land-use mismatch** (urban vs rural) |
| 2 | Wide 4-lane-per-direction signalised arterial: painted lane arrows, left-turn lane, double-white slip-lane separation, signal gantries with cameras & blue direction sign, blue/white info boards, planted centre median ahead | Narrow 2-lane-each-way road with **double-yellow centre line**, white/yellow guardrail, **no lane arrows, no traffic signals, no gantries, no signs, no blue boards**, cross-road plain | **Road hierarchy & furniture missing** |
| 3 | Mature broadleaf street trees with **whitewashed lower trunks + red top band**, continuous **trimmed boxwood hedges** along a **red-brick bike path**; lawn belt | Bare tan-trunk broadleaf trees (no whitewash), **uniform conical "cypress/poplar" trees** at horizon, **smooth olive dome blobs** instead of hedges, grey tile plaza — no red-brick path | **Signature Yutai tree/hedge/whitewash identity absent** |
| 4 | City bus (white/red), 2 e-trikes/scooters on the left path, cars, red-clad cyclist, pedestrian, green dumpster, construction fence/crane | **Zero vehicles, zero pedestrians**, zero construction site; only 3 planter beds with low-poly ribbon shrubs + one floating cream sheet prop | **Empty, lifeless** |
| 5 | Camera: **2.32 m** vehicle-mounted street-level perspective (blue car hood + sensor dome), 72° FOV | **14 m elevated free-camera** hero shot looking down the road to the horizon (no hood, no street-level reproduction) | **Viewpoint mismatch** (not a 1:1 reproduction pose) |
| 6 | Overcast hazy white sky, humid summer haze | Bright blue sky with sculpted clouds, crisp noon sun | Atmosphere mismatch |
| 7 | Horizon at street level = tree-lined road continuing north + distant tower blocks (urban silhouette) | Horizon at 14 m = flat rural field line + low village roofs + cypress belt; 3D title claims "白杨林带 / 远景剪影 / 高度雾" (rural), reality is urban north gate | **Wrong content for the real location** |

### 1.4 1:1 Real-Streetview Fidelity Score

**`2.00 / 10.00`** — near-total mismatch: same cardinal direction (north along 湖陵二路) and both show a road with trees, but land use, building height/skyline, road cross-section, traffic signals, hedge/tree whitewash identity, vehicles, atmosphere and camera height all diverge. No credible 1:1 resemblance to the real 2021 Yutai street photo.

### 1.5 Top 3 actionable Wave 12 fixes (`shot_16`)

1. **[Div-3 buildings/setbacks/landmarks]** Replace the rural cottage/field backdrop at the northern edge with the **real urban north-gate inventory**: 12-storey cream-white office block (right, ~45 m, grid windows, stepped parapet + emblem, stepped-back behind a white podium/plaza wall), 18–20-storey white residential tower at the right edge, 10–11-storey tan mid-rise with red rooftop sign + tower crane + red/green hoarding. Remove/relocate the fake red-roof cottage belt and cypress rows; set the 3D "horizon edge" camera (or author a street-level pose) to match the real 2.32 m eye height if 1:1 fidelity is the goal.
2. **[Div-2 road cross-section/lanes/guardrails/aprons]** Rebuild the north intersection as a **4-lane-per-direction signalised arterial**: painted lane arrows (left/straight/right), left-turn lane, double-white slip-lane lines, overhead grey signal gantries with 3-lamp heads + cameras, blue rectangular direction sign, blue/white notice boards on the corner islands, planted centre median ahead, corner hedge islands with white sphere bollards. Drop the double-yellow + white guardrail placement that does not exist here.
3. **[Div-4 trees/whitewash/vehicles/props]** Add **whitewashed tree trunks (white ~1.2 m + red top band)**, continuous trimmed boxwood hedges + red-brick bike path on the left, and real traffic/props: white/red city bus + bus-stop kiosk, 2 e-scooters/enclosed e-trikes on the path, cars at the junction, red-clad cyclist, green dumpster, construction hoarding; remove the untiered blob mounds and floating cream sheet prop. **[Div-5 lighting/water/HUD]** switch this shot's atmosphere to overcast hazy diffuse daylight (not blue sculpted-sky noon) if reproduced 1:1.

---

## TARGET 2 — `shot_19` — 「孝贤大道 / 湖陵二路北段 · 2021-07 实景立面 / 法桐绿篱盲道」

### 2.1 Metadata header

| Field | Value |
|---|---|
| targetId | `shot_19` |
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_19.png` (1280×720, 1,143,957 B, `meanLum 117.46`, `nonBlack 0.9982`, `nonWhite 0.9876`) |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/19_huling2_2021_streetscape.png` (1280×720, 1,305,942 B, mtime 2026-12-24 17:36:53) |
| sid | `0901630012210706175336459HM` |
| captureDate | `20210706` (timeline `["202107", "201603"]`, `isCurrent: true`) |
| zoomLevel | `4` (`z4 (8x4)` tile grid, pano 4096×2048, `panoSource: repo_cache_z4`, `zoomFallback: false`) |
| stationDistM | `8.96` m (station `(-16.0, -183.95)`, stationRoadName `孝贤大道`) |
| yawDeg / pitchDeg / fovDeg | `4.085°` / `0.0°` / `72.0°` (kind `ride`, cameraHeightM `1.52`, world `(-18.66, -175.39)`, bearing `355.915°`) |
| freshnessViolation | **`false`** |
| epoch | expected `2021-07`; `epochPolicy: nearest_2021_within_120m`; `epochFallback: false`; `candidates: 81`; `moveDir/heading 175.34°`; `stationDeviceHeightM 2.32` (vehicle-mounted: blue hood + white roof sensor dome at frame bottom; faint `©2021 Baidu` watermarks) |

### 2.2 Real Baidu Streetview inventory (孝贤大道 / 湖陵二路北段, 2021-07-06, camera looking north from the west/southbound half)

**Context:** Wide 4–6 lane urban arterial at a commercial + high-rise gateway of the county seat, overcast hazy summer day, with a decorative central guardrail, planted side strips, hardened forecourts, a 2–3 storey shop terrace on the west side and a high-rise skyline (23-storey residential tower, 22–25-storey tower pair, blue-glass hotel with red rooftop sign, grey block with pink rooftop sign) on the east/ahead.

**Signs & Chinese text visible (west/left shop terrace, zoomed):**
- **`诊所`** — white characters on dark-blue sign at the far left edge (part of a longer clinic name, e.g. "…诊所"; blue sign `(0–60, 258–285)`), white sub-text strip illegible.
- **`GUT…`** — black fascia sign with large white Latin **“GUT”** + white Chinese character(s) (partially occluded by tree; `~(68–180, 265–285)`).
- **`家…`** — white/light-grey square sign with a large black calligraphic **“家”** + small red seal/logo (likely 家装/家居/家宴; `~(205–260, 265–290)`).
- Further along the terrace: red sign with white text (partially visible at left top `~(0–55, 300–312)`), dark shopfronts with small red/white signs, a blue fascia sign in the distance (`~(430–460, 300–315)`), LED-lit shop windows — all too small/occluded to read.
- **Pink/red rooftop sign** on the right grey building: **“佳客…”** (first two chars read 佳客, trailing chars occluded/blurred — likely “佳客多…宾馆/馆”; `~(1135–1280, 70–135)`).
- **Red rooftop characters** on the blue-glass tower: **“…酒店”** clearly legible (preceding chars blurred, appears “凯…酒店”, 4–5 chars; `~(855–920, 62–95)`).

**Buildings (stories / colours / materials / roofs / setback):**
- **West (left) side**: continuous **2–3 storey commercial terrace** — grey/white tiled columns and pilasters, ground-floor glass shopfronts with a few **covered arcade/recessed entries** (e.g., clinic doorway at left), flat parapet roofs; upper floor mostly obscured by huge street-tree crowns. Behind/above trees: mid-rise blocks. Setback: shopfront line ~10–12 m from the carriageway edge, with a **hardened tiled/cement forecourt + parallel parking** in front of the shops.
- **East (right) side**: **trimmed green hedge strip** along the carriageway edge (~2–3 m wide, ~1 m high), then mature street trees, then a **wide light-grey hardened forecourt (硬化水泥坪)** with parked white pickup/SUV, a **dark exterior staircase** (with light handrail) attached to a tan/brown-clad commercial building base, and a tan-walled building wing (`~(1085–1280, 280–400)`).
- **Skyline (ahead/right)**: **blue curtain-wall hotel tower** (≈14–16 storeys: curved blue-glass cylindrical corner + blue reflective glass/flat grid facade, grey side wall) with the red rooftop “…酒店” sign; beside it a grey mid-rise; **23-storey beige/tan residential tower** left-of-centre (`~(515–590, 95–330)`); **pair of 22–25-storey white/grey towers** in the centre distance (`~(670–730, 150–280)`); further high-rises invisible in haze; distant 6–8 storey blocks behind trees. No construction crane visible here.
- **Curb setback**: carriageway → (west) raised curb + continuous **green hedge strip** → hardened forecourt/parking → shopfronts; (east) curb + double-yellow + central guardrail → opposing lanes → **green hedge strip** → hardened forecourt + trees → building line.

**Road cross-section & markings (real):**
- **4–6 motor lanes**: the camera-side (west/southbound) carriageway has **2–3 lanes** (white dashed dividers, solid white edge line on the left); the opposing (east/northbound) carriageway has **2–3 lanes** (white dashed dividers, white **straight-ahead lane arrow** visible on the far lane `~(905–925, 330–338)`, solid white edge line by the east hedge).
- **Central divider**: **double yellow solid line** along the asphalt with a **brown/bronze Chinese lattice metal guardrail** mounted on dark rubber/concrete weight bases (~2.5–3 m post spacing, geometric 回纹-style panels, pointed post caps) running the full visible length (`~(760–1280, 360–720)`); near the intersection a row of **red plastic water barriers** (`~(722–746, 360–376)`) sits alongside the guardrail.
- **机非隔离护栏**: none on the camera side — the separation on both sides is achieved by **planted green hedge strips** (west strip between main lanes and forecourt parking; east strip between northbound lanes and forecourt). No white/yellow curb railings anywhere.
- **非机动车道标线**: no painted bike-lane icon/box visible in this frame; the west edge is a normal paved shoulder/edge line (bikes ride in the main lanes).
- **门前硬化水泥坪**: YES — extensive light-grey tiled/cement forecourt aprons on BOTH sides: west in front of the shop terrace (cars parked), east in front of the hotel/commercial staircase & tan building (white pickup, SUV parked).
- **Intersection ahead** (~120–150 m): traffic signals on poles/gantry (green lights), blue circular sign + white round sign with red border, overhead **≈6–8 parallel utility/power cables** spanning the sky across the road (`~(560–760, 250–310)`), pedestrian standing at the median near the red barriers, queue of cars/vans/yellow vehicle beyond.

**Street trees & vegetation:**
- Mature **broadleaf street trees** (large spreading crowns ~10–14 m tall, thick dark grey-brown trunks; likely 法桐/国槐 — species not conclusively resolvable; dense green foliage) in rows on both sides at **~8–12 m spacing**, with the left-side row overhanging the shop terrace and the right tree pair near the forecourt. **Trunks are NOT whitewashed in this view** (dark bark; unlike the shot_16 station which has white+red painted trunks). Continuous trimmed **green hedges** (~1 m high, flat-rounded tops) along both sides; a few low topiary balls.
- **Street lamps**: tall **bronze/dark-brown decorative poles topped with a cluster of 5–6 white oval/magnolia-type globes** along the median/edges (e.g. `~(575–592, 180–330)`, `~(845–862, 180–330)`) — the classic Chinese “玉兰灯” cluster, NOT plain double-arm highway lamps.

**Traffic / props (real Yutai):**
- **Cars**: black SUV, white sedan (oncoming), red crossover, white sedan (northbound beyond guardrail), white/silver MPV, tan/gold small van, white pickup/SUV parked on the east forecourt, 5+ white cars parked on the west forecourt; a yellow bus/truck and white vans beyond the intersection.
- **People/scooters**: pedestrians near the intersection and at the median; parked e-scooters/e-bikes along the west shopfronts; a red scooter/cover near a shop; air-conditioner outdoor unit on the shop forecourt.
- **Banners/boards**: red-orange vertical advertising/notice board on the east hedge/guardrail edge (`~(985–1015, 325–365)`), pink/red vertical banner at a west shop column, red plastic barrier line at the median; overhead utility cables; blue info board at intersection.
- Sky/atmosphere: **overcast hazy near-white sky**, humid haze, soft diffuse light with weak shadows (no crisp blue sky).

### 2.3 Brutal 3D-vs-real reality gaps (`shot_19`)

| # | Real (2021-07-06) | Current 3D `19_huling2_2021_streetscape.png` | Verdict |
|---|---|---|---|
| 1 | **4–6 lane arterial** with a **brown/bronze Chinese lattice central guardrail on double-yellow line**, **green hedge strips** on both sides, **hardened forecourt aprons** both sides, brown decorative 5–6-globe magnolia street-lamps, red plastic barriers, intersection with signals & overhead utility cables ~120–150 m ahead | **2-lane local street** with offset double-yellow, **white modern railings on both curbs**, grey double-arm lamps, **crosswalk right at the bike's front wheel** (not in reality), **no hedge strips along the road** (only lawn behind the right fence), **no forecourt/parking on the right**, no red barriers, no overhead cables, no signals ahead | **Road section, divider style, lamps & markings substantially wrong** |
| 2 | **High-rise skyline**: 23-storey beige residential tower, pair of 22–25-storey white towers, **blue-glass hotel tower with red rooftop “…酒店” sign**, grey block with pink “佳客…” rooftop sign | Low-rise backdrop only: 2–3 storey left shop row + **5–6 storey beige apartment blocks behind a red-brick fence** on the right; **no tower >6 storeys, no blue-glass hotel, no rooftop signs** | **Skyline & landmark identity missing** |
| 3 | **Right side**: trimmed hedge strip → mature tree pair → **wide light-grey hardened forecourt** with parked white pickup/SUV → **dark exterior staircase** + tan/brown commercial building base; no residential compound wall at this pose | Right side = **red-brick boundary wall with black iron railings & brick piers**, lawn strips, small conical evergreens, 5–6 storey apartments — a completely different place | **West-row content is plausible; east side is fabricated** |
| 4 | **Left shop signs at this pose**: 诊所 (blue), **GUT…** (black/white), 家… (white calligraphic), red/dark signs further along, grey tiled 2–3 storey terrace with glass shopfronts and **real parked white cars + e-scooters**, NO covered arcade colonnade in view | Left = **arcade/loggia with white columns**, real-facade signs reading **商铺招商 / 雅迪电动车 / 手机快修 / 图文广告 / 电动车维修**, 6–8 **red/blue cargo tricycles** in a row, no cars/e-scooters | **Real-facade atlases are from the corridor but NOT this station's signage; arcade & tricycles substituted for cars/e-scooters** |
| 5 | **Vehicles/people**: black SUV, white sedan, red crossover, white MPV, tan van, white pickup (parked), white parked cars left, e-scooters, pedestrians at the median/intersection | **Zero cars, zero pedestrians, zero e-scooters**; only cargo tricycles (flatbed three-wheelers) and distant tiny figures | **Traffic & life inventory wrong** |
| 6 | Street trees: huge mature broadleaf crowns, **dark (non-whitewashed) trunks**; trimmed hedges both sides; bronze magnolia-cluster lamps | Platanus-style 2-fork trees w/ tan trunks + **flat alpha-card canopies**; no trimmed hedge strips along the road; grey double-arm lamps; right tree in a **flat black square pit** | Foliage/hedge/lamp identity mismatch |
| 7 | Overcast near-white hazy sky; soft diffuse shadows; weak-contrast humid look | Bright blue sky with sculpted clouds; crisp hard noon shadows (left shadow band over road) | Atmosphere/tone mismatch |
| 8 | No crosswalk near the camera; the nearest signalised intersection is ~120–150 m ahead | Large **zebra crosswalk directly in front of the camera**, intersection-less vanishing road | **Spurious crosswalk placement** |

**What the 3D does get right:** a north-going tree-lined street with a 2–3 storey real-textured shop row on the west (left) side, double-yellow centre line, mature broadleaf trees on both sides, 2-fork branching, and overall daytime daylight — enough for a "generic county street" feel, but not a 1:1 reproduction of this 2021-07 Baidu frame.

### 2.4 1:1 Real-Streetview Fidelity Score

**`3.00 / 10.00`** — low. Partial credit only for the west-side 2–3 storey real-textured shop row (same corridor, wrong station signage) + tree-lined street + double-yellow; the road hierarchy, central lattice guardrail, hedge strips, both-side forecourts, high-rise/hotel skyline, magnolia lamps, traffic/people, sky/atmosphere and east-side land use are all missing or contradicted.

### 2.5 Top 3 actionable Wave 12 fixes (`shot_19`)

1. **[Div-3 buildings/setbacks/landmarks]** Insert the real high-rise skyline on the east/ahead: blue-glass hotel tower (curved corner, 14–16 storeys, red rooftop “...酒店” sign), 23-storey beige residential tower, pair of 22–25-storey white towers, grey block with pink “佳客…” roof sign; replace the right-side red-brick residential compound fence at this pose with the real **hedge strip → forecourt (parked white pickup/SUV) → dark exterior staircase + tan commercial base** (keep compound only where real). Optionally align west shopfront signage to this station: 诊所 / GUT… / 家… (or re-project facade atlas per station).
2. **[Div-2 road cross-section/lanes/guardrails/aprons]** Rebuild the road section: **4–6 motor lanes** with white dashed lane dividers and a white straight-ahead lane arrow; **double-yellow + brown/bronze lattice metal central guardrail on dark rubber bases** (Chinese 回纹 panels); **trimmed green hedge strips** separating main lanes from **hardened tiled/cement forecourt aprons (门前硬化水泥坪)** on both sides; remove the white curb railings and the spurious foreground zebra crosswalk; place the signalised intersection + overhead utility cable bundle + red plastic barrier line ~120–150 m ahead.
3. **[Div-4 trees/whitewash/vehicles/props]** Replace grey double-arm lamps with **bronze decorative magnolia-cluster (5–6 globe) street lamps**; keep mature broadleaf trees (dark trunks — no whitewash here; add whitewash+red band only at northern-edge stations like shot_16), fix flat alpha-card canopy shading, add **real Yutai traffic** (black SUV, white/red/white sedans, white MPV, tan van, white pickup parked on east forecourt, parked white cars + e-scooters on west forecourt, pedestrians at median/intersection) and remove the artificial arcade/tricycle row where not present. **[Div-5 lighting/water/HUD]** Match the overcast hazy white sky + diffuse soft shadows + humid haze (no blue sculpted clouds/hard noon shadows); keep phone/HUD but note compass readout bug already logged in Wave 10 (static 185°).

---

## Appendix — Evidence inventory & session hygiene

- **Fetcher output (verbatim summary):**
  - `[gt] shot_16 -> /tmp/yutai-real-streetview-gt/shots/gt_shot_16.png | sid=0901630012210706170246626HM date=20210706 timeline=['202107'] zoom=z4(8x4) size=1280x720 stationDist=0.98m moveDir=172.84 policy=nearest_2021_within_120m freshViolation=False lum=135.56 nonBlack=0.9986`
  - `[gt] shot_19 -> /tmp/yutai-real-streetview-gt/shots/gt_shot_19.png | sid=0901630012210706175336459HM date=20210706 timeline=['202107', '201603'] zoom=z4(8x4) size=1280x720 stationDist=8.96m moveDir=175.34 policy=nearest_2021_within_120m freshViolation=False lum=117.46 nonBlack=0.9982`
  - `[slot 09] wrote /tmp/yutai-real-streetview-gt/meta/slot-09.json (2 ok, 0 failed)`
- **Both GT PNGs verified 1280×720**, `freshnessViolation == false`, `timelineMaxYM 202107`, `timelineMaxDate 20210706`, `zoomFallback == false`, `epochFallback == false`, `panoSource repo_cache_z4`.
- **3D paired PNGs verified 1280×720**, unchanged from Wave 10 audit capture (mtime 2026-12-24 17:36:53; `dist/` untouched by QA-9).
- **Zoom crops created** (read-only PIL): `/tmp/yutai-real-streetview-gt/slot-09-crops/` — gt16: left trees/hedges, right office, center road, road near, office zoom, crane zoom, bus/e-trike zoom, left hedge zoom; gt19: left shops, left signs zoom, skyline, right guardrail, road center, ahead intersection, left hedge/cars, right trees/forecourt, lanes/arrow, right roof sign, blue tower top, lamp zoom, banner zoom.
- **Uncertainty notes:** Baidu text at 1280 zoom is partially blurred/occluded by trees — `GUT…` trailing Chinese char, `家…`, `佳客…`, and `凯…酒店` middle characters are reported only to the legibility limit observed; no fabricated completions. Tree species (法桐/国槐/栾树) cannot be confirmed from resolution — described by canopy/trunk morphology.

**Scores summary:** `shot_16` = **2.00 / 10.00** · `shot_19` = **3.00 / 10.00** (zero-inflation 1:1 real-streetview fidelity).

*QA-9 Wave 12 Phase-0 reality-gap audit complete — 2026-12-24.*
