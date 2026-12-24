# QA-6 · Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth Audit (slot 06)

- **Reviewer:** QA-6 (Resident Acceptance Inspector, Division 6 / GEMINI-N-Accept-6)
- **Project:** `/Users/bytedance/project/bike-around-yutai`
- **Targets:** `shot_08` (湖陵二路 × 鱼新一路 · 信号灯路口), `shot_13` (老城民居街巷 · 古亭老街片区)
- **Mode:** Strictly read-only on repo, `dist/`, port 4188. No builds, no browsers. Writes only under `/tmp/yutai-real-streetview-gt/`: `shots/gt_shot_08.png`, `shots/gt_shot_13.png` (from the verified fetcher), `meta/slot-06.json`, `reports/slot-06.md`. Scratch inspection crops at `/tmp/qa-w12-gt-crops/`.
- **Fetcher run:** `.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets shot_08,shot_13 --slot 06` → `2 ok, 0 failed`.
- **Bar:** `bikearoundnyc.com` — real streetview ground truth; **zero grade inflation**; honest 1:1 fidelity, including 2–5 range where the 3D street bears little resemblance to real Yutai.

---

## TARGET 1 · `shot_08` — 湖陵二路 × 鱼新一路 · 信号灯路口

### Metadata Header
| Field | Value |
|---|---|
| `targetId` | `shot_08` (`category: audit_shot`, `kind: ride`) |
| **GT PNG** | `/tmp/yutai-real-streetview-gt/shots/gt_shot_08.png` |
| **3D PNG** | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/08_yuxin1_intersection.png` |
| `sid` | `09016300011603291119169735H` |
| `captureDate` | `20160329` (timeline `['201603']`, sole epoch; `epochPolicy: nearest_any_epoch_2016_sole_zone`; `epochFallback: false`) |
| `freshnessViolation` | **`false`** |
| `zoomLevel` | `4` (`z4`, tileGrid `8x4`, pano 4096×2048, `panoSource: repo_cache_z4`, `zoomFallback: false`) |
| `stationDistM` | `5.48` m (stationWorld 41.95, 624.90; `stationDeviceHeightM: 2.32`, `stationPitchDeg: 1.04`, `stationRollDeg: 0.13`; `stationRoadName: 孝贤大道`; `moveDir/heading: 174.2°`) |
| Camera pose | `worldX 39.96`, `worldZ 630.0`, `yawDeg −175.279`, `pitchDeg 0.0`, `fovDeg 72.0`, cameraHeightM 1.52 |
| GT render stats | 1280×720, meanLum `165.31`, nonBlackFrac `0.9944`, nonWhiteFrac `0.8456` |

### Real Baidu Streetview Inventory (2016-03-29, overcast/hazy late-winter)
**Overall:** a wide, busy, sodium-lit-style county-town commercial junction (~6–8 lanes across incl. non-motor lanes) with 4–8 storey commercial/residential corner blocks covered in signage, dense traffic (especially enclosed e-trikes), and a heavy web of black overhead cables against a washed-out white overcast sky.

**Concrete signs & Chinese text actually visible (left → right):**
- **Rooftop sign, left corner tower (x≈345–460, y≈95–140):** white steel-frame rooftop sign, 4 large dark-red glyphs on white panels — **「鲁鱼投资」** (鲁 / 鱼 / 投 / 资; crop `08l_tower_top`). Below it, a blue-green wave graphic wraps the upper curtain wall.
- **Left corner tower vertical sign (x≈375–405, y≈210–290):** yellow characters on dark cladding — **「新白宫」** (crop `08l_tower_mid`), on a 7–8 storey black/dark-grey panel-clad building with a green glass curtain-wall podium.
- **Left far 3-storey tan block (x≈0–150, y≈200–350):** faded wall lettering **“KTV”**; ground-floor white fascia with red text **「雅迪电动车」** (Yadea e-bike store) plus a second red brand name to its left (crop `08l_shops`).
- **Left mid 4-storey red-brick block (x≈120–260, y≈185–330):** red-brick residential with white window frames/AC units; ground-floor dark fascia with yellow characters (small, blurred) + red LED ticker below.
- **Under 新白宫 podium (x≈320–470, y≈330–370):** long **yellow fascia sign with green characters** (supermarket layout, glyphs blurred/illegible at source res; crop `08_yellow_sign`), green shopfront columns; to its left a dark fascia with yellow glyphs.
- **Right corner building (x≈740–960, y≈170–400):** **「佳客来」** — 5–6 storey tan/beige ceramic-tile block with a **curved (arc) dark-blue reflective-glass corner tower**, red square logo with yellow flame/leaf emblem, **vertical yellow 「佳客来」** (3 large chars; crop `08_vertical_right`). Beige podium band with 4 red chars reading approx **「三联联盟」/「三联集团」** (blurred, first char 三, last 盟-like). Below the band: **giant roasted-chicken / steak food billboard** (~800–905 × 345–395).
- **Right wall posters (x≈930–1280, y≈220–360):** big pink/red banner **「佳客来牛排 邀您共赴盛宴 最后时段火爆招租」** + phone lines; blue poster **「沁园」** (white text + smaller blue/green poster below); second pink/red "招租" poster at right; vertical gold characters near the right edge (x≈1240–1270, y≈210–350, 4 chars — partially legible, likely a second building's vertical sign).
- **Right ground-floor shops along 湖陵二路 (x≈820–1280, y≈325–400):** red/white shop fascias **「TCL」** (white on red), **「SUNNA」** (white on red, plus Chinese suffix), several white-on-red Chinese fascias, a long red promo banner over the roll-up storefronts (crop `08_r_ground_shops`).
- **Mid-distance left, blue billboard (x≈590–625, y≈300–345):** blue hoarding/billboard with white text; mid-distance right (x≈830–900, y≈230–265): white/grey rooftop billboard.
- **Signal heads:** far-side overhead **gantry arm with 4 vertical 3-lens heads showing GREEN** + a round blue/red sign on the arm (x≈600–720, y≈310–335; crop `08_center_road`); a green head at left; **two back-facing dark signal heads** on the right corner mast arm (x≈1050–1125, y≈260–300); one back-facing head on a left pole (x≈215–230, y≈230–255).

**Buildings — story counts / facade colours / materials / roofs / setback:**
- Left corner: **7–8 storeys**, black/dark-grey metal panel cladding over a **green glass curtain-wall** lower section, blue-green wave mural on the upper glazing, flat roof with steel-frame rooftop sign. Zero setback — sits on the back of the sidewalk.
- Left mid: **4 storeys**, red brick, white-framed windows, AC units, flat stepped roof; adjacent tan 3-storey flat roof with faded KTV lettering.
- Right corner: **5–6 storeys**, tan/beige ceramic tile, flat roof, curved blue-glass corner bay, giant podium food billboard. Zero setback to sidewalk, but the corner opens onto a huge concrete apron.
- Right further: 4–6 storey beige/tan tiled blocks continuous along the avenue; left further: 4–6 storey brick/plaster row with red awnings, vertical signs; mid-distance red-brick **stepped-gable** building (x≈460–560, y≈250–365) — distinct saw-tooth parapet silhouette.
- Roof forms: mostly flat parapets, one stepped red-brick gable, rooftop steel sign frame, rooftop telecom mast/antenna (x≈830, y≈80–180).

**Landmark / silhouette details:** the four corner anchors are **新白宫 (black glass + green podium + 「新白宫」)**, **佳客来 (tan tile + curved blue glass + 「佳客来」 + food billboard)**, red-brick 4F residential + KTV tan block, and the red-brick stepped-gable mid-distance block. A tall guyed telecom mast rises above the right corner tower. **No tree silhouettes overhang the junction.**

**Road cross-section:**
- Very wide junction (~6–8 lanes total incl. non-motor edges); **dusty pale grey-beige concrete/asphalt** surface with visible wear.
- **Markings:** wide white zebra crosswalk across 湖陵二路 ahead (mid-frame y≈430–470), white **stop line** in the foreground, **solid white lane-dividing lines** (实线) radiating from the stop line, **white lane arrows** (straight/left-turn paint) on the far side; **no double-yellow centre line in frame** (camera sits in the southbound carriageway; oncoming lanes are off-frame left); **no bike-lane markings / bicycle icons**; no coloured non-motor lane paint.
- **机非隔离护栏 (motor/non-motor guardrail):** **none** across the visible junction — only a **blue corrugated construction hoarding** on the far-left edge (x≈0–60, y≈370–430) and a **row of ~9 short concrete/masonry bollards (墩)** curving along the right corner apron kerb (crops `08_r_apron`, `08_fg_road`).
- **门前硬化水泥坪 (hardened shopfront apron):** massive poured-concrete corner apron on the right — curved kerb, expansion joints, manhole/utility covers, ~9 bollards, leafless shrub. This is the dominant ground element of the right third of the frame.
- Sidewalks: narrow concrete walks squeezed under the shopfronts, partially occupied by parked e-trikes; no planter beds, no benches, no stone ball bollards.

**Street trees & Yutai traffic/props actually present:**
- **Trees:** essentially **treeless at the junction** (captured 29 March, late winter) — only 2–3 **bare leafless saplings** on the right sidewalk in front of 佳客来 (x≈865–880, y≈325–400; x≈1145–1160, y≈345–420). No green canopies, no whitewashed trunks visible at this corner.
- **Vehicles (heavy traffic, ~30+ in frame):** champagne/silver **microvan/MPV directly ahead in the right lane** (五菱/长安-style, blue plate; x≈750–970, y≈395–600); **black VW-Passat-style sedan turning left** in the left foreground (x≈0–240, y≈415–515); **≥5 red enclosed e-trikes (电瓶三轮篷车)** with red cabins/cream canopies; **≥4 blue/teal/grey enclosed cargo trikes**; **yellow taxi**; **pink/red hatchback**; silver VW sedan, black Audi-like sedan, white sedans/MPV; numerous e-bikes and motorcycles with riders; **cyclist in a red jacket on a bicycle crossing the zebra** (x≈610–650, y≈380–425); pedestrians crossing at the left crosswalk.
- **Lighting & poles:** double-arm cobra-head streetlights on grey poles (right corner arm + left), a grey junction box on the right pole, **dense black overhead power/telecom cables** criss-crossing the entire upper frame (top-right to centre-left diagonals + horizontal spans).
- **Camera vehicle:** yellow streetview-car roof strip with “Baidu” logo at bottom centre (x≈480–720, y≈690–720). (Not applicable to the 3D bicycle POV.)

### Brutal 3D vs Real-Photo Reality Gaps (`shot_08`)
1. **All four corner landmarks are wrong.** 3D has generic 3–4 storey beige blocks with fabricated shop fascias (repeated window grids, blank beige gable at `(890–990, 250–360)`, low fire-escape-less boxes). Real corner anchors are **新白宫** (7–8F black panel + green glass podium + blue-green wave + 「新白宫」 vertical + 「鲁鱼投资」 rooftop sign), **佳客来** (5–6F tan tile + curved blue-glass tower + vertical 「佳客来」 + red podium band + giant roast-chicken billboard + 「沁园」 poster +「最后时段火爆招租」banner), the **4F red-brick residential + 3F KTV/「雅迪电动车」** block, and the **red-brick stepped-gable** mid-block. None exist in 3D; none of these names appear in 3D signage.
2. **Tree regime is inverted.** 3D plants dense full-leaf LOD0 avenue trees on all four corners and both sides — huge dark canopies overhang the top-left 20% and top-right 25% of the frame, creating a leafy boulevard. Real junction is **leafless late-winter, effectively treeless** (2–3 bare saplings on the right sidewalk). This alone changes the silhouette and mood of the entire shot.
3. **Traffic density/mix is hollowed out.** Real is a jammed e-trike/MPV crossing (silver MPV ahead, black sedan turning, ≥5 red enclosed e-trikes, blue cargo trikes, yellow taxi, pink hatchback, sedans, e-bikes, red-jacket cyclist, crossing pedestrians). 3D junction is almost empty: only a distant white sedan far right `(1140–1280, 340–400)`, 3 flat blue vans far left `(195–270, 350–375)`, one blue box-cart `(382–480, 380–425)`, and 2 near pedestrians. No MPV ahead, no black sedan, no red enclosed e-trikes, no taxi, no cyclist, no pedestrians on the crosswalk.
4. **Sky/atmosphere & cables.** Real: washed-out **white overcast haze** (meanLum 165.3, nonWhiteFrac 0.8456, flat diffuse light, no cast shadows), dominated by **black overhead cable bundles** and a rooftop telecom mast. 3D: saturated **blue sky with puffy clouds**, hard afternoon sun + crisp tree shadows (shadow 73.3 vs lit road 146.8), and **zero overhead cables**.
5. **Corner furniture/apron is invented.** Real right corner is a **huge bare hardened-concrete apron (门前硬化水泥坪)** with curved kerb + ~9 concrete bollards + leafless shrub; real left edge has blue construction hoarding. 3D installs white picket-style guardrails (both corners), stone spherical bollards on pedestals, planter boxes, a blue/white vendor tent with string lights, and a produce shelf — none exist here. 3D also shows no construction hoarding and no concrete bollards.
6. **Signal layout is wrong.** Real: far-side **4-head horizontal gantry showing GREEN** over the southbound lanes + back-facing heads on right/left mast arms. 3D: one small near-left short-arm head showing **red** `(581–602, 291–338)` + one back-facing head on the right pole `(850–872, 268–330)`; no multi-head gantry over the road.
7. **Road geometry/markings.** Real: wide ~6–8 lane junction, solid white lane lines + stop line + lane arrows, crosswalk ~15–20 m ahead, no median, no bike-lane symbols. 3D: narrower feel with giant foreground zebra filling the bottom 10% (y≈445–520) at the camera's feet, white picket fences enclosing both near corners, a yellow centre marker in the distance, no stop line/arrow paint, no lane-count match.
8. **Road-name metadata discrepancy.** Baidu's station at this pose is labelled **`孝贤大道`** (`stationRoadName`), while the 3D HUD reads **「湖陵二路 · 向南」**. Needs verification against the official 2016 road naming (north continuation of 湖陵二路 / 孝贤大道) — a visible HUD truth gap.
9. **Building-side people/props.** Real right apron: pedestrians + e-trikes parked near the TCL/SUNNA shops, bare trees. 3D right: produce shelf, white fence, one white sedan, one green-dress shopper, tent.

### 1:1 Real-Streetview Fidelity Score (`shot_08`)
## **3.20 / 10** (brutally honest; low end of the 2–5 “little resemblance” band)
- Justification: the 3D reproduces only the **generic typology** of a Chinese county signalized junction (wide road, zebra crossing, mast-arm signal, 4–6 storey mixed-use corners, storefront ribbons, straight south vanishing avenue) and the correct junction topology/pose. It fails on **every named landmark**, the tree/season regime, traffic density/mix, sky/atmosphere, overhead cables, corner apron/bollards vs picket-fence/tent, and signal configuration. A Yutai resident would not recognise this corner.

### Top 3 Actionable Wave 12 Fixes (`shot_08`)
1. **`Div-1` (real facades/atlases):** add real 2016-corridor facade atlases/landmark repaints for the four corner anchors — **新白宫** (black panel + green glass podium + blue-green wave curtain wall + vertical 「新白宫」 + rooftop 「鲁鱼投资」 steel-frame sign), **佳客来** (tan tile 6F + curved dark-blue glass corner + red flame logo + vertical 「佳客来」 + red podium band + roast-chicken billboard + 「沁园」/「最后时段火爆招租」posters), **4F red-brick residential + 3F KTV/「雅迪电动车」** block, and the red-brick stepped-gable mid-block; ground-floor fascias **TCL**, **SUNNA**, yellow supermarket fascia w/ green glyphs, red promo banners.
2. **`Div-2` (road cross-section/lanes/guardrails/aprons):** replace right-corner picket fence + stone balls + produce shelf with the real **hardened concrete corner apron + curved kerb + 9 concrete bollards**; replace left picket fence with blue construction hoarding; widen to ~6 lanes with **solid white lane dividers + stop line + straight/left lane arrows** + wide mid-frame zebra; install far-side **4-head signal gantry (green through-lamps)** and keep back-facing heads on the right mast arm; remove yellow centre marker unless re-verified.
3. **`Div-4` (trees/whitewash/vehicles/props):** strip dense leafy LOD0 trees from the junction (real: leafless late-winter, 2–3 bare saplings on right sidewalk only); add **overhead black cable web** + rooftop telecom mast; populate the real traffic mix — champagne microvan ahead in right lane, black sedan turning left, ≥5 red enclosed e-trikes (电瓶三轮篷车), blue/teal cargo trikes, yellow taxi, pink hatchback, silver/black sedans, e-bikes, red-jacket cyclist, crossing pedestrians. (Div-5 optional: overcast white sky/flat light preset for this shot; re-verify HUD road name vs `孝贤大道`.)

---

## TARGET 2 · `shot_13` — 老城民居街巷 · 古亭老街片区

### Metadata Header
| Field | Value |
|---|---|
| `targetId` | `shot_13` (`category: audit_shot`, `kind: ride`) |
| **GT PNG** | `/tmp/yutai-real-streetview-gt/shots/gt_shot_13.png` |
| **3D PNG** | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/13_old_town_alley.png` |
| `sid` | `09016300011604121258321775H` |
| `captureDate` | `20160412` (timeline `['201604']`, sole epoch; `epochPolicy: nearest_any_epoch_2016_sole_zone`; `epochFallback: false`) |
| `freshnessViolation` | **`false`** |
| `zoomLevel` | `4` (`z4`, tileGrid `8x4`, pano 4096×2048, `panoSource: own_cache_z4`, `zoomFallback: false`) |
| `stationDistM` | `1.86` m (stationWorld 380.16, 236.61; `stationDeviceHeightM: 2.32`, `stationPitchDeg: 1.25`, `stationRollDeg: −1.39`; `stationRoadName: ""` (none); `moveDir/heading: 84.17°`) |
| Camera pose | `worldX 380.0`, `worldZ 238.47`, `yawDeg −85.067`, `pitchDeg 0.0`, `fovDeg 72.0`, cameraHeightM 1.52 |
| GT render stats | 1280×720, meanLum `189.04`, nonBlackFrac `1.0`, nonWhiteFrac `0.9993` |

