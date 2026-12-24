# Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth Audit
**Slot:** QA-20 · Acceptance Inspector, Division 6 (`GEMINI-N-Accept-6`)
**Beat:** Core Cycling Corridors `17 & 18` — 孝贤大道东 (孝贤广场) / 西支河大桥 (湖陵二路)
**Audit date:** 2026-12-24
**Fence:** zero repo mutation; all artifacts under `/tmp/yutai-real-streetview-gt/`

---

## Target 1 — `corridor_17`

### Metadata Header
| Field | Value |
|---|---|
| `targetId` | `corridor_17` |
| Corridor / road name | 孝贤大道 东 (anchor: 孝贤大道 centerline z=-20 near 孝贤广场, looking EAST toward 孝贤广场/孝贤阁) |
| GT PNG path | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_17.png` (1280×720) |
| Paired 3D PNG path | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/03_xiaoxian_plaza_hero.png` (paired at 65.02 m — **aerial plaza hero, not a ground-level matched camera**) |
| `sid` | `0901630012210706175349008HM` |
| `captureDate` | `20210706` (timeline: `202107`, `201603`) |
| `zoomLevel` | `4` (z4, 8×4 tiles, pano 4096×2048) |
| `stationDistM` | `9.95` |
| `stationRoadName` | 孝贤大道 |
| `yawDeg / pitchDeg / fovDeg` | `-90.0 / 4.0 / 72.0` (bearing 090°) |
| `freshnessViolation` | `false` |
| `epochPolicy` | `nearest_2021_within_120m` (no fallback) |
| Render stats | meanLum 163.45, nonBlackFrac 0.9999, nonWhiteFrac 0.8528 |

### Real Baidu Streetview Inventory (2021-07, overcast summer)
**Concrete signs & Chinese text**
- Foreground/signage legibility is limited at source resolution, but visible/confirmable elements:
  - Vertical **blue sign board** with white characters at the plaza gate axis (likely 广场 entrance/parking notice; glyphs not resolvable at z4).
  - Row of **white stone steles / stone barriers with red Chinese characters** lining the plaza road edge (typical 24-char / 文明宣传 stele row) — a red-text carved stone signage rhythm, not a blank fence.
  - Large **red banner / billboard panel with pink-white script** at right (promotional billboard, text unreadable).
  - **Blue notice board / poster wall** left of the plaza gate (red-white civic poster).
  - **No legible commercial shop shingle** faces the camera here — the view is a civic plaza/road frontage, not a shop row. Do **not** invent shops at this checkpoint.
- Landmark clearly labelled by identity (not text): **孝贤阁** — tall 3-tier pagoda-style pavilion tower on the plaza axis.

**Buildings, massing, roof, setback**
- **孝贤阁**: clearly a **3-tier (三重檐) stacked pavilion tower**, dark grey-blue tile roofs with upturned eaves, white/red-brown walls, bracketed galleries between tiers, topped by a finial. It rises well above the tree line — reads ~28–34 m tall and is the dominant vertical silhouette.
- Directly in front of the tower on the plaza axis: a **large dark rockery / rock-sculpture mound** (black-grey) at the plaza entrance court.
- **Left of plaza gate**: small **green/blue glass security kiosk (岗亭)** with **white picket fencing**, a gate-post structure, a **tall flagpole with red flag**, a **red lantern globe** on a pole, a long **poster/billboard wall**, and a curved **trimmed hedge planter island** bounding an access lane; white cars parked behind the hedge.
- **Right background**: behind trees, a low **grey-tile pitched-roof traditional hall** (single-storey, 歇山-style roof line) and a small distant spire; a tall **white lattice communication mast** far right + a pale mast/flagpole mid-right.
- **No mid-rise apartment towers** dominate the frame behind the plaza — the sky above the plaza is open and hazy; the apartment ring is out of frame/behind the trees.
- Setback: plaza forecourt is set back ~25–35 m from the roadway across a paved apron and the stele/bollard line.

