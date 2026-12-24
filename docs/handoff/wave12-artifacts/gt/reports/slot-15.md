# QA-15 · Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth Reality-Gap Audit — Slot 15 (`corridor_07`, `corridor_08`)

- **Auditor**: QA-15 (Division 6 · GEMINI-N-Accept-6 · Acceptance Inspector — permanent beat: Bike Physics, DPR Minimap POIs, HUD parity/narrow viewport, Soundscape, Colliders, README/AGENTS parity)
- **Project**: `/Users/bytedance/project/bike-around-yutai`
- **Scope**: 1:1 reality-gap audit of corridor checkpoints `corridor_07` (观鱼大街 东) and `corridor_08` (湖陵二路 北) against fresh Baidu Streetview 2021-07 perspective PNGs, paired with the nearest 3D audit screenshots.
- **Isolation**: zero tracked repo files edited; `dist/` and port 4188 untouched; no builds, no browsers. Writes only under `/tmp/yutai-real-streetview-gt/`: the 2 GT PNGs (`corridors/gt_corridor_07.png`, `corridors/gt_corridor_08.png`), `meta/slot-15.json` (+ fetcher-written `meta/target-corridor_07.json` / `target-corridor_08.json`), this report, plus lossless inspection crops in scratch folder `/tmp/yutai-real-streetview-gt/slot-15-crops/`.
- **Scoring note**: the 1:1 Fidelity Score measures **how closely the 3D frame reproduces the real 2021 place**, not Wave 10 internal craft polish. A clean 3D scene that is the wrong place scores low.

## Fetch verification

Command run (verified fetcher, read-only against repo/cache):

```
/Users/bytedance/project/bike-around-yutai/.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets corridor_07,corridor_08 --slot 15
```

Fetcher output:

```
[gt] corridor_07 -> /tmp/yutai-real-streetview-gt/corridors/gt_corridor_07.png | sid=0901630012210705175600639HM date=20210705 timeline=['202107'] zoom=z4(8x4) size=1280x720 stationDist=11.93m moveDir=267.13 policy=nearest_2021_within_120m freshViolation=False lum=80.29 nonBlack=0.977
[gt] corridor_08 -> /tmp/yutai-real-streetview-gt/corridors/gt_corridor_08.png | sid=0901630012210706175134626HM date=20210706 timeline=['202107'] zoom=z4(8x4) size=1280x720 stationDist=7.59m moveDir=175.78 policy=nearest_2021_within_120m freshViolation=False lum=145.3 nonBlack=0.9967
[slot 15] wrote /tmp/yutai-real-streetview-gt/meta/slot-15.json (2 ok, 0 failed)
```

PNG verification (PIL): both **1280×720 RGB**; `freshnessViolation: false` for both; 2021-07 captures (`timeline: 202107`), `epochPolicy: nearest_2021_within_120m`, `epochFallback: false`, `zoomFallback: false`, `panoSource: repo_cache_z4` (4096×2048 equirect).

