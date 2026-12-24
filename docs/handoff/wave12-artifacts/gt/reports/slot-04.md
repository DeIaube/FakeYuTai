# QA-4 Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth Reality-Gap Audit
## Targets: `shot_05`, `shot_06`

**Reviewer:** QA-4 (Resident Acceptance Inspector)
**Generated:** 2026-12-24
**Fetcher command run:** `.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets shot_05,shot_06 --slot 04`
**Outputs verified:** `meta/slot-04.json` — count 2, failed 0; both PNGs `1280×720`, `freshnessViolation: false`.
**Method:** both GT PNGs and both paired 3D audit PNGs inspected directly at 1280×720; read-only PIL pixel analysis for color/saturation/composition evidence. No repo/build/browser/port-4188 access. Writes confined to `/tmp/yutai-real-streetview-gt/` (2 GT PNGs, `meta/slot-04.json`, this report).

> **Brutal bottom line:** Neither 3D shot is a 1:1 match to 2016 Yutai. Shot 05 is a fundamentally different, romanticized streetscape (2.70/10). Shot 06 shares the canal-overlook composition but gets the railing, water, architecture, trees, lighting, and people wrong (4.00/10). Scores below are 1:1 real-photo fidelity, not artistic quality.

---

## TARGET 1 — `shot_05`

