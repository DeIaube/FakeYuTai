# Wave 12 Real-Streetview 1:1 Gap Report — Slot 19 (QA-19, Division 6)

**Inspector:** QA-19 (`GEMINI-N-Accept-6`)
**Date:** 2026-12-24
**Targets:** `corridor_15`, `corridor_16` (Core Cycling Corridors)
**Method:** Visual side-by-side inspection of real Baidu Streetview perspective PNG (repo cache z4, 4096×2048 source) vs paired nearest 3D audit-shot PNG. Zero repo mutations; all outputs under `/tmp/yutai-real-streetview-gt/`.

---

## Executive Summary

| Target | Corridor | GT SID | Capture | Zoom | stationDistM | 1280×720 | freshViolation | Paired 3D shot (dist) | **1:1 Fidelity Score** |
|---|---|---|---|---|---|---|---|---|---|
| `corridor_15` | 湖凌三路 南 (湖陵三路) | `0901630012210705140025557HM` | 2021-07-05 | z4 (8×4) | 4.26 m | ✅ | `false` | `02_spawn_third_person.png` (484.41 m) | **2.50 / 10.00** |
| `corridor_16` | 孝贤大道 西 | `0901630012210706175349008HM` | 2021-07-06 | z4 (8×4) | 9.95 m | ✅ | `false` | `03_xiaoxian_plaza_hero.png` (65.02 m) | **2.20 / 10.00** |

**Cross-cutting pipeline finding:** Neither corridor has a true 1:1 paired 3D audit shot. `corridor_15`'s nearest audit shot is 484.41 m away on a *different road* (湖陵二路 spawn, 湖陵二路×孝贤广场 area), and `corridor_16`'s nearest is 65.02 m away from an elevated alternative viewpoint looking the opposite direction (east into 孝贤广场 vs checkpoint looking west across 孝贤大道). The 3D fidelity scores below therefore reflect both (a) genuine scene/asset mismatches visible in the closest 3D render and (b) a hard audit-coverage gap: no street-level 3D screenshot exists for either corridor checkpoint. Wave 12 needs dedicated street-level audit shots at both checkpoints before these corridors can even be scored fairly.

---

## Target 1 — `corridor_15` · 湖凌三路 南 / 湖陵三路 南

### Metadata Header
- **targetId:** `corridor_15` (category `corridor_checkpoint`)
- **Corridor / road name:** 湖凌三路 南 (display); IR anchor note: `rd_0002 (湖陵三路)` — **note:** metadata itself mixes 湖凌 vs 湖陵 spelling; real Yutai road is 湖陵三路. Normalize naming in Wave 12.
- **GT PNG:** `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_15.png` (1280×720, meanLum 116.52, nonBlack 0.9926)
- **Paired 3D PNG:** `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/02_spawn_third_person.png` — **nearestAuditShotDistM 484.41 m (wrong corridor/location)**
- **sid:** `0901630012210705140025557HM` (timeline: 202107 / 201603; 2016 sid `09016300011603291217426155H`)
- **captureDate:** `20210705`
- **zoomLevel:** `4` (z4, 8×4 tile grid, pano 4096×2048, source `repo_cache_z4`, no zoom fallback)
- **stationDistM:** `4.26`
- **worldX / worldZ:** `-502.994, -20.0`; **camera pose:** yaw `-175.293°`, pitch `+4.0°`, fov `72.0°`, bearing `175.293°` (looking south along road tangent)
- **freshnessViolation:** `false` (epoch policy `nearest_2021_within_120m`)

### Real Baidu Streetview Inventory (2021-07-05, midday, hazy blue sky)

**Viewpoint:** Baidu capture vehicle traveling south on 湖陵三路; blue vehicle hood with a cream/yellow fixture occupies bottom-center foreground. Street-level, ~2.3 m camera height.