### Real Baidu Streetview Inventory (2016-04-12, bright hazy overcast, spring)
**Overall:** a **rural village lane** (~5.5–6 m wide, pale dusty concrete with sandy/soil shoulders) running east between single-storey clay-tile-roof farmhouses on the left and a 2-storey whitewashed concrete house with a painted mural wall on the right; no sidewalks, no kerbs, no markings, no street lights, no commercial shops. Ivy-covered wall + blue enclosed e-trikes + a parked white microvan are the only “traffic” objects.

**Concrete signs & Chinese text actually visible:**
- **Left white courtyard wall (x≈0–230, y≈315–470):** red-pink board with gold characters **「干部联系群众公示牌」** over a dense name grid, with large black handwritten graffiti **“18265779497”** and “开 22” scribble (crop `13l_wall_sign`). Below/beside it a **black plaque with gold text 「理事会」** (village council board), and a blue/white printed paper notice pasted on the wall.
- **Right white building mural strip (x≈780–1260, y≈350–445):** colourful “图说我们的价值观” style painted mural — light blue/white ground, big pink-red **heart with mother & child**, smaller blue/red/purple hearts, paper-cut pink plum-blossom branches, blue city skyline/trees, purple silhouettes, small captions incl. **「行文明新风 …」/「传递正能量 …」** (partially legible; crop `13r_mural`).
- **Far right wall (x≈1215–1270, y≈410–445):** whitewashed wall with red stencilled notice + red phone number (partially legible).
- **Distant right ivy wall (x≈735–770, y≈335–390):** white vertical signboard with red characters (party/community service-station style board; partially legible) + a red vertical banner strip at its left; base wall painted ochre-yellow with red-brick band (crop `13_center_far`).
- **Left shed wall (x≈350–480, y≈395–455):** black chalkboard-like wall with chalk-written white text/lists; small yellow/white poster on the pale wall further left. No legible commercial shop signs anywhere.