### Metadata header
| Field | Value |
|---|---|
| `targetId` | `shot_05` |
| GT PNG path | `/tmp/yutai-real-streetview-gt/shots/gt_shot_05.png` (1280×720, fresh) |
| Current 3D PNG path | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/05_xizhi_bridge_approach.png` (1280×720; `nearestAuditShotDistM: 0.0`) |
| `sid` | `09016300011603291118003535H` |
| `captureDate` | `20160329` (`201603`, `timelineDates: ["201603"]`, `epochPolicy: nearest_any_epoch_2016_sole_zone`) |
| `zoomLevel` | `4` (`z4 (8x4)`; pano 4096×2048; `panoSource: repo_cache_z4`; `zoomFallback: false`) |
| `stationDistM` | `2.84` (station world `(9.22, 138.13)`, road name `孝贤大道`, `moveDir 172.9`) |
| Pose | `worldX 7.34`, `worldZ 136.0`, `yawDeg -166.759` (bearing 166.759°), `pitchDeg 0.0`, `fovDeg 72.0`, `cameraHeightM 1.615` |
| `freshnessViolation` | `false` |
| 3D HUD road label | `湖陵二路 · 向南` (`上坡 +2.6%`) — GT station road name is **`孝贤大道`** |

### Real Baidu Streetview inventory (`gt_shot_05.png`)
- **Scene type / epoch:** 2016-03-29, hazy bright overcast early spring; active road-construction corridor. The roadway is flanked continuously on both sides by **blue corrugated metal construction hoarding** with white slogan panels and colored pennant flags. No stone bridge gateway, no carved balustrades, no zebra crossing, no tactile paving, no painted sidewalks visible.
- **Concrete Chinese text / signage (exact visible):**
  - Left hoarding white panels, large red characters: **`奉献` `创新` `奋进`** (leftmost leading characters cropped at frame edge; x≈110–555, y≈365–480).
  - Right hoarding white panels, large red characters: **`预` `防` `为`** (visible slogan fragment `预防为…`; continuation cropped/occluded toward right edge x≈1090–1280; x≈880–1110, y≈355–480). Smaller preceding panel text at x≈820–860 is too blurred to transcribe.
  - No commercial shop signs / institution nameplates are legible: ground floors of every roadside building are hidden behind the hoarding. Distant red/white sign fragments at x≈750–805, y≈345–370 are sub-pixel.
  - Hoarding top edge carries small triangular pennant flags (red, green, pink, blue) on thin poles; **overhead power/telecom cables** cross the sky top-right to top-left (`x≈950–1280, y≈145–260` and `x≈0–110, y≈205–320`).
- **Buildings, story counts, colors, roofs, setback:**
  - Right side (`x≈805–1235, y≈300–365`): long row of **5–6 storey terracotta/red-brown residential walk-up blocks** with cream/beige horizontal bands and small windows; flat roofs; ground floors fully hidden by blue hoarding.
  - Left/center distance (`x≈290–690, y≈320–372`): **2–3 storey low-rise village/town houses**, cream/gray walls, gray roofs, partially screened by trees.
  - Far left-center (`x≈448–502, y≈295–360`): **two tall gray high-rise slab towers** (~15–20 storeys) in haze.
  - Center horizon (`x≈728–745, y≈315–378`): slender gray **chimney/telecom mast/tower**.
  - Setback: hoarding sits directly at the asphalt edge — effectively **0 m usable sidewalk/curb setback**; buildings sit roughly **20–30 m behind** the hoarding; no storefront cement aprons (`门前硬化水泥坪`) visible.
- **Landmark / bridge / civic silhouette:** No decorative bridge pylon, plaque, balustrade, or civic landmark visible. The road runs straight to a vanishing point near `(720, 375)`; slightly humped/ramped road over a small bridge/approach, edges walled by hoarding.
- **Road cross-section:**
  - Aged, heavily **cracked/patched asphalt**, two-way undivided carriageway with **double solid yellow centerline** running from bottom center (`x≈610–630, y≈700–720`) to horizon (`x≈710–725, y≈375`).
  - No white dashed lane dividers, no **`机非隔离护栏`** (motor/non-motor guardrail), no **`非机动车道标线`** (bike-lane markings/icons), no zebra crossing, no stop line.
  - Lanes share the asphalt with e-bikes/e-trikes/cars; shoulders disappear under the hoarding. No sidewalk or curb height visible.
- **Trees / whitewash:** No street-tree row along the carriageway (hoarding blocks the verge); sparse early-spring trees rise behind the fence line (left `x≈0–140, y≈320–370`, center `x≈520–680, y≈325–365`). **`行道树树干涂白` whitewashed trunks are not visible/identifiable in this frame** — do not invent whitewash for this pose.
- **Real Yutai traffic / props:**
  - Foreground-left: dirty **silver microvan** (`x≈0–490, y≈400–720`), old body, roof rusting.
  - Foreground-right: **red-canopy enclosed electric tricycle (`电瓶三轮篷车`)** with metal cage (`x≈1060–1280, y≈490–720`); pink-clad e-scooter rider immediately beside/behind it (`x≈1000–1060, y≈480–700`).
  - Oncoming traffic: dark/black SUV (`x≈615–670, y≈378–425`), silver minivan/MPV (`x≈695–740, y≈360–405`), white compact (`x≈688–715, y≈362–380`), gray enclosed box e-trike (`x≈485–525, y≈378–425`), multiple e-bike/motorcycle riders (`x≈570–590, y≈390–420`; `x≈780–810, y≈370–420`; `x≈830–905, y≈425–505`).
  - Lighting: flat overcast/hazy; sky-top region RGB ≈ `(245,246,249)`, lum 246 — bleached near-white; low-contrast, muted colors, no sun shadows.

### Brutal 3D vs real-photo reality gaps
1. **Completely invented bridge gateway / architectural fantasy.** 3D shows two grand cream stone `西支河大桥` pylons with gold medallions (`x≈72–205,y≈180–400`; `x≈1064–1200,y≈170–400`), carved white relief balustrades, and an ornate classical bridge approach. Real photo shows **blue corrugated construction hoarding** with red slogans and zero stone pylons/balustrades.
2. **Wrong road cross-section and markings.** 3D has a wide multi-lane boulevard with double yellow centerline + white lane dashes, a large zebra crossing (`x≈228–1038, y≈381–421`), yellow tactile strips and raised stone sidewalks. Real is a narrow cracked 2-lane road with **double yellow only**, hoarding at the edge, no zebra/tactile/sidewalk, no bike-lane markings, no `机非隔离护栏`.
3. **Empty, sterile traffic vs busy real Yutai street.** 3D has no foreground vehicles except the bike cockpit; real photo is packed with a rusting silver microvan, red-canopy enclosed e-trike, gray box e-trike, black SUV, silver MPV, white compact and multiple e-bike/motorcycle riders — the “lived-in Yutai” signature is absent.
4. **Wrong sky/lighting/trees.** 3D: saturated blue sky with clouds, strong afternoon sun/directional shadows, lush green Platanus canopy. Real: bleached overcast white sky (`RGB ~245,246,249`), flat diffuse light, haze, sparse early-spring trees only behind hoarding. No whitewashed street trunks are evidenced in the GT.
5. **Missing 2016 road-frontage props.** Real has red-on-white slogan hoarding (`奉献 创新 奋进` / `预防为…`), colored pennant flags, overhead bundled power cables. 3D has none of these.
6. **Building mismatch.** 3D's dominant right mass is a dark, repetitive brown-brick grid slab (`x≈760–1040, y≈175–335`). Real right side is **5–6 storey terracotta/red-brown walk-ups with cream bands**, and the real skyline also includes two distant gray high-rise towers (`x≈448–502`) plus a slender center mast (`x≈728–745`) — all absent from 3D. 3D also mislabels the road: HUD says `湖陵二路`; Baidu station says `孝贤大道`.
7. **No commercial signage fidelity.** GT frame has no legible shop names because hoarding hides ground floors; 3D instead invents clean plaza-like frontage with bronze plaques (`西支河大桥`) that do not exist in the real view.

### 1:1 Real-Streetview Fidelity Score
**`2.70 / 10`**
Only the road-corridor axis, faded double-yellow centerline, and right-side multi-storey apartment massing remain loosely recognizable. Foreground, bridge architecture, road cross-section, sky/lighting, vehicles, hoarding/slogans, trees, and skyline are all wrong or absent. No inflation.

### Top 3 actionable Wave 12 fixes
1. **Div-2 — Rebuild the 2016 road cross-section & construction frontage:** narrow cracked 2-lane asphalt with double solid yellow only; remove zebra, tactile paving, raised stone sidewalks, white lane dashes, and ornate bridge gateway at this pose; add continuous blue corrugated hoarding at both road edges with white slogan panels (`奉献` `创新` `奋进`; `预防为…`), colored pennant flags, and no `机非隔离护栏`/bike-lane markings (none existed here).
2. **Div-4 (+ Div-5) — Restore real traffic/props and overcast early-spring atmosphere:** add foreground silver microvan lower-left, red-canopy enclosed e-trike lower-right, gray box e-trike, black SUV, silver MPV, white compact and e-bike riders; overhead power cables; replace sunny blue sky/lush Platanus with bleached overcast sky (`RGB ≈245,246,249`), flat diffuse light/haze, and sparse back-of-hoarding spring trees (no invented whitewashed trunks).
3. **Div-3 (+ Div-1) — Correct background architecture/skyline:** remove cream stone pylon/balustrade landmark and dark-brick repetitive slabs; model 5–6 storey terracotta walk-ups with cream bands on the right, 2–3 storey gray-roof low-rise center/left, twin distant gray high-rises, and the slender center mast; hide ground floors behind hoarding; fix HUD/road naming to match 2016 `孝贤大道` evidence or explicitly document naming migration.

---

## TARGET 2 — `shot_06`

### Metadata header
| Field | Value |
|---|---|
| `targetId` | `shot_06` |
| GT PNG path | `/tmp/yutai-real-streetview-gt/shots/gt_shot_06.png` (1280×720, fresh) |
| Current 3D PNG path | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/06_xizhi_bridge_crest.png` (1280×720; `nearestAuditShotDistM: 0.0`) |
| `sid` | `09016300011603291301043825H` |
| `captureDate` | `20160329` (`201603`, `timelineDates: ["201603"]`, `epochPolicy: nearest_any_epoch_2016_sole_zone`) |
| `zoomLevel` | `4` (`z4 (8x4)`; pano 4096×2048; `panoSource: repo_cache_z4`; `zoomFallback: false`) |
| `stationDistM` | `7.87` (station world `(15.47, 186.43)`, road name `孝贤大道`, `moveDir 353.31`) |
| Pose | `worldX 22.2`, `worldZ 190.5`, `yawDeg -99.005` (bearing 99.005°), `pitchDeg -13.0`, `fovDeg 72.0`, `cameraHeightM 2.32` (3D shot camera y=4.1) |
| `freshnessViolation` | `false` |
| 3D HUD road label | `西支河大桥 · 向东` (secondary `湖陵二路 · 桥面`) — GT station road name is **`孝贤大道`** |