**Road cross-section**
- Wide multi-lane arterial asphalt (**~3–4 lanes per direction** in frame), dark grey asphalt with **white dashed lane dividers** and white edge line.
- **Foreground immediate bottom**: a **red-brown metal 机非隔离护栏** (motor/non-motor separation fence, square posts with caps, horizontal + vertical pickets) — the camera stands on the non-motor side, looking over the rail. This is a signature street element.
- Wide intersection/entry break in the middle; **zebra crosswalk stripes** visible at right leading across the right arm; no lane-direction arrows visible in frame; no bike-lane painted icons discernible.
- **门前硬化**: plaza entrance apron is **reddish-pink brick/tile paving** (hardened, worn) transitioning into grey stone slab paving — **NOT lawn**. A narrow strip of kerb/planting bed sits along the road edge.

**Street trees, whitewash, props**
- Dense **mature broadleaf street trees** (lush summer crowns, dark green), trimmed hedges.
- **行道树树干涂白**: the plaza-front tree row at the entrance court clearly shows **white-painted lower trunks** (white wash band) — visible as a row of white bases under the canopies.
- Ornamental **bronze/copper-toned multi-globe streetlight** (Chinese 中华灯-style: tall fluted pole, cluster of 6–7 white globes on curved arms) at left foreground, and matching lamps distant right-of-center.
- **Vehicles / props**: a **cluster of ~10+ pink/red-canopy electric trikes & scooters parked** at right; 3 **scooter riders** crossing the entry (incl. a blue-shirt rider on a teal scooter); a **yellow shared bicycle** mid-frame; a **blue-grey sedan** entering far right; white car parked left; pedestrians at the plaza edge.
- Sky: flat **overcast white-grey haze**, daylight shadowless.

### Brutal 3D vs Real-Photo Reality Gaps (`03_xiaoxian_plaza_hero.png`)
1. **Camera/pairing mismatch**: The paired 3D shot is an **aerial plaza hero** (viewing the plaza interior from ~60–80 m up, HUD 湖陵二路·向东) 65 m from the target anchor. There is **no ground-level 3D render matching this checkpoint's street-level 72° FOV eastward view**. As a 1:1 test of the corridor checkpoint, the 3D audit coverage fails here.
2. **孝贤阁 massing is wrong**: 3D shows a **single-storey, squat octagonal pavilion** with one broad dark roof + skirt eaves, gold "孝贤阁" plaque, red columns, stone balustrade. Real is a **3-tier triple-eave tower** far taller and slimmer. Silhouette ratio is off by ~2–3×. No rockery mound in front in the 3D (instead a bronze ding cauldron on a pedestal — unverified against real frame).
3. **Road cross-section entirely absent from the paired 3D**: no 孝贤大道 asphalt carriageway, no dashed lane lines, no **red-brown 机非隔离护栏**, no zebra crossing, no brick plaza apron, no hedge planter island, no kiosk/picket fence, no stele row, no red-white bollards.
4. **Invented / over-presented elements**: the 3D shows a ring of **6–11-storey beige/pink/white apartment blocks** immediately behind the plaza (not in real frame), huge **flat green lawns** wrapping the plaza (real has paving + hedges, no big lawn at this frontage), long colonnaded arcades labelled 慈孝博物馆/孝贤… (not visible in real frame), black circular floor medallions, playground timber frames.
5. **Street-life vacuum**: zero vehicles, zero e-trikes, zero shared bikes, zero scooter riders, zero parked pink/red trike cluster; static low-poly people only. Real photo has a full Yutai street life layer.
6. **Trees & whitewash**: 3D trees are sparse stylized lollipop/conifer clumps on lawns; real is dense mature broadleaf canopy with **whitewashed trunk row** at the plaza edge; 3D has no trunk whitewash.
7. **Lighting/sky**: 3D is saturated blue sky + painted clouds + hard shadows; real is flat overcast white haze, soft shadowless light, lower saturation, real asphalt/stone wear and grime.
8. **Street furniture**: 3D white simple globe lamps vs real bronze **中华灯 multi-globe ornate** lamps; no lattice comm mast; no flagpole/lanterns.

### 1:1 Real-Streetview Fidelity Score: **3.2 / 10**
(Recognizable plaza + pavilion identity, but wrong tower massing, wrong camera, missing entire road cross-section, missing guardrail/apron/vehicles/whitewash, invented backdrop towers and lawns. Do not inflate.)