**Concrete shop / institution signs & Chinese text visible:**
- **Left, dominant:** blue storefront fascia with bold white Chinese/Latin lettering **「Milan 米兰 壁纸·墙布·窗帘」** (Milan Wallpaper / Wall Cloth / Curtains). Blue door frames and glass shopfront, white steps, two potted plants flanking the door, wall-mounted AC outdoor units.
- **Left of Milan:** a free-standing vertical blue/white lightbox sign (vertical Chinese characters, partially legible — reads like a lottery/insurance-style vertical board, e.g. 中国…; not confidently legible).
- **Down the left row:** red-sign shopfronts (one red fascia with white Chinese characters, plus a red-canopy shop), dark-sign small retail, a parked red enclosed electric trike and a dark van/box vehicle at the curb.
- **Right corner building:** four-story white-tile corner building with **vertical red characters running down the corner**, reading like **「迎…宾馆」** (Yingbin/Yingchun Hotel — 2nd/3rd characters partially blurred at 1280 px; likely 「迎宾宾馆」; treat as a real local hotel sign that must exist in 3D).
- **Right ground floor:** dark fascia shop signs (convenience/market style, white text partly legible), a white signboard with Latin lettering partially visible, and a **white/green wall slogan board** reading **「携手…文明城市」** (civilized-city campaign banner, e.g. 携手共建文明城市).
- **Right guardrail banner:** green banner with white Chinese text on the white motor/non-motor fence reading **「三城同创 马上办」** (or 马上就办) with a smaller line beneath — a signature Yutai civic campaign banner.
- **Other:** small blue rectangular roadside sign on a pole (parking/bus-style), white painted parking bay lines on the left asphalt foreground with bay marking, drain grate, round manhole cover in the travel lane.

**Buildings / facades:**
- Left: 2-story white/grey-tile building hosting Milan on the ground floor; behind/next are 3–5 story white/grey-tiled residential-commercial blocks with flat roofs, grid windows, balconies with white railings, scattered AC units and enclosed balconies.
- Right: 4-story white ceramic-tile building, flat roof, regular grid of dark-framed windows, red vertical hotel characters on the corner; ground floor occupied by small shops; brown/timber-look cladding at the right-edge corner base.
- Setback: buildings sit close to the road (~4–8 m from curb), fronted by a **hardened concrete/tile shopfront apron** with street trees and parked vehicles — no lawn strips.
- Roof forms: flat roofs throughout, low parapets.

**Landmark / silhouette:** no bridge/civic landmark in frame; skyline is low-rise (2–5 story) local commercial/residential, hazy horizon, a far construction crane/tall element barely visible at the vanishing point. Overhead low-voltage utility/power lines cross the sky diagonally from upper left.

**Road cross-section:**
- Narrow two-way urban commercial street; **no double-yellow center line** — lane separation is white (dashed/solid white lines), asphalt grey with patching.
- Right side: **white metal 机非隔离护栏 (motor/non-motor guardrail)** with vertical pickets, ornamental posts/ball caps, running along the right edge of the motor lane, carrying the green 「三城同创」banner; behind it a non-motor lane / parking strip with parallel-parked cars (white sedan, silver MPV, white box truck).
- Left side: marked on-street parking bay painted on asphalt; sidewalk of grey concrete/tile with red-brick accent near shops.
- No painted bike-lane icons/arrows visible in this frame; no zebra crossing in view.
- Hardened shopfront aprons (门前硬化) on both sides — concrete/tile, not lawn, not grass strip.

**Street trees & props:**
- Both sides lined with mature broadleaf street trees (plane/法桐 type, mottled dark bark; canopies arch ~8–12 m high, spaced roughly 8–12 m), giving dense shade over the sidewalk and part of the road. **Trunks read dark natural bark in this 2021-07 photo — no whitewash paint visible on the nearest left trunk** (do not over-index on 涂白 here; it is not evidenced in this frame).
- Traffic: two women/riders on e-scooters/e-bikes in the center travel lane traveling with the camera; one cyclist ahead; a scooter crossing ahead; parked cars/truck; **red enclosed electric trike (电瓶三轮篷车)** parked left at the shops; no city bus visible in frame; no decorative streetlights — plain poles/signs; overhead utility wires.