**Buildings — story counts / facade colours / materials / roofs / setback:**
- **Left:** single-storey whitewashed courtyard wall (~2.2 m) topped with **terracotta/grey clay roof tiles**; behind it a **single-storey house with a large grey-brown clay-tile roof**; then a **dark corrugated-metal lean-to shed** with a blue tarp edge and a pile of firewood/branches + wooden fence; a **grey-brick 2-storey house** with white paired windows and a tan wooden double door, plus a small solar water heater on the roof; further single-storey tiled-roof houses (one with a brick triangular gable); a **dark grey wheelie bin** at the kerb; a white single-storey house with blue roof trim at the far left edge.
- **Right:** a **2-storey whitewashed concrete/render building** built directly against the lane edge (zero setback, narrow concrete apron). White/grey render heavily weathered with **black mould streaks running from sills/roof**; ground-floor windows **dark-green frames + vertical security bars** under small slanted **corrugated-metal eyebrow awnings**; upper-floor green/dark-framed windows (some open); flat roof with thin reddish trim; a grey concrete gate pier with black top band + white downpipe at right; wall conduits + multiple black telecom/power cables across the facade. Beyond it: a **wall completely covered in dense green ivy/creeper**, a spring tree overhanging the lane, and ochre painted low wall.
- No commercial shopfronts, no awnings beyond the tiny corrugated window eyebrows, no lanterns, no 4-storey apartment blocks.