### Top 3 Actionable Wave 12 Fixes
1. **Div-3 (buildings/setbacks/landmarks)** — Rebuild **孝贤阁** as a **3-tier triple-eave tower** (~30 m, dark grey-blue tiles, white walls, red-brown columns, open galleries per tier, finial), add the **dark rockery mound** on the plaza axis, and remove the invented close ring of mid-rise apartment blocks from the foreground backdrop of the plaza.
2. **Div-2 (road cross-section)** — Add the real 孝贤大道 cross-section at this checkpoint: multi-lane asphalt with white dashed lane lines, **red-brown metal 机非隔离护栏** on the camera (non-motor) edge, zebra crossing at the right arm, **red-pink brick hardened plaza apron** (not lawn), kerb, curved hedge planter island, stele row + red/white bollard line + blue gate sign.
3. **Div-4 (trees/props/vehicles)** — Add **whitewashed-trunk** broadleaf tree row at the plaza edge, dense mature canopies, the bronze **中华灯 multi-globe** lamps, white lattice comm mast, kiosk + white picket fence + flagpole/red lantern, and the Yutai vehicle layer: **pink/red-canopy e-trike cluster parked right**, scooter riders, yellow shared bike, blue-grey sedan.
   *(Secondary Div-5: overcast hazy lighting/desaturation; ground wear. Div-1: atlas for stele/poster/banner text planes.)*

---

## Target 2 — `corridor_18`

### Metadata Header
| Field | Value |
|---|---|
| `targetId` | `corridor_18` |
| Corridor / road name | 西支河大桥 / 湖陵二路（西支河大桥） (landmark `huling2_xizhi_bridge`, 14.61, 197.47, looking south along bridge-deck tangent) |
| GT PNG path | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_18.png` (1280×720) |
| Paired 3D PNG path | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/15_aerial_bridge_river.png` (paired at 1.61 m — **aerial hero, not a street-level deck camera**) |
| `sid` | `09016300011603291301027595H` |
| `captureDate` | `20160329` (timeline: `201603`, sole epoch) |
| `zoomLevel` | `4` (z4, 8×4 tiles, pano 4096×2048) |
| `stationDistM` | `2.42` |
| `stationRoadName` | 孝贤大道 *(metadata quirk: station road tagged 孝贤大道 while target road is 湖陵二路；见备注)* |
| `yawDeg / pitchDeg / fovDeg` | `-178.625 / 4.0 / 72.0` (bearing 178.6°) |
| `freshnessViolation` | `false` |
| `epochPolicy` | `nearest_any_epoch_2016_sole_zone` (no fallback) |
| Render stats | meanLum 182.42, nonBlackFrac 0.9999, nonWhiteFrac 0.7627 |

### Real Baidu Streetview Inventory (2016-03-29, late-winter/early-spring, bright haze)
**Concrete signs & Chinese text**
- Left-bank shop band clear text: **「洋月大棚」** (yellow text on dark-blue fascia; appears twice along the shed row — agricultural greenhouse-materials shop).
- Right foreground blue enclosed microcar door branding: **「金博」** (white/coloured characters) + **「KBA」** badge (lower rocker); second blue microcar has **cartoon decals** on the door.
- Distant roadside signs along the road corridor: tall vertical **blue/red advertising tower sign** (center-distance), mixed red/blue/yellow shop signboards receding south (glyphs below resolvable threshold at z4).
- Construction signage: **red-brown board with red/white characters** on the left bank garden edge (likely 西支河 project sign, partially unreadable), blue construction hoardings with white text panels on both banks.
- NO generic modern mall/chain signs; the frontage is rural-mixed low commercial + residential.