### Brutal 3D vs Real-Photo Reality Gaps (`corridor_15`)
The paired 3D render (`02_spawn_third_person.png`) is **not the same place** (484 m away) and shows a fundamentally different kind of road:
1. **Wrong corridor & wrong road type:** 3D shows 湖陵二路 spawn: a wide multi-lane boulevard with a **double-yellow center line**, two-way 6-lane asphalt, a plaza/park with 孝贤阁 pavilion on the left — versus real 湖陵三路: a narrow two-way commercial street with white lane lines and **no yellow center line**, no plaza, no pavilion.
2. **Missing 机非隔离护栏 + banner:** real road has the white metal guardrail with the green 「三城同创 马上办」 banner along the right; 3D shows a guardrail on the *left* edging a park (wrong side, wrong context), and no banners.
3. **Shopfronts / signage completely absent:** no 「Milan 米兰 壁纸·墙布·窗帘」, no vertical red 「迎…宾馆」hotel sign, no 「携手…文明城市」banner, no red-fascia shops — 3D shows generic modern beige/white mid-rise blocks with plain podiums and one parked car; zero real Yutai shop identity.
4. **Buildings wrong scale/material:** real buildings are 2–5 story white ceramic-tile local blocks right at the curb; 3D buildings are taller generic urban blocks set far back behind a wide grey-tiled plaza sidewalk with yellow tactile paving strip — real street has no tactile-strip boulevard sidewalk or green lawn setbacks.
5. **Aprons wrong:** real has hardened concrete/tile shopfront aprons packed with trees, potted plants, parked cars, trikes; 3D shows a park lawn/hedge and plaza paving, no concrete apron.
6. **Tree canopy/trunks wrong:** 3D has sparse generic cartoon trees, trunks dark/plain and thin; real has dense plane-tree canopy tunnel and mature dark trunks; 3D sidewalk features no street-tree pits matching real spacing; no whitewashed trunks anywhere (also not evidenced in the real frame, so 3D need not add whitewash here, but must add massed canopy + dense spacing).
7. **Vehicles absent:** no e-scooter riders ahead in lane, no 电瓶三轮篷车, no parked white truck/MPV row, no cyclist in same lane; 3D shows only the hero cyclist and BGM HUD.
8. **Road markings/furniture:** missing left-side painted parking bays with bay marks, manhole covers, drain grates, overhead utility wires, blue roadside sign; 3D has boulevard crosswalk-style white lane dashes and yellow tactile strip instead.
9. **Sky/lighting/HUD:** real is hazy midday high-sun with washed sky and power lines; 3D is clean saturated blue sky; HUD/minimap overlay (湖陵二路·向南, 0 km/h) is expected UI, not a scene error, but minimap labels 湖陵二路 at the spawn rather than 湖陵三路 because the sampled shot is at spawn.

### 1:1 Real-Streetview Fidelity Score
**2.50 / 10.00** — generic Chinese streetscape framing only; location, road cross-section, architecture, signage, guardrail, aprons, trees, and vehicles are all mismatched. Pairing distance (484 m) makes a strict 1:1 audit impossible, but the visible 3D content itself would score no higher even at the right location.

### Top 3 Actionable Wave 12 Fixes (`corridor_15`)
1. **Div-1 (real facades/atlases):** add real 湖陵三路 south shopfront facade atlas: 「Milan 米兰 壁纸·墙布·窗帘」blue fascia, red-fascia neighbor shops, vertical 「迎…宾馆」corner sign, 「携手…文明城市」wall board, dark convenience-store fascias; ensure 2–5 story white/grey ceramic-tile grids with flat roofs and AC units at 4–8 m curb setback.
2. **Div-2 (road cross-section/aprons):** rebuild 湖陵三路 south as narrow two-way commercial street: white lane lines only (remove double-yellow), right-side white 机非隔离护栏 with green 「三城同创 马上办」banner, left painted parking bays, hardened concrete/tile shop aprons both sides, manholes/drains, overhead utility wires.
3. **Div-4 (trees/vehicles/props):** dense mature plane-tree canopy both sides (8–12 m spacing, dark bark — no whitewash needed per real photo), add e-scooter riders, cyclist, red 电瓶三轮篷车, parked white box truck/MPV row, blue roadside sign. **Plus audit pipeline fix (Div-5/HUD or QA harness):** capture a street-level 3D audit shot at `corridor_15` checkpoint (-502.994, -20.0, yaw -175.293°, fov 72°) instead of pairing to the 484 m-distant spawn shot.

---

## Target 2 — `corridor_16` · 孝贤大道 西

### Metadata Header
- **targetId:** `corridor_16` (category `corridor_checkpoint`)
- **Corridor / road name:** 孝贤大道 西 (roadName 孝贤大道)
- **GT PNG:** `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_16.png` (1280×720, meanLum 111.98, nonBlack 0.9968, nonWhite 0.8829)
- **Paired 3D PNG:** `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/03_xiaoxian_plaza_hero.png` — **nearestAuditShotDistM 65.02 m, elevated alternative viewpoint looking east**
- **sid:** `0901630012210706175349008HM` (timeline: 202107 / 201603; 2016 sid `09016300011603291117469355H`)
- **captureDate:** `20210706`
- **zoomLevel:** `4` (z4, 8×4, pano 4096×2048, `repo_cache_z4`, no fallback)
- **stationDistM:** `9.95`
- **worldX / worldZ:** `-13.108, -20.0`; **camera pose:** yaw `90.0°`, pitch `+4.0°`, fov `72.0°`, bearing `270°` (looking west across 孝贤大道)
- **freshnessViolation:** `false`