### Real Baidu Streetview inventory (`gt_shot_06.png`)
- **Scene type / epoch:** 2016-03-29, hazy overcast early spring; view from a bridge/canal-side deck across a narrow urban canal/reservoir toward a park bank (left) and low-rise village housing (right). Flat diffuse daylight, no hard sun shadows.
- **Concrete Chinese text / signage (exact visible):**
  - Long **red banner with yellow characters** tied along the concrete railing, right half (`x≈810–1280, y≈278–345`): visible **`安全在我心中 质量在我手`** — final character `中` is clipped at the right frame edge (almost certainly `质量在我手中`; visible part ends `…质量在我手`).
  - Blue vertical flag/banner on a pole near center (`x≈640–670, y≈205–278`) with white vertical slogan characters — about 4 glyphs, **sub-legible at 1280**, cannot transcribe truthfully; another small blue flag/pennant at `x≈1130–1148, y≈300–332`; white/red pole trim near `x≈860–870, y≈300–420`.
  - **No commercial shop names or institution signs are legible:** right-bank houses are residential and unlabelled; the tall white tower/mast on the far left bank has a small blue panel at top with no legible text. No `西支河大桥` plaque or era signage appears in this GT frame.
- **Buildings, story counts, colors, roofs, setback:**
  - Right bank (`x≈650–1225, y≈170–305`): continuous row of **2–3 storey (some 1–2) village houses** with **dark gray/brown pitched tile roofs**, cream/white/pink plaster and occasional red-brick walls; traditional pitched ridge roofs, small windows, varied roof heights, chimneys/roofline clutter. Houses sit behind the bank-top tree row, roughly **15–25 m back** from the waterline.
  - Far right edge (`x≈1230–1280, y≈80–175`): sliver of a **modern white/gray high-rise apartment tower** (~20+ storeys), cropped by frame.
  - Left bank (`x≈0–450, y≈200–330`): open **park/promenade** with patterned yellow/green paving (`x≈0–120, y≈300–390`), low white fence, benches/play structures, sparse early-spring young trees; a **tall white decorative tower/lamp/sculpture mast** rises at `x≈190–235, y≈55–250`, with an oval/vertical finial at top.
  - Far-left horizon (`x≈250–450, y≈195–245`): low gray-roofed houses and thin tree line in haze.