| Field | `corridor_07` | `corridor_08` |
|---|---|---|
| corridorName / roadName | 观鱼大街 东 / **观鱼大街** | 湖陵二路 北 / **湖陵二路** |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_07.png` (1280×720, 961,896 B) | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_08.png` (1280×720, 831,288 B) |
| Paired 3D PNG (nearest audit shot) | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` — **679.72 m away, different road/location** | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/16_horizon_edge.png` — **90.0 m away, camera looks NORTH (opposite of GT south)** |
| `sid` | `0901630012210705175600639HM` | `0901630012210706175134626HM` |
| `captureDate` | `20210705` (2021-07-05) | `20210706` (2021-07-06) |
| `zoomLevel` / grid / pano | `4` / 8×4 / 4096×2048 | `4` / 8×4 / 4096×2048 |
| `stationDistM` | **11.93 m** | **7.59 m** |
| station road / world | 观鱼大街 / (689.47, −765.01), device height 2.32 m, pitch 2.87°, roll 0.29° | 湖陵二路 / (−88.6, −1102.46), device height 2.32 m, pitch 1.56°, roll 0.37° |
| `moveDir` / heading | 267.13° (Baidu car moving west; GT view looks east — against the capture car's travel direction) | 175.78° (capture car moving south; GT view looks south — with travel direction) |
| target pose | world (700.0, −770.616), `yawDeg` −85.522 (bearing 85.522° east), `pitchDeg` 4.0, `fovDeg` 72.0 | world (−95.79, −1100.0), `yawDeg` −175.645 (bearing 175.645° south), `pitchDeg` 4.0, `fovDeg` 72.0 |
| `freshnessViolation` | **false** | **false** |
| `renderStats` | meanLum 80.29, nonBlack 0.977 | meanLum 145.3, nonBlack 0.9967 |
| candidates | 32 (nearest 2021-07 station chosen; 2nd 12.10 m) | 22 (nearest 2021-07 station chosen; 2nd 18.02 m) |

**Pose / pairing caveats (read before comparing):**
1. **corridor_07 has no 3D audit coverage.** The nearest of the 22 audit shots is `11_county_government.png` at **679.72 m** — a hand-sculpted 鱼台县人民政府 hero shot, a different road and place. No 3D render of 观鱼大街 east exists in the freeze. The comparison below therefore contrasts the real 观鱼大街 east corridor against the 3D engine's general procedural corridor rendering style (visible in the paired shot's background + the other audit shots), not against a same-place 3D frame.
2. **corridor_08's paired shot faces the opposite way.** `16_horizon_edge.png` is a free camera at (−96, 14, −1190) looking north toward z=−2300; GT is at z=−1100 looking south. It is the same road (湖陵二路 north segment) 90 m further north, mirrored direction — usable for road cross-section/terrain/tree style but not for the southbound landmarks (campus, high-rises, intersection).
3. Baidu capture artifacts are **not scene content**: the blue survey-car hood + `Baidu 地图` + paw logo at bottom-centre of both GT frames, and `©Baidu` road watermarks. Do not model.
4. GT `pitchDeg 4.0` (camera tilted slightly up) and 2.32 m survey-car device height; 3D free-cam shots are at different eye heights.

---

## Target 1 — `corridor_07` (观鱼大街 东, looking east along 观鱼大街)

### 1.1 Metadata header
- **targetId** `corridor_07` · category `corridor_checkpoint` · corridorName 观鱼大街 东 · roadName **观鱼大街** · world (700.0, −770.616) · anchorNote: IR `rd_0001` centerline at x=700, looking east along road tangent.
- **GT PNG** `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_07.png` · **paired 3D PNG** `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` (nearest audit shot, **679.72 m**, not this corridor).
- **sid** `0901630012210705175600639HM` · **captureDate** `20210705` · **zoomLevel** `4` (z4, 8×4, 4096×2048) · **stationDistM** `11.93` m · **yawDeg** `−85.522` (bearing 85.522° east) · **pitchDeg** `4.0` · **fovDeg** `72.0` · `freshnessViolation` false.

### 1.2 Real Baidu Streetview inventory (native 1280×720 coords)

**Sky & light.** Bright summer blue sky with wispy soft white clouds (`y ≈ 0–280`), warm hazy late-afternoon light; soft cast shadows under trees/cars toward the camera-left; overall warm-neutral palette.

**Foreground / road surface.**
- Fresh dark asphalt carriageway; a **large worn zebra crosswalk** spanning the full boulevard width in the foreground (`y ≈ 440–640`, white bars faded grey, ~14–16 bars), continuing across the service road on the right edge (`x ≈ 1130–1280, y ≈ 620–680`).
- Lane markings: **double solid yellow centre line** running from `(≈860–900, 420–465)` to the vanishing point `≈(700, 365)`; **white dashed lane dividers** on both carriageways (e.g. `(≈735–760, 385–400)` our/westbound side, `(≈980–1110, 395–425)` eastbound side); **solid white edge lines** on the left `(≈425–595, 430–645)` and right; on the far left a **wide asphalt shoulder / non-motor strip (~2.5–3 m)** between the solid white edge line and the curb — with **no painted bike-lane icon/非机动车道标线** and **no 机非隔离护栏** in this frame.
- **No centre median guardrail** — the two directions are separated only by the double-yellow paint.