### Real Baidu Streetview Inventory (2021-07-06, bright overcast/hazy white sky)

**Viewpoint:** Station on 孝贤大道 (9.95 m from checkpoint anchor), looking west across the avenue. The real photo shows the **far (west) side of the road**: a long red-framed bus shelter against dense trees and a dark-green construction hoarding. Foreground is wide empty asphalt.

**Concrete shop / institution signs & Chinese text visible:**
- **Red-framed bus shelter** with three large lightbox ad panels, white benches under each:
  - Left panel: China Mobile blue ad — **「5G选移动 智享全千兆」**.
  - Center panel: **「5G选移动 好网好实惠」** with 5G/network graphic.
  - Right panel: **「5G选移动 智享全千兆」**.
  - Right-end separate vertical lightbox: blue/white China Mobile ad with a person photo and small white text (partially legible, 5G/智慧家庭-style copy).
- **Red slogan ribbons across the shelter top beam** in small white Chinese text — civic campaign slogans about civilized/healthy city co-construction; individual characters too small to transcribe reliably at 1280 px (e.g. 人人参与… / 全民共建… patterns), visible as red strips with white text.
- Left-edge kiosk/board: dark red/black street furniture with a green panel (bus stop information / notice board), text not legible.
- Behind shelter: **dark green hoarding/围挡** with a round white emblem/logo and small white text (likely project name) — construction-site enclosure; not a shop.
- No actual retail shop signs in frame.

**Buildings / facades:**
- No buildings visible in this frame — the background is completely screened by **dense mature trees** (large bright-green broadleaf canopies, tall, layered, filling the upper half of the image) and the dark-green site hoarding (~2.5–3 m tall).
- Right edge: white wall/pillar of an entrance or gate structure and a trimmed bright-green hedge (~1.2 m), with a white sedan parked behind the hedge.
- Setback: bus shelter sits on a red-brick paved stop island at the curb; behind it hoarding + trees.

**Landmark / silhouette:**
- No 孝贤阁, no plaza, no bronze bell, no decorative lanterns visible in this frame — the real ground-level view west is screened by trees/hoarding. (孝贤广场 and 孝贤阁 are east of the avenue, behind the camera.) Landmark silhouette = utility pole with double-arm streetlamp and crossarms standing above the bus shelter, power lines, treetops against overcast white sky.

**Road cross-section:**
- Wide multi-lane asphalt avenue in foreground, running across the frame (camera looks perpendicular to traffic direction): visible white dashed lane lines at two depths and a wide lane span; no yellow double line visible within crop; no 机非隔离护栏 visible in this view; no green bike-lane paint/icons visible.
- Far side curb + red-brick paved bus-stop island (typical Chinese 公交站台), white benches; no cement apron shops because it is a park/construction frontage.
- Foreground vignette: dark curb/vehicle edge at bottom corners.

**Street trees & props:**
- Very dense tall canopy trees (likely 法桐/国槐/白蜡 mix; bright summer green) behind and above the shelter; trunks are hidden by the hoarding/shelter — **no whitewashed trunks visible in this frame**.
- Props: red-framed bus shelter with 3 China Mobile 5G lightbox panels + 1 vertical lightbox, three white benches, utility/lamp pole with two cobra-head arms, crossarms and wires, dark waste bin at right of shelter, bright-green trimmed hedge, white sedan, white wall/pillar at far right, another stop kiosk at far left.
- No e-trikes, no buses, no riders in this frame; traffic is absent except parked white sedan.