**Landmark / silhouette details:** flat rural hamlet skyline — clay-tile pitched roofs + grey-brick 2-storey + 2-storey whitewashed concrete + vine-covered wall + green tree line/hill in the far distance. No multi-storey blocks, no shop row.

**Road cross-section:**
- Narrow single carriageway **~5.5–6 m**; pale beige-grey **dusty concrete/earth mix** with sand/dirt shoulders and rough patches; **NO markings at all** (no centre line, no dashes, no zebra, no arrows), **NO sidewalks, NO raised kerbs, NO yellow tactile strips**, **NO guardrail**, **NO street lamps**.
- **门前硬化水泥坪:** only a narrow poured-concrete strip in front of the right 2-storey building (visible under the white van), and rough concrete/sand apron along the left wall; no tiled plazas, no bench/table zones.
- Ground in the mid-distance: worn pale concrete with dirt edges; the lane curves gently and narrows toward the hamlet.

**Street trees & Yutai traffic/props actually present:**
- **Trees:** **no street tree rows**; one large **leafy spring tree** overhanging the lane from behind the ivy wall (x≈650–740, y≈275–380), distant green treeline/hill, small weeds at wall bases. No whitewashed trunks, no clipped street trees, no conifers/hedges.
- **Vehicles/props:** one **white boxy microvan** (长安/五菱-style, blue plate, rear wiper) parked facing the camera on the right lane edge in front of the mural wall (x≈768–880, y≈405–500; crop `13r_van`); in the mid distance **2 blue enclosed e-trikes/cargo trikes** (one blue-cab three-wheeler with round logo, one blue truck-cab vehicle) + a scooter rider and a pedestrian walking (x≈680–710, y≈370–405); a **pile of firewood/branches**, a **wheelie bin**, a wooden fence, the black iron double gate, paste/flyer remnants on the black gate pillars, overhead black cable spans, a grey concrete utility pole with cables at the right edge (x≈1105–1135, y≈65–440). Camera vehicle: yellow streetview roof strip at bottom centre (x≈505–600, y≈700–720).