**Left (north) side — construction site edge.**
- Sidewalk: **red/pink interlocking brick paver band** (dusty red herringbone/basket pattern) `x ≈ 0–430, y ≈ 430–640`, separated from carriageway by a granite kerb.
- A continuous **dark-green clipped hedge band** (~1.0–1.3 m tall) between sidewalk and site (`x ≈ 0–560, y ≈ 330–480`).
- **Young street trees (法桐/plane)** along the sidewalk, spaced ~6–8 m, each with a **three-leg support tripod (stakes tied at ~1.6 m, yellow banding on stakes)**, square tree pits; trunks are dark brown — **no clear whitewash on this stretch**.
- Behind the hedge: a **live construction site** — **dark-blue hoarding billboard with white socially-unified-values text** (clearly readable: `和谐 自由 平等` top row, `法治 爱国 敬业 诚信 友善` bottom row; `x ≈ 225–345, y ≈ 340–375` in full frame), **green dust-control netting (密目安全网)** over unfinished buildings, **bare grey concrete-frame residential towers** (multiple, ~10–17 storeys, open window holes, raw slab edges) behind (`x ≈ 250–560, y ≈ 220–400`), a low white precast boundary fence near the site gate, a white SUV parked inside the site; further west more green-netted construction hoarding.

**Right (south) side — frontage road + commercial row.**
- Beyond the eastbound lanes: a **green landscaped strip** (hedge/shrub bed with small ornamental trees, `x ≈ 960–1130, y ≈ 385–440`), then a **parallel frontage/service road** (~6–7 m, `x ≈ 900–1170, y ≈ 360–420`) where a **silver SUV** moves away and rows of **white/silver cars & vans are parked** in front of the shops.
- **Hardened paved apron / forecourt** in front of the shops with parked white cars (`x ≈ 770–1280, y ≈ 350–400`).
- **Two-storey commercial row** (`x ≈ 860–1280, y ≈ 200–380`): white/cream stone-tile clad pilasters and wall panels, **grey hipped ceramic-tile roof with prominent ridge and wide eaves** (Chinese-style pitched roof over a modern 2-storey strip), dark-framed large upper windows with white spandrel panels, small balcony with dark railing on the middle bay.
- **Exact visible shop signage**:
  - **Yellow fascia with dark italic `Giti` lettering** (`x ≈ 1010–1180, y ≈ 340–360`) — Giti / 佳通轮胎 tyre store.
  - **Long dark-blue/navy fascia** to its right (`x ≈ 1150–1280, y ≈ 335–365`) with a **round white logo disc + yellow/white Chinese characters** and purple/white lettering at far right — **text illegible at z4 resolution** (reads like a local shop/beauty-services fascia; do not invent a name).
  - Distant left edge of the same row (`x ≈ 870–1010`) has a dark shopfront sign, illegible.
- Mature leafy street trees (dense dark-green canopy, larger than the left young plane trees) in front of the shops; a **decorative purple-brown double-arm streetlight with a gold ornamental finial** (stylized bird/leaf shape) at the left edge of the frame (`x ≈ 30–60, y ≈ 250–360`) and repeated along the median far distance.

**Traffic / props.**
- Oncoming **white SUV** (facing camera, eastbound lane) at `(≈720–760, 375–405)`; **silver SUV** moving away at `(≈900–975, 385–415)`; distant cars near the far intersection; parked white cars/vans in front of the right shops; one white car inside the construction site.
- **No pedestrians, no bicycles, no 电瓶三轮篷车 / 老头乐, no bus** visible in this frame.

**Landmark / civic silhouette.** No landmark building in frame; the skyline is construction towers on the left and 2-storey commercial roofline on the right. The 观鱼大街 decorative lamp finials are the only distinctive street furniture motif.

### 1.3 Brutal 3D vs Real-Photo Reality Gaps