**Buildings, massing, roofs, setback**
- **Right side**: long row of **6-storey red-brick residential blocks with white/pale top floor + white parapet band** (典型 2000s 住宅), rooftop tanks/parapet signage; in front of them a **yellow 1–2 storey shop** with red signage, a yellow **excavator** on the right bank earthworks, a white prefab site hut, blue hoarding, grey brick retaining wall.
- **Left side**: **single-storey rural grey-tile pitched-roof houses (灰瓦坡屋顶)** and some 2-storey white/grey render houses, low shed shops (洋月大棚) — modest rural village scale (3–7 m eaves).
- **Far distance center**: a **slender tall tower with a blue/red vertical ad panel** and, to the upper-left, **two twin white/blue-striped high-rise towers** (slim, ~20+ storeys, under construction look) rising above the low roofs.
- **No dense high-rise slab cluster** crowds the bridge ends; sky is open and wide.
- Setback: houses sit directly behind narrow bank strips / hoardings; no plazas.

**Road cross-section (bridge deck)**
- **2-lane flat bridge deck** (~7–9 m carriageway), **light beige-grey aged concrete/asphalt**, heavy wear and patching, **single worn white dashed centre line**, **NO double-yellow**, **NO lane edge markings, NO bike-lane icons, NO 机非隔离护栏**, no zebra/traffic lights at either bridge end.
- Both sides: **raised concrete sidewalks** (brick/stone paved, kerbed) bounded by **stone/concrete bridge balustrades — square concrete posts with caps + pale wood-tone/tan horizontal rail panels** (not metal).
- **White double-globe lamp posts** along the bridge sidewalk (visible left mid-ground).
- The road continues **straight south** into a mixed 2–5-storey shop street (no crossroad at the bridge end); gentle/flat profile (**no 4.9% grade** — HUD claims 上坡 +4.9% is wrong).

**2016 construction context & river**
- The **西支河 corridor is an earthwork/renovation site in 2016**: exposed brown earth/gravel banks, excavation, dirt tracks, **blue metal construction hoarding (围挡)** along both banks, **many small colourful flags (粉/绿/黄/红旗)** strung along the hoardings/poles, a **yellow excavator** digging right bank, pipe/concrete piles, left-bank young garden/saplings with small white globe lamps and a low sign wall. River bed appears low/turbid/excavated — not a landscaped canal promenade.

**Street trees, poles, vehicles & props**
- **Late-winter/early-spring trees**: mostly bare or just-budding gray-brown crowns on the left bank, sparse young saplings, a few early green bushes — **no lush full canopies, no whitewashed trunk row visible in this frame** (a few saplings only).
- **Overhead utility network**: **concrete utility poles with multiple sagging power/telecom wires crossing the sky** on both sides — very prominent and characteristic.
- **Vehicles**: **white van** approaching at center (Jinbei/Foton-style minibus, blue plate), **two blue enclosed electric microcars/e-trikes (金博 / KBA)** right foreground (with roof rails), a **cyclist in red/white rain cape**, a **scooter rider**, a **woman walking with shopping bags**, a **worker in green vest** on left, distant pedestrians/traffic down the road.
- Sky: bright white-grey overcast haze.

### Brutal 3D vs Real-Photo Reality Gaps (`15_aerial_bridge_river.png`)
1. **Camera/pairing mismatch**: paired 3D shot is a ~120–150 m **aerial hero** (HUD 西支河大桥·向南), 1.61 m in plan but nowhere near the street-level deck view (72° FOV, eye-height 2.3 m). No deck-level 3D render exists to test this checkpoint 1:1.
2. **Bridge geometry totally rewritten**: 3D shows a wide **4-lane highway bridge** with **double-yellow centre line + dashed white lanes + yellow edge lines**, **full signalised crossroads + zebra crossings at BOTH bridge ends**, generic thin railings, and HUD **上坡 +4.9%**. Real 2016 bridge is a **flat 2-lane beige deck with a single faded white dashed centre line**, stone/concrete **tan balustrades**, white double-globe lamps, and **no crossroads/zebra at bridge ends** — the road runs straight into shops. Grade claim is false.
3. **Epoch/context wrong (2016 site vs finished park)**: 3D shows a **clean turquoise landscaped canal** with paved promenades, bright green lawn terraces, neat lollipop trees and a red-blue pavilion — completely missing the real **2016 construction state**: exposed earth riverbed/banks, **blue hoarding**, **colourful flag strings**, **yellow excavator**, site hut, concrete pipes.
4. **Building stock wrong**: 3D crams a wall of **brown/tan 20–25-storey slab towers** behind the bridge (real has **6-storey red-brick + white-top-floor residential row** on the right and **grey-tile pitched-roof village houses** on the left, with only two slim distant towers + a slim blue/red ad tower far away). 3D's left low-rise grid and right box towers are generic/invented; no **洋月大棚** shed band, no yellow shop, no red-brick/white-parapet facade language.
5. **Street-level detail absent**: no **white van**, no **blue 金博/KBA enclosed e-microcars**, no cyclist in red rain cape, no woman with bags, no scooter, no worker in green vest; no **concrete utility poles + sagging overhead wires** (3D sky is clean); no double-globe white lamps; no flags/hoarding; no dirt patches or deck wear.
6. **Vegetation**: 3D uses dense round green lollipop trees on lawns; real is bare/sparse early-spring saplings + grey-brown crowns, mud/dirt banks.
7. **Water & lighting**: 3D saturated turquoise shimmering canal under sunny blue sky with hard shadows; real is bright hazy overcast, turbid/earthwork river, muted palette.
8. **Metadata caveat**: `stationRoadName` is tagged 孝贤大道 in the probe metadata for this 湖陵二路（西支河大桥）target — flag to Div-2/Div-5 audit tooling (POI/road tag mismatch), does not affect the image or score.