- **Landmark / bridge / civic silhouette:**
  - Foreground bridge railing is a **plain weathered concrete post-and-two-rail fence** — square posts roughly every 100–150 px (post faces `x≈10–35, 205–230, 410–435, 620–645, 785–805, 900–920, 1005–1025, 1110–1130, 1195–1215`), flat chamfered caps, two rectangular horizontal rails, open gaps between rails; concrete base/kerb has a **blue-and-white painted stripe** (`x≈0–760, y≈420–455`). **No carved stone relief panels, no lotus/fauna motifs, no stone spheres/finials, no solid stone balustrade.**
  - Canal: broad calm channel centered at `x≈60–1050, y≈245–390`; sloped concrete/stone revetment banks with grass strips along tops; far point near `(450,245)`.
- **Road cross-section:**
  - Camera is on the bridge deck/shared promenade: foreground `y≈450–720` is **plain pale gray concrete/asphalt**, visibly cracked/jointed, with **no lane markings, no double yellow line, no center divider, no `机非隔离护栏`, no `非机动车道标线`/bike icons**, no zebra crossing.
  - Shared open pavement: e-scooter and bicycles ride directly on it; no car lanes or parked cars visible. No `门前硬化水泥坪` shopfront aprons (residential canal corridor, not a commercial street).