### Brutal 3D vs Real-Photo Reality Gaps (`corridor_16`)
The paired 3D render (`03_xiaoxian_plaza_hero.png`) is an elevated "hero" aerial of 孝贤广场 looking east — content is almost disjoint from the real west-facing street-level view:
1. **No bus shelter at all:** real frame is anchored by a distinctive red-framed bus shelter with three China Mobile 「5G选移动」 lightbox ads, benches, top slogan ribbons and a side vertical lightbox; 3D has zero bus stop / transit furniture anywhere in the plaza scene (missing public-transit prop bank entirely).
2. **No construction hoarding / tree screen:** real west frontage is dark-green hoarding (circular white emblem) + dense tall trees; 3D shows open ornamental plaza with pavilion 「孝贤阁」, stone plaza, flowerbeds, bronze bell, lantern lamps — that east-side plaza exists in reality but is **not visible in this west-facing checkpoint view**, so the paired 3D shot cannot verify the checkpoint at all.
3. **No matching road cross-section:** real has wide asphalt lanes with white dashed lines and a red-brick bus stop island; 3D hero shot shows plaza paving and lawn, no road surface, no lane markings, no bus island.
4. **Sky/lighting mismatch:** real is bright overcast white sky (soft flat light); 3D is saturated blue sky with strong directional sun and crisp shadows.
5. **Background skyline wrong for this view:** 3D shows a continuous wall of generic 15–20 story orange/beige high-rise towers behind the plaza; real frame has zero towers — only tree canopy and overcast sky (those towers are not visible from this checkpoint facing west).
6. **Plaza details not evidenced in real frame:** 3D's kiosk row 「孝贤故里」「孝贤文化」, bronze bell, umbrella carts, decorative multi-globe lamps, 孝贤阁 pavilion are all east-side plaza content; no 1:1 correspondence to the west-side photo. (Plausibly real for the plaza itself — out of scope for this checkpoint — but the 3D checkpoint render must show what the real checkpoint shows.)
7. **Tree treatment:** 3D has scattered low ornamental trees/lawn on plaza; real has dense tall layered canopy screening the whole west side; again no whitewashed trunks evidenced in real photo.

### 1:1 Real-Streetview Fidelity Score
**2.20 / 10.00** — zero shared content at the checkpoint view: the real frame is a bus shelter + 5G ads + hoarding + trees across an asphalt avenue; the 3D paired render is an aerial plaza hero shot with pavilion and high-rise skyline. Pairing distance 65 m + opposite-facing elevated view makes the 1:1 audit structurally impossible, and even the plaza render itself cannot stand in for this corridor.

### Top 3 Actionable Wave 12 Fixes (`corridor_16`)
1. **Div-4 (trees/vehicles/props):** add a real 孝贤大道 west-side bus-stop prop set: red-framed bus shelter with 3 China Mobile 「5G选移动 智享全千兆 / 好网好实惠」 lightbox panels + vertical side lightbox, white benches, red top slogan ribbons, dark-green construction hoarding with round white emblem behind it, dense tall canopy tree screen behind the hoarding, utility pole with double-arm streetlamp + crossarms/wires, trimmed hedge, white parked sedan, dark bin, red-brick bus-stop island.
2. **Div-2 (road cross-section/lanes):** build 孝贤大道 west checkpoint road surface as wide asphalt lanes with white dashed lane lines and red-brick bus-stop island/curb; verify no double-yellow in segment or add per IR; remove any lawn/plaza paving where the west frontage is hoarding+trees; keep bike-lane markings per real IR.
3. **Div-3 / audit coverage:** (a) Div-3 — ensure west-side frontage at z≈-20 is hoarding + tree screen, not open plaza lawn, while keeping east-side 孝贤广场/孝贤阁 intact; (b) audit pipeline (Div-5/HUD or QA harness) — generate a street-level 3D audit shot at `corridor_16` checkpoint (-13.108, -20.0, yaw 90°, pitch +4°, fov 72°, eye ~2.3 m) looking west, instead of pairing to the 65 m-distant elevated east-facing plaza hero shot.

---

## Scorecard Notes & Honesty Statement

- Both targets are clean on data quality: 1280×720, `freshnessViolation == false`, z4 (4k pano, no fallback), 2021-07 captures within 10 m (`stationDistM` 4.26 m and 9.95 m), non-black > 0.99, mean luminance 112–117 (no exposure defects).
- Scores are deliberately low and not inflated: 2.50 and 2.20 reflect that the *paired 3D frames* show different locations/road types entirely. Even after accounting for the nearest-shot coverage gap, neither corridor's visible 3D content matches the real Baidu photo's signature elements (Milan 米兰 storefronts, 迎…宾馆 vertical hotel sign, 「三城同创」guardrail banner, red-framed 5G bus shelter, green hoarding, dense canopy).
- **Do not treat these two corridors as "reviewed & passed" in Wave 12** until dedicated street-level 3D checkpoint audit shots exist and the Div-1/2/4 asset gaps above are closed.