### Brutal 3D vs Real-Photo Reality Gaps (`shot_13`)
1. **The 3D invents a different place entirely.** 3D renders a stylised **old-town commercial street** with four named shop bays — **古亭酒坊** (dark board/gold frame/corbel brackets/vertical lantern), **古亭面馆**, **老城茶铺** (grey-brick tower with red paper-cut diamond + lattice windows), **古亭杂货** (striped awning) — plus red lantern strings, parasol, café tables, menu board, produce crates, twin green parked scooters, a blue-dress shopper, multi-storey beige/tan apartment blocks with brown-tile roofs, street lamps, raised tiled sidewalks with **yellow tactile strips**, dashed white centre line, and dense brick courtyard wall with iron railings. **None of this exists** in the real photo. Real is a **rural village lane** whose only wall furniture is 「干部联系群众公示牌」+「理事会」plaque + black iron gate + a 「图说我们的价值观」mural on a 2-storey whitewashed house + ivy wall with a red-char service board.
2. **Right-side anchor building is completely different.** Real right = **2-storey whitewashed, mould-streaked concrete building**, dark-green framed **barred windows** with corrugated eyebrow awnings, painted heart/mother-child mural strip along the ground floor, grey concrete gate pier + downpipe/conduit/cable runs; then **ivy-covered wall** + spring tree. 3D right = dressed 古亭酒坊 timber/brick bay with lattice windows, lanterns, wooden sign, grey-brick pilasters, plus 古亭面馆/老城茶铺 towers.
3. **Left-side is completely different.** Real left = tile-coped **whitewashed wall** with the red **干部联系群众公示牌** (with graffiti phone number 18265779497) + **理事会** plaque + black iron double gate between **black masonry pillars** + **single-storey clay-tile-roof houses** + firewood pile + corrugated shed + grey-brick 2-storey w/ wooden door + wheelie bin. 3D left = brick courtyard wall with concrete-capped brick piers and iron fence, wooden café tables/benches, 3–4 storey beige residential block w/ roof box + beige apartment block — no notice boards, no gate, no tiled farmhouses, no firewood.
4. **Road cross-section is fabricated.** Real: **unmarked ~5.5–6 m dusty concrete/earth lane**, no centre line, no sidewalks/kerbs, no yellow tactile paving, no street lamps, no kerbside paving. 3D: dark asphalt carriageway with **white dashed centre line**, raised light-grey paver sidewalks both sides, **yellow tactile strips**, kerb line, and **double-arm street lamps** down the avenue.
5. **Vehicles/props mismatch.** Real: **white boxy microvan** parked on the right facing camera (blue plate), **2 blue enclosed e-trikes** mid-distance, 1 scooter rider + 1 walker; firewood pile + wheelie bin. 3D: **empty road** (no vehicles at all), 2 parked green scooters on the sidewalk, café tables/benches, produce crates, lanterns, blue-dress shopper. None of the real props are present.
6. **Vegetation & season mismatch.** Real: one leafy spring tree overhanging the lane + dense ivy creeper on the right wall + distant green treeline; no street trees. 3D: no ivy, no overhanging tree, no distant treeline (only a few tiny distant shrubs); the foreground is all hardscape.
7. **Sky/atmosphere mismatch.** Real: **washed-out bright hazy overcast** (meanLum 189.0, nonWhiteFrac 0.9993, flat diffuse light, no cast shadows); 3D: saturated blue sky with soft clouds, sunny afternoon with distinct sun/shade split.
8. **HUD road name is invented.** Real Baidu station has **no road name** (`stationRoadName: ""`); 3D HUD asserts **「谷亭老城街巷 · 向东」** (design name — acceptable as gameplay label, but flagged as unverified vs ground truth).