- **Trees / whitewash:**
  - Bank trees are sparse, early-spring light-green willows/broadleafs, many thin/bare-branched: left bank `x≈0–450, y≈180–310`; right bank row `x≈650–1170, y≈175–310`. No dense lush canopy; some small shrubs/hedges.
  - **`行道树树干涂白` whitewashed trunk bands are NOT clearly resolvable in this frame** (distant and partially hidden by the concrete railing); do not fabricate whitewashed trunks from this GT. Real visible fact: trunks are thin and mostly dark/bare at this distance.
- **Real Yutai traffic / props:**
  - Woman in **blue coat, ponytail, white face mask, red mittens/gloves**, riding a **light-blue/white electric scooter** with front basket/red knee cover (`x≈240–555, y≈420–665`).
  - Man in **dark jacket/cap** riding a **black bicycle** with front basket (`x≈765–950, y≈330–470`).
  - Partially cropped **pink-clad cyclist** at far right edge (`x≈1235–1280, y≈390–535`).
  - Red banner + blue flags + blue/white kerb stripe + park furniture; no cars, no buses, no enclosed e-trikes in this frame.
- **Lighting / water:** Overcast/hazy pale blue-gray sky (top band RGB ≈ `(215,218,228)`, lum 218); soft diffuse light, low contrast. Water is **olive/gray-green**, low saturation: center box `(350–900, 240–400)` RGB ≈ `(134,130,121)`, sat ≈ `0.16`, lum ≈ `130`, SD ≈ `43`; calm with soft natural reflections of sky, trees, and banks, mild ripples, greenish-brown canal tone.

### Brutal 3D vs real-photo reality gaps
1. **Railing is the wrong object entirely.** 3D foreground is an ornate cream carved-stone balustrade with lotus/fauna relief panels, thick caps and stone sphere finials (`x≈0–1280, y≈395–720`). Real is a low, open **weathered concrete post-and-two-rail fence** with a blue/white painted kerb stripe — no reliefs, no spheres. The red banner `安全在我心中 质量在我手[中]` and blue flags are missing from 3D.
2. **Water color/saturation/reflection is opposite of real.** 3D water is saturated turquoise/jade: far/center RGB `(93,131,116)` sat 0.33, left sat 0.34, right sat 0.25; uniform procedural ripple noise, matte, **no true sky/tree/bank reflections**. Real water is olive/gray-green RGB ≈ `(134,130,121)`, sat ≈ 0.16, lum 130, with soft natural reflections and subtle ripples. 3D is roughly 2× too saturated and too blue-green; saturation parity remains skewed right-vs-left.
3. **Right bank architecture is the wrong typology.** 3D shows generic mid-rise cream/brown apartment blocks with flat roofs, repetitive windows and a rooftop red sign (`x≈650–1080, y≈185–320`) plus a dark riprap embankment. Real right bank is a row of **1–3 storey houses with dark gray pitched tile roofs**, cream/pink/brick walls, behind spring trees, plus a modern white high-rise sliver at the far right edge (`x≈1230–1280`).
4. **Left bank park/tower missing.** 3D invents dense lush green stylized willow rows (`x≈0–460, y≈165–305`) over a tall stone embankment. Real left bank is an open park promenade with yellow/green patterned paving, low white fence, sparse early-spring trees, and a distinctive **tall white tower/lamp/sculpture mast** (`x≈190–235, y≈55–250`) — entirely absent from 3D.
5. **No human/vehicle life.** 3D promenade is completely empty (only white/gray pavers, no riders, no banners). Real frame has the blue-coat woman on a light-blue electric scooter with red mittens, the dark-jacket man on a black bicycle, and a cropped pink-clad cyclist at right edge — central to Yutai street identity.
6. **Wrong lighting/season/atmosphere.** 3D has saturated blue sky with clouds, hard afternoon sun and crisp stylized shadows, lush green willows and vivid cream stone. Real is hazy overcast early spring: pale blue-gray sky (`≈215,218,228`), flat diffuse light, sparse thin/bare trees, muted colors, weathered concrete, cracks in the deck. 3D's tiled white/gray promenade pavers (`y≈600–720`) do not match the real plain cracked concrete/asphalt bridge deck with no lane markings.
7. **Foreground deck/props mismatch.** 3D has no red banner, no blue flags, no blue/white kerb paint, no shared-deck cyclists; real has no carved stone panels/spheres. 3D HUD says `西支河大桥 · 向东` while Baidu station road name is `孝贤大道`; real frame carries no bridge-name plaque.