Paired 3D `11_county_government.png` (679.72 m away) shows: the hand-sculpted 5-storey symmetrical **鱼台县人民政府** building with red roof sign `鱼台县人民政府`, central flagpoles, huge granite plaza with four square lawn planters + trees, perimeter fence, and rows of flat tan/red-brick generic apartment slabs with uniform tile roofs; blue afternoon sky with cumulus; HUD `谷亭老城街巷 · 向西北`. It is a different place entirely; **the 观鱼大街 east corridor has zero audit-shot coverage in Wave 10**, so the 3D corridor exists only as procedurally generated IR output.

Gaps (real vs 3D corridor):
1. **Construction context 100% missing.** Real left side = live site with dark-blue hoarding carrying `和谐 自由 平等 / 法治 爱国 敬业 诚信 友善`, green dust netting, raw concrete-frame 10–17-storey residential towers, white site fence. The 3D has no construction sites/hoardings/netting/unfinished towers anywhere — only finished generic boxes. The nearest 3D pair instead shows a finished civic plaza with red-tile-roof apartment blocks, totally wrong for this corridor.
2. **Real commercial row missing.** Real right side = 2-storey white stone-tile strip with grey hipped tile roof, dark window frames/balcony, **yellow `Giti` tyre-shop fascia** + dark-blue Chinese fascia, parallel frontage road + green strip + paved apron with parked cars. The 3D has no frontage-road/apron cross-section and no real `Giti` or specific 观鱼大街 businesses — only generic procedural boxes and sign-atlas filler names.
3. **Cross-section mismatch.** Real = wide arterial, 2 lanes each way, double solid yellow, wide asphalt non-motor strip left of a solid white edge line, full-width zebra crosswalk, **no guardrail, no bike-lane icon**. 3D `16_horizon_edge.png` (representative corridor render) = narrower 2-lane-total road with double yellow, dry asphalt, **no zebra**, plus a **light roadside railing** that does not exist in the real photo; sidewalks are grey concrete pavers instead of the real **red-brick paver band**.
4. **Street trees & landscape wrong.** Real = red-brick sidewalk + continuous dark hedge band + young plane trees with **tripod stakes** and pits (brown trunks, no whitewash) on left; mature leafy canopy + landscaped green strip on right; **decorative purple/gold finial double-arm lamps**. 3D = generic grey-paver sidewalk, sparse stylized planes with no stakes/pits/hedge band, simple white double-arm lamps, no finial ornament.
5. **Traffic/props missing.** Real = parked car rows along frontage apron, oncoming white SUV, silver SUV, distant traffic. 3D corridor has generic moving sedans/ebikes and empty apron; no parked car rows on a shop frontage; no construction props.

### 1.4 1:1 Real-Streetview Fidelity Score

**2.50 / 10.00** — the paired 3D frame is the wrong place (679.72 m away) and the 3D corridor style reproduces only the abstract "wide boulevard with trees" idea; the defining real content (construction site + hoarding slogan + unfinished towers, `Giti` commercial row + frontage road/apron, red-brick sidewalk, staked young trees, decorative lamps, full-width zebra) is absent.

### 1.5 Top 3 actionable Wave 12 fixes
1. **[Div-1 · real facades/atlases]** Photograph-derive real facades + signs for 观鱼大街 east: 2-storey white stone-tile / grey hipped-roof commercial strip with the **`Giti` (佳通轮胎) yellow fascia** and the dark-blue Chinese fascia; add a specific construction-site kit: **dark-blue hoarding with the 14-character core-values slogan, green dust netting, raw concrete-frame residential towers** (as a real-facade/micro-scene landmark on the north side).
2. **[Div-2 · road cross-section]** Rebuild 观鱼大街 east: 2 motor lanes each way + double solid yellow + dashed white dividers + solid white edge lines + **wide asphalt non-motor strip** left of the edge line; **full-width zebra crosswalk** at the checkpoint; **red-brick paver sidewalk** band; **green strip + parallel frontage road + hardened shop apron with parked-car bays** on the right; remove the roadside railing that the real corridor does not have.
3. **[Div-4 · trees/props]** Left: young plane trees with **three-leg support stakes/tree pits**, continuous dark hedge band, pale-brown trunks (no whitewash here); right: mature dense street trees + landscaped green strip + **decorative purple/gold-finial double-arm lamps**; add construction props (hoarding, netting, site gate fence, raw frames) and parked white cars/vans along the right apron. (Div-3: replace generic 观鱼大街 boxes with the 2-storey strip + 10–17-storey concrete-frame construction towers; fix setbacks so shops sit behind green strip + frontage road + apron ≈ 15–20 m from the main carriageway.)