### 1:1 Real-Streetview Fidelity Score (`shot_13`)
## **1.80 / 10** (brutally honest; bottom of the 2–5 “little resemblance” band)
- Justification: **zero** sign, building, wall, material, vehicle, road marking, or streetscape element in the 3D render matches the 2016 real lane. The 3D is an attractive but wholly invented “old-town commercial alley” (lanterns, shop boards, café seating, apartment blocks, paved sidewalks), whereas ground truth is a poor rural village lane with a whitewashed mural wall, village-council notice board, iron gate, tiled farmhouse roofs, firewood, a parked white microvan and two blue e-trikes. Only the cardinal orientation (east) and a rough “narrow street” gestalt align.

### Top 3 Actionable Wave 12 Fixes (`shot_13`)
1. **`Div-3` (buildings/setbacks/landmarks):** rebuild the frontage from ground truth — left: tile-coped whitewashed wall with **「干部联系群众公示牌」** board (name grid + graffiti) + **「理事会」** black/gold plaque + blue notice + **black wrought-iron double gate between black masonry pillars** + single-storey **clay-tile-roof houses** + dark corrugated lean-to w/ chalk wall + **firewood pile** + wooden fence + grey-brick 2-storey w/ wooden door + wheelie bin; right: **2-storey whitewashed mould-streaked concrete building** at zero setback with **dark-green barred windows**, **corrugated eyebrow awnings**, **heart/mother-child 图说我们的价值观 mural strip**, grey concrete gate pier/downpipe/conduits, then **ivy-covered wall** + white vertical red-character board + ochre low wall + spring tree; far green treeline. Remove 古亭酒坊 / 古亭面馆 / 老城茶铺 / 古亭杂货 bays, lanterns, awnings, lattice towers, apartment blocks.
2. **`Div-2` (road cross-section/lanes/guardrails/aprons):** replace the asphalt road + dashed centre line + raised paver sidewalks + yellow tactile strips + street lamps with a **~5.5–6 m unmarked pale concrete/dusty earth lane** with sandy shoulders and a narrow concrete apron along the right building; remove kerbs/paver grids and all paint.
3. **`Div-4` (trees/whitewash/vehicles/props):** add the real props — **white boxy microvan** (长安/五菱-style, blue plate) parked on the right lane edge facing the camera, **2 blue enclosed e-trikes** mid-distance, scooter rider + walker far up the lane, **dense ivy creeper mass** + overhanging spring tree, right concrete utility pole + overhead black cables; remove café tables/benches, parasol, menu board, lantern strings, produce crates, green parked scooters, blue-dress shopper. (Div-5: switch default atmosphere toward the bright washed-out hazy overcast; flag HUD road name as unverified vs empty `stationRoadName`.)