### 1:1 Real-Streetview Fidelity Score: **2.4 / 10**
(Bridge-over-canal topology is the only real overlap; road cross-section, bridge furniture, building stock, epoch state, trees, vehicles, poles/wires and lighting are all materially wrong. Honestly low.)

### Top 3 Actionable Wave 12 Fixes
1. **Div-2 (road cross-section)** — Rebuild the bridge to the real 2016 spec: **flat 2-lane light beige-grey deck**, single worn white dashed centre line, **no double yellow / no edge lines / no bike-lane paint / no 机非护栏**, raised kerbed sidewalks with **square-post + tan wood-tone balustrade**, **white double-globe lamps**; **remove the signalised crossroads/zebra at both bridge ends** and flatten the deck (remove +4.9% grade HUD).
2. **Div-3 + Div-1 (buildings/landmarks/facades)** — Replace the invented brown high-rise wall with the real 2016 context: **right = 6-storey red-brick row with white top floor & parapet + yellow low shop**; **left = single-storey grey-tile pitched-roof houses + 「洋月大棚」 shed band**; far center = slim blue/red ad tower + twin slim striped towers; add 2016 construction layer: **blue hoarding, colour strings of flags, exposed earth riverbed/banks, yellow excavator, site hut, concrete pipes**, retaining wall. Correct water to turbid/earthwork river for 2016 epoch.
3. **Div-4 (trees/props/vehicles)** — Add the Yutai traffic/prop choreography: **white van center**, **two blue enclosed e-microcars with 金博 / KBA door branding** right foreground, cyclist in red rain cape, woman with shopping bags, scooter, worker in green vest; **concrete utility poles + sagging overhead wires** on both sides; early-spring bare/sparse saplings (not lush lollipops); white double-globe lamp posts; flag poles and hoarding banners.
   *(Secondary Div-5: overcast hazy lighting/palette, muted water color, bridge deck wear. Div-2/Div-5 tooling: fix `stationRoadName=孝贤大道` POI tag for this bridge target.)*

---

## Slot 20 Summary
| Target | sid | captureDate | zoom | stationDistM | freshnessViolation | Fidelity Score |
|---|---|---|---|---|---|---|
| `corridor_17` (孝贤大道 东) | `0901630012210706175349008HM` | `20210706` | 4 | 9.95 | false | **3.2 / 10** |
| `corridor_18` (西支河大桥) | `09016300011603291301027595H` | `20160329` | 4 | 2.42 | false | **2.4 / 10** |

**Cross-cutting audit note:** both paired `nearestAuditShotPng` files are aerial "hero" shots, not ground-level matched-camera renders, so existing audit shots cannot validate street-level 1:1 fidelity for either corridor. Recommend Div-5 add street-level checkpoint renders at the exact GT camera (yaw/pitch/FOV) for Wave 12 re-checks.