---

## Target 2 — `corridor_08` (湖陵二路 北, looking south along 湖陵二路)

### 2.1 Metadata header
- **targetId** `corridor_08` · category `corridor_checkpoint` · corridorName 湖陵二路 北 · roadName **湖陵二路** · world (−95.79, −1100.0) · anchorNote: IR `rd_0003` centerline at z=−1100, looking south along road tangent.
- **GT PNG** `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_08.png` · **paired 3D PNG** `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/16_horizon_edge.png` (nearest audit shot, **90.0 m**, camera **north-facing** — opposite direction from GT).
- **sid** `0901630012210706175134626HM` · **captureDate** `20210706` · **zoomLevel** `4` (z4, 8×4, 4096×2048) · **stationDistM** `7.59` m · **yawDeg** `−175.645` (bearing 175.645° south) · **pitchDeg** `4.0` · **fovDeg** `72.0` · `freshnessViolation` false.

### 2.2 Real Baidu Streetview inventory (native 1280×720 coords)

**Sky & weather.** Heavy **overcast, near-white grey sky** filling `y ≈ 0–330` (flat, no shadows); **wet grey asphalt after rain** with faint sheen and patch seams; humid haze fading the distance; lush saturated greens.

**Road cross-section (southbound camera in the right-hand carriageway).**
- **Double solid yellow centre line** at the left (`(≈0–520, 470–640)` → vanishing point `≈(640, 360)`), separating the northbound carriageway (2 lanes, visible at far left with cars parked along the far side).
- **2 southbound motor lanes**: camera lane + left lane with **white dashed divider** (`≈(340–480, 560–640)` and `≈(400–500, 540–575)`), **solid white right edge line** (`≈(980–1280, 530–640)`), then ~1.5–2 m asphalt shoulder to the kerb + hedge.
- **Zebra crossings**: one across the southbound carriageway at the intersection ahead (`≈(390–510, 425–445)`), a second across the right-hand side road (`≈(820–1050, 430–460)`), and one on the left across the side street (`≈(180–300, 440–470)`).
- **No 机非隔离护栏** on either side; **no painted 非机动车道标线/bike-lane icons** visible; separation from the footway is hedge + kerb.
- **Left intersection corner**: a wide wet **hardened paved apron** wrapping the corner (`x ≈ 0–430, y ≈ 430–520`) lined with **yellow-and-black striped cylindrical bollards** (~8–10, ~0.8 m tall, black bases) along the corner radius, plus a small **dark red/black kiosk/booth** (recycling/guard box, `x ≈ 155–175, y ≈ 420–445`); beyond it a green lawn corner with hedges/trees and a side street with parked cars.
- **Right side**: continuous **giant rounded clipped hedge mounds** (~1.2–1.5 m, `x ≈ 900–1280, y ≈ 430–520`) along the kerb, then a **dense continuous wall of tall trees (poplars 杨树 + broadleaf camphor/locust, 15–20 m)** filling `x ≈ 700–1280, y ≈ 130–430` — clearly **whitewashed lower trunks (涂白 bands ~1.0–1.2 m)** on multiple trunks (`x ≈ 980–1180, y ≈ 355–440`); behind the hedge line a paved sidewalk/apron with **parked electric scooters/e-bikes**, an **enclosed pink/red-and-blue e-trike (篷车)** used as a shaded seat, and **residents sitting on stools** under the trees (`x ≈ 1090–1280, y ≈ 400–465`); a **white/grey notice board on posts with a round green-black emblem + dark Chinese text** (illegible at z4) at `x ≈ 1200–1280, y ≈ 385–425`; slim **white single-arm streetlight poles**.