---

## Summary Table

| Target | `sid` | `captureDate` | `zoomLevel` | `freshnessViolation` | GT PNG | 3D PNG | 1:1 Fidelity |
|---|---|---|---|---|---|---|---|
| `shot_08` | `09016300011603291119169735H` | `20160329` | 4 (z4 8×4) | `false` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_08.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/08_yuxin1_intersection.png` | **3.20 / 10** |
| `shot_13` | `09016300011604121258321775H` | `20160412` | 4 (z4 8×4) | `false` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_13.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/13_old_town_alley.png` | **1.80 / 10** |

- Both GT PNGs are `1280×720`, `freshnessViolation == false`, sole-2016-epoch captures (`stationDistM` 5.48 m / 1.86 m).
- **Mean 1:1 fidelity across the QA-6 beat: 2.50 / 10.** Both renders are well-crafted stylised scenes (Wave 10 visual grade 8.52–8.55) but **do not reproduce the real 2016 Yutai streetview** at these two poses; the `shot_13` commercial-alley concept is a pure invention relative to the real village lane.

*No tracked repository files were touched. Only `/tmp/yutai-real-streetview-gt/` artifacts were written (GT PNGs, `meta/slot-06.json`, this report) plus scratch crops in `/tmp/qa-w12-gt-crops/`.*