### 1:1 Real-Streetview Fidelity Score
**`4.00 / 10`**
Shared high-level composition (canal view from a bridge railing, converging banks, left tree/park bank, right low housing bank, water in middle) earns partial credit. Everything at object/material/color/people level — railing, water hue/saturation/reflections, right-bank pitched-roof houses, left-bank park & white tower, spring foliage, overcast lighting, banner/flags, three riders — is wrong, invented, or missing. No inflation.

### Top 3 actionable Wave 12 fixes
1. **Div-3 (+ Div-1 / Div-2) — Replace bridge railing and both bank architectures with 2016 GT reality:** swap carved stone relief balustrade and stone spheres for plain weathered concrete post-and-two-rail fence with blue/white painted kerb stripe; add red banner `安全在我心中 质量在我手[中]` and blue vertical flags; rebuild right bank as 1–3 storey gray pitched-tile-roof houses with cream/pink/brick walls plus far-right modern high-rise sliver; rebuild left bank as open park promenade (yellow/green paving, low white fence, sparse spring trees) with tall white tower/mast; remove generic European mid-rise blocks, dark riprap wall, and tiled white pavers.
2. **Div-5 — Re-grade water and lighting to GT:** target olive/gray-green low-saturation water (`RGB ≈134,130,121`, sat ≈ 0.16, lum ≈ 130) with soft natural sky/tree/bank reflections and fine ripples (not uniform procedural noise); shift to overcast/hazy spring sky (`≈215,218,228`), flat diffuse light, muted low contrast, no saturated blue or hard afternoon sun shadows; keep low-angle river view.
3. **Div-4 (+ Div-2) — Add real Yutai street life and shared-deck cross-section:** woman in blue coat/ponytail/white mask/red mittens on light-blue/white electric scooter with front basket; man in dark jacket/cap on black bicycle with basket; cropped pink-clad cyclist at right edge; plain cracked pale concrete/asphalt bridge deck with **zero** lane markings/centerline/bike-lane icons/motor-nonmotor guardrail (N/A here) and no ornamental plaza pavers; sparse early-spring foliage; do **not** invent whitewashed trunks (not evidenced in this GT frame).

---

## Appendix — Source metadata summary (`meta/slot-04.json`)

| targetId | GT PNG | 3D PNG | sid | captureDate | zoomLevel | grid | stationDistM | freshnessViolation | yaw/pitch/fov |
|---|---|---|---|---|---:|---|---:|---|---|
| `shot_05` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_05.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/05_xizhi_bridge_approach.png` | `09016300011603291118003535H` | `20160329` | 4 | 8x4 (4096×2048) | 2.84 | `false` | −166.759° / 0.0° / 72.0° |
| `shot_06` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_06.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/06_xizhi_bridge_crest.png` | `09016300011603291301043825H` | `20160329` | 4 | 8x4 (4096×2048) | 7.87 | `false` | −99.005° / −13.0° / 72.0° |

**Compliance:** no tracked repo files edited; `dist/` untouched; port 4188 untouched; no builds/browsers; only allowed GT-workspace outputs written.