**Left-side campus / civic complex.**
- A **3–4-storey white/light-grey building with red-brown hipped ceramic-tile roofs and wide eaves**, rows of windows, a small **roof cupola/vent** (`x ≈ 400–620, y ≈ 320–400`) — a school/campus-type complex with further red-roofed wings behind (`x ≈ 300–440`).
- A large **5-storey grey-white flat-roof institutional block** behind/left (`x ≈ 90–280, y ≈ 330–400`) with many window bays.
- A **tall dark-blue vertical campus pylon** (`x ≈ 462–478, y ≈ 335–410`): white round emblem at top, two vertical columns of white Chinese text and a `〈` chevron at the lower part — **text illegible at z4** (do not invent a name).
- Trees (camphor/plane) around the campus; parked cars along the far side street; a tall slim streetlight at the corner.

**Centre distance.**
- The road runs straight south into hazy distance with tree rows both sides.
- **Two tall beige/grey high-rise residential towers (~25–30 storeys)** + another slab to their right and mid-rise blocks in haze (`x ≈ 575–650, y ≈ 300–380`).
- A **green highway/crossroads direction sign** on a pole at the right (`x ≈ 675–710, y ≈ 355–380`): dark-green board, white crossroads diagram with left/right branch blocks and an **orange/red triangular warning** at the right edge — text illegible.
- A tall **blue-top streetlight/mast** near the right intersection (`x ≈ 735–745, y ≈ 320–430`); a blue road sign far in the distance.

**Traffic / props.**
- Two **white sedans** ahead (one in the camera's right lane `≈(620–665, 420–475)`, one in the left lane `≈(655–690, 410–455)`); distant queue of cars near the next junction.
- An **e-scooter/moped rider in a white shirt and dark trousers** riding near the centre line (`≈(455–495, 430–490)`), heading away (south).
- Parked e-scooters (several), an enclosed e-trike and seated people on the right apron; a white car behind the hedge further ahead; no bus visible; no moving 电瓶三轮篷车.

### 2.3 Brutal 3D vs Real-Photo Reality Gaps

Paired 3D `16_horizon_edge.png` (90 m north, looking **north**): blue afternoon sky with cumulus; dry dark asphalt; 4-lane road (2 each way) with double yellow + dashed white lines; wide light-grey concrete-paver sidewalks; a **light-yellow/white roadside railing** along the left carriageway edge; sparse stylized plane trees with brown trunks and tree pits; plain white double-arm streetlights; mid-ground cross street; beyond it a **flat bright yellow-green checkerboard farmland horizon** dotted with repeated low red-roofed houses, rows of cypress/poplar windbreak trees, and a yellow-beige ground plane to the horizon; HUD `湖陵二路 · 向北`. No campus, no high-rises, no poplar wall, no people.

Gaps (real vs 3D):
1. **Campus + intersection landmark missing.** Real left side = red-roofed white 3–4-storey campus complex + 5-storey grey institutional block + **blue vertical campus pylon with round emblem** + intersection corner with **yellow-black striped bollards**, red kiosk, wide paved corner apron and lawn. The 3D at (−95.79, −1100) looking south shows none of this; the paired shot's north view shows a bare crossroad and farmland.
2. **High-rise skyline missing.** Real distance = two ~25–30-storey beige/grey residential towers + mid-rise blocks in haze; 3D horizon = uniform low red-roofed houses + cypress rows (the 3D north edge effectively dead-ends into farmland/horizon at z ≈ −1100..−1200).
3. **Right-side tree wall, whitewashed trunks, hedge mounds, sidewalk life missing.** Real right = 15–20 m poplar/broadleaf wall with **white-painted lower trunks (涂白)**, giant rounded hedge mounds, parked e-scooters + **enclosed e-trike (篷车)**, seated residents, white notice board with round logo, slim white single-arm lights. 3D right = sparse stylized plane trees (brown trunks, no whitewash), no hedge mounds, empty grey-paver sidewalk, no e-trikes/people/sign board.
4. **Road surface & markings wrong.** Real = wet grey post-rain asphalt, 2 lanes each way with double solid yellow + dashed white + solid white right edge line, **zebra crossings** at the junction and side roads, wide wet corner apron with bollards, **no guardrail, no bike-lane icon**. 3D = dry asphalt, no zebra, **adds a left-side roadside railing** not present in GT, no corner apron/bollards, no wet sheen.
5. **Traffic / signs / props missing.** Real = 2 white sedans, e-scooter rider mid-road, distant queue, **green crossroads direction sign** with white diagram + orange triangle, blue-top tall mast, white notice board, far blue sign. 3D = empty road (no traffic in the paired frame), no green/blue signs, no e-scooter rider.
6. **Weather/lighting mismatch.** Real = flat overcast post-rain (no shadows, wet road, hazy depth); 3D = bright blue-sky afternoon with hard shadows and saturated dry surfaces. (Audit shot is `afternoon` preset, but the 1:1 match to the 2021-07-06 capture is poor.)

### 2.4 1:1 Real-Streetview Fidelity Score

**3.00 / 10.00** — the same road is recognizable (4-lane double-yellow 湖陵二路 with tree rows and sidewalks, partially matching cross-section) but the paired frame faces the wrong direction, the defining campus/pylon/bollard intersection, high-rise skyline, tall whitewashed-trunk poplar wall + hedge mounds, e-trikes/people, direction sign and overcast post-rain mood are all absent, and the 3D north edge shows flat farmland where real Yutai has a dense urban campus.

### 2.5 Top 3 actionable Wave 12 fixes
1. **[Div-3 · buildings/setbacks/landmarks]** Add the real 湖陵二路 north campus landmark on the west side: 3–4-storey white walls + red-brown hipped tile roofs with eaves/cupola, 5-storey grey institutional block behind, **dark-blue vertical pylon with round white emblem + vertical text**, and the two ~25–30-storey beige/grey towers + mid-rise blocks on the southbound skyline; stop the 3D north edge from dead-ending into farmland at z ≈ −1100..−1200. Also re-anchor the corridor audit shot so a **southbound** view from (−95.79, −1100) exists.
2. **[Div-4 · trees/whitewash/vehicles/props]** Replace the sparse brown-trunk planes on the right with a continuous **tall poplar/broadleaf wall (15–20 m) + giant rounded hedge mounds + whitewashed lower trunks (涂白 ~1.1 m)**; add parked e-scooters, an **enclosed e-trike (篷车)**, seated residents, the **green crossroads direction sign** (white diagram + orange triangle), the white notice board with round logo, slim single-arm lights and the tall blue-top mast; add the e-scooter rider and white sedans.
3. **[Div-2 · road cross-section]** Match the real cross-section: 2 motor lanes each way, double solid yellow + white dashed dividers + solid white right edge line, large **zebra crossings** at the junction and side roads, **wide hardened corner apron with yellow-black striped bollards + red kiosk** at the left intersection, remove the left roadside railing absent in GT, and add a **wet post-rain asphalt** material (with Div-5: overcast/flat-grey lighting preset, wet sheen, soft-shadow/haze) for this north checkpoint.

---

## Summary table

| Target | Corridor | sid | captureDate | zoom | freshViolation | stationDistM | GT PNG | Paired 3D PNG | 1:1 Fidelity |
|---|---|---|---|---|---|---|---|---|---|
| `corridor_07` | 观鱼大街 东 | `0901630012210705175600639HM` | `20210705` | 4 (z4 8×4) | false | 11.93 m | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_07.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` (679.72 m, **not this corridor**) | **2.50 / 10.00** |
| `corridor_08` | 湖陵二路 北 | `0901630012210706175134626HM` | `20210706` | 4 (z4 8×4) | false | 7.59 m | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_08.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/16_horizon_edge.png` (90.0 m, **north-facing vs GT south**) | **3.00 / 10.00** |

**QA-15 verdict**: both corridors are **far from real 1:1**; the most severe structural gaps are (a) zero 3D audit coverage and wrong-place pairing for 观鱼大街 east, (b) missing north-campus landmark / high-rise skyline / tall whitewashed poplar wall with e-trike sidewalk life, (c) missing real construction-site, commercial-row (`Giti`) and frontage-road/apron content, and (d) road cross-section/props/weather mismatches (missing zebra crossings/aprons, spurious railing, dry blue-sky vs wet overcast).
