# QA-1 Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth Gap Audit — Slot 01 (Shots 01 & 02)

**Auditor:** QA-1 (Division 6, GEMINI-N-Accept-6, resident visual QA) · **Project:** `/Users/bytedance/project/bike-around-yutai`
**Scope:** 1:1 reality-gap audit of Shots 01 & 02 (`湖陵二路出生点 · 孝贤广场旁`) against the **real Baidu Street View 2021-07** panorama perspective render at the nearest 2021 station.
**Discipline:** zero tracked repo files edited; `dist/` and port 4188 untouched; no builds, no browsers. Writes: the two GT PNGs, `meta/slot-01.json`, this report; read-only inspection + lossless crops under `/tmp/qa-wave12-slot-1-crops/` (scratch).
**Note on scoring:** the 1:1 Fidelity Score below measures **how closely the 3D frame reproduces the real 2021 place** — it is NOT the Wave 10 internal polish rubric (where the same frames scored 8.36 / 8.42 for craft). A generic-good-looking scene can still be a poor match to the real Yutai street.

---

## 0. Fetch / metadata verification

Command run (verified fetcher, read-only against repo/cache):

```
/Users/bytedance/project/bike-around-yutai/.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets shot_01,shot_02 --slot 01
```

Output: `[gt] shot_01 -> shots/gt_shot_01.png | sid=0901630012210706175342616HM date=20210706 timeline=['202107','201603'] zoom=z4(8x4) size=1280x720 stationDist=16.1m moveDir=175.75 policy=nearest_2021_within_120m freshViolation=False lum=147.04 nonBlack=0.9998`
`[gt] shot_02 -> shots/gt_shot_02.png | sid=0901630012210706175342616HM date=20210706 zoom=z4(8x4) size=1280x720 stationDist=15.64m moveDir=175.75 lum=122.0 nonBlack=0.9997`
`[slot 01] wrote meta/slot-01.json (2 ok, 0 failed)`

| Field | shot_01 | shot_02 |
|---|---|---|
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_01.png` (1280×720, 980,133 B, 22:15:03) | `/tmp/yutai-real-streetview-gt/shots/gt_shot_02.png` (1280×720, 1,133,478 B, 22:15:04) |
| 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/01_spawn_first_person.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/02_spawn_third_person.png` |
| `sid` | `0901630012210706175342616HM` | same pano |
| `captureDate` / timeline | `20210706` (2021-07); older epoch 201603 | `20210706`; 201603 |
| `zoomLevel` / grid / pano | 4 / 8×4 / 4096×2048 (z4) | 4 / 8×4 |
| `freshnessViolation` | **false** | **false** |
| `stationDistM` | **16.10 m** | **15.64 m** |
| station road / world | 孝贤大道 / (−9.76, −102.26), device height 2.32 m, pitch 1.41°, roll 0.55° | same station |
| `epochPolicy` / fallback | nearest_2021_within_120m / false | same |
| target pose | yaw −175.98° (bearing 175.98°), pitch −0.776°, fov 72.0°, camH 1.52 m, world (−23.927, −94.614) | yaw −165.953° (bearing 165.953°), pitch −13.178°, fov 58.0°, camH 2.437 m, world (−25.167, −99.573) |
| renderStats | meanLum 147.04, nonBlack 0.9998, nonWhite 0.9057 | meanLum 122.0, nonBlack 0.9997 |

**Pose caveats (read before comparing):**
1. The nearest 2021 station is **~16 m south** of the 3D spawn pose; the GT perspective is projected from the station (pano is static, so the composited view is a real southbound view along the same corridor).
2. In the 3D scene (`src/main.ts:305–320`) the 湖陵二路 roadway is **15 m wide** with a **dedicated 3.0 m 非机动车道 each side** and the spawn is at `RIGHT_LANE_OFFSET_M = 5.5 m` right of the double-yellow — i.e., the 3D camera sits **in the bike lane, ~1.0 m from the right kerb**. The real photo's camera (Baidu survey car) is in the **innermost motor lane next to the central guardrail**, ~1.8–2.5 m right of the centre line. Part of the lateral composition drift follows from that ~3–3.5 m cross-section offset.
3. Both real frames include **Baidu capture artifacts** that are NOT scene content: blue survey-car hood + `Baidu 百度` + paw logo bottom-centre (`gt01 ≈ (350–930, 600–720)`, `gt02 ≈ (330–1200, 530–720)`) and a `©Baidu` road watermark (`gt01 ≈ (415–440, 568–588)`, `gt02 ≈ (1000–1035, 495–515)`). Do not model them.
4. The 3D handlebar/cycling computer (01) and rider/bike (02) are the player rig, not part of the environment. In 01 the player rig coincidentally occupies the same bottom-centre zone as the Baidu hood in the GT.

---

## 1. Shot 01 — `shot_01` (`01_spawn_first_person.png`)

### 1.1 Metadata header
- **targetId:** `shot_01` · **title:** 湖陵二路出生点 · 孝贤广场旁 · 第一人称 · kind `spawn`
- **GT PNG:** `/tmp/yutai-real-streetview-gt/shots/gt_shot_01.png` — **3D PNG:** `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/01_spawn_first_person.png`
- **sid** `0901630012210706175342616HM` · **captureDate** `20210706` · **zoomLevel** 4 (z4, 8×4, 4096×2048) · **stationDistM** 16.10 · **stationRoadName** 孝贤大道 · **moveDir/heading** 175.75°
- **yawDeg** −175.98 · **pitchDeg** −0.776 · **fovDeg** 72.0 · camH 1.52 m · world (−23.927, −94.614) · expectedEpoch 2021-07 · freshnessViolation false

### 1.2 Real Baidu Streetview inventory (native 1280×720 px coords)

**Sky & weather.** Solid overcast, near-white grey sky filling y ≈ 0–300 (luma ~225–240 at the horizon band); flat diffuse light, **no cast shadows** anywhere; muted, low-contrast palette; greens deep/dark rather than saturated.

**Road cross-section (the signature of this street).**
- **Centre median: a bronze/red-brown steel guardrail with Chinese 回纹 (key-fret) lattice panels** — ~1.0–1.1 m tall, square posts ≈1.4 m spacing with small pyramid/ball caps, each post standing on a **black rubber/concrete base block** (~40×25 cm). Runs from foreground `(240–700, 500–720)` to the vanishing area `≈(620–645, 440–470)`. **Double solid yellow lines** run beneath/beside the fence bases (dull ochre-yellow; visible `(250–420, 540–720)` and along the fence line to the distance).
- **3 motor lanes in the camera's (southbound) direction**, not 2: camera lane (innermost, next to guardrail, red VW sedan ahead at `(642–672, 375–402)`), **dashed white lane line #1** through `(700–745, 410–470)`, lane 2 (silver VW sedan at `(735–797, 383–430)`), **dashed white lane line #2** through `(843–937, 448–492)`, lane 3 (outer), **solid white edge line** from `(800, 410)` to `(1267, 527)` along the hedge.
- **Northbound carriageway: also 3 lanes** — white Ford Kuga SUV in lane 1 `(35–235, 388–480)`, white BYD NEV sedan (green new-energy plate) `(455–545, 380–445)`, dark grey sedan `(532–572, 380–410)`, silver MPV `(570–587, 385–400)`, parked/queued cars beyond.
- **No 机非隔离护栏 along the kerbs** and **no marked 非机动车道 (bike lane) line or bike-lane icons/symbols visible** in this stretch — separation from the footway is the kerbside clipped hedge.
- Road surface: smooth, worn, **light-mid grey asphalt** with faint patch seams, fine grain (no coarse aggregate flecks reading at 1×); kerb = plain light-grey concrete; there is a narrow concrete gutter strip at the hedge base `(983–1267, 487–530)`.

**Kerbside greenery & street trees.**
- **Right kerb:** **continuous clipped boxwood hedge**, ~0.8–0.9 m tall, slightly irregular clumps, on a **brown mulch/soil strip** behind a light-grey kerb — runs `(820–1280, 440–490)`; a second hedge row sits further back at the hoarding base.
- **Left kerb:** same continuous clipped hedge on the far side `(0–500, 420–470)` with a mulch strip.
- **Street trees:** slender, dense-crowned, **pinnate/feathery-leaved street trees** (国槐/白蜡/栾树-type), crown base ~2.8–3.2 m, total height ~7–10 m, spacing ~6–8 m, forming a near-continuous dark-green tree wall on both sides; trunks slim (≈20–25 cm) dark grey-brown, and **the lower ~1.0–1.2 m is whitewashed (树干涂白)** — crisp bright white band with grey mottling: confirmed at `(1173–1197, 380–423)` (right, 6× zoom) and `(1040–1055, 385–412)`; matching white bands on the left-side trees in 02 (`(482–500, 233–253)`).

**Right side (east) frontage — what is actually there.**
- Behind the hedge: a **tree-shaded hardened concrete/asphalt apron (门前硬化坪 / parking apron)** ~7–9 m deep with **a parked white sedan** at `(1007–1106, 383–422)`.
- Behind the apron: a **dark-green (near-black-green) construction hoarding (施工围挡)**, ~2.2–2.6 m tall, running `x ≈ 900–965` and `x ≈ 1050–1255`, `y ≈ 348–450`, with **two small white/blue notice boards** fixed on it at `(1150–1180, 358–380)` (blurred, text illegible at z4).
- **No residential walkups, no shopfronts, no notice-board frieze, no tiled pavement, no tactile strip are visible on the right side in this frame.** Only tree tops behind the hoarding.

**Left side (west) frontage.**
- Kerb → clipped hedge → **~3–4 m grey concrete footway** → a **pale-green/cream ornate low fence/balustrade** (carved-panel park fence, ~0.8 m) set back ~4–5 m from the kerb at `(110–230, 386–402)` → dense trees and plaza greenery behind.
- On the footway: **blue "P" parking sign** (blue panel, white P + side bar) at `(40–68, 372–384)`; an **old cargo tricycle (三轮车/篷式三轮)** with pale cab frame and rusty flatbed at `(0–22, 372–420)`; a pedestrian in pink at `(44–60, 383–415)`; a **seated e-scooter rider + child in purple** at `(68–92, 388–420)`.
- **The 孝贤阁 pavilion / red-column gate wall / open lawn are NOT visible** in the real frame — the left side is a tree wall over the ornate fence; only tiny red banner/sign fragments appear through the foliage (see Signs).

**Street furniture & signage (exact, as far as z4 permits).**
- **Magnolia-cluster street lamps (玉兰灯):** tall taupe/grey poles with a flared **5-petal candelabra crown + taller central bud**, each arm topped by a white/cream oval globe (~6 globes per fixture): large twin-side lamps at left `(415–455, 190–290)` and right `(803–848, 170–270)`; smaller 玉兰灯 along the median at `(553–572, 287–322)`, `(700–731, 290–335)` and repeating to the vanishing point. A round dish/mirror object sits at `(715–727, 290–303)`.
- **Blue 2-column guidance/parking sign** on the right verge at `(770–787, 339–360)`: vertical blue panel, white header with a dark icon, **two columns of white text** — **illegible at z4 (each glyph ≈2 px)**; do not fabricate its wording.
- **Blue overhead direction sign** far-left at `(582–600, 327–340)` (illegible, blurred).
- **Cantilever monitoring/traffic gantry** across the road in the distance at `(656–732, 317–333)`.
- **Distant landmark:** a **mid-rise under construction wrapped in scaffold/sheeting with a tower crane** rising at the road's vanishing point `(660–690, 315–365)`.
- Red/white striped barrier panel on the median at `(607–617, 386–405)`.
- **Legible text in frame:** the single blue **`P`** parking sign (left footway, both frames). **No shop name, no institution name, no readable Chinese word is legible in either GT frame at z4** — every other text-bearing surface (right blue sign, overhead blue sign, hoarding notices, red fragments behind trees) is below legibility threshold. Baidu hood branding `Baidu 百度` and `©Baidu` watermark are capture artifacts.

**Traffic & activity.**
- White **Ford Kuga/Escape** SUV oncoming (blue plate); **white BYD NEV sedan with green plate**; **dark grey sedan**; **silver MPV**; **red VW sedan**; **silver VW sedan**; a 7th/8th white car queued beyond the green-plate BYD; parked white sedan on the right apron; cars visible far down the left kerb.
- Two-wheelers: cargo tricycle + e-scooter with adult rider and child; 2 walking pedestrians on the left footway (pink top; dark top). No bus in frame.

### 1.3 Brutal 3D vs real-photo reality gaps — Shot 01

| # | Element | Real GT (2021-07-06) | 3D Wave 10 (`01_spawn_first_person.png`) | Severity |
|---|---|---|---|---|
| 1 | Centre median | Bronze 回纹 lattice guardrail ~1.05 m on black base blocks over double yellow, running full length | **No guardrail at all** — open double-yellow lines only | **P0 identity gap** |
| 2 | Lane count / width | **3 + 3 motor lanes** (~21–23 m carriageway) | **2 + 2 motor lanes** (motor half-width 4.5 m per `src/main.ts:316–317`) + 3 m bike lane each side | P0 |
| 3 | Bike lane | None marked in this stretch (no line, no icons) | Dedicated 3.0 m 非机动车道 with solid boundary line; spawn camera sits in it | P1 |
| 4 | Street lamps | **玉兰灯** 6-globe magnolia candelabra, both curbs + median, every ~30 m | Generic grey single-arm cobra-head lamps on plain poles | **P0 identity gap** |
| 5 | Street trees | Slender pinnate-leaved street trees ~7–10 m, spacing 6–8 m, **lower 1.0–1.2 m whitewashed** | Massive mottled-bark Platanus with Y-forks (no whitewash), spacing ~8–10 m, dark square tree pits | P0 |
| 6 | Right kerb strip | Continuous clipped boxwood hedge 0.8–0.9 m + brown mulch strip + concrete gutter/kerb | Discrete hedge boxes + tree pits + **light brick pavers + bright yellow tactile strip** | P1 |
| 7 | Right frontage | **Dark-green ~2.4 m construction hoarding with 2 white/blue notices + 7–9 m hardened concrete apron with a parked white sedan**, trees behind | **Fabricated**: 3-storey cream walkup row with notice-board frieze, blue awning, 3-storey house with grey hip roof, conifer, low red wall, shrubs — none of it exists here | **P0 fabricated frontage** |
| 8 | Left frontage | Kerb → hedge → 3–4 m grey footway → **pale-green/cream ornate park fence set back 4–5 m** → tree wall; red banner fragments behind trees | White picket fence planted **at the kerb line**, open bright-green lawn, **oversized 孝贤阁 pavilion + red-column gate wall** dominating left-centre `(150–260, 270–340)`; no footway | P0 (depth/staging invented) |
| 9 | Traffic | ≥8 moving cars in frame (Ford Kuga SUV, white BYD NEV green plate, grey sedan, silver MPV, red VW, silver VW, queued cars) + parked white sedan | **Zero vehicles** on the entire road/verge | **P0 empty road** |
| 10 | Two-wheelers / pedestrians | Cargo tricycle (篷式三轮), e-scooter w/ adult + child, 2 pedestrians on left footway | None on left; no tricycle, no scooter anywhere | P1 |
| 11 | Signage | Blue `P` parking sign (left), blue 2-column guidance sign (right), blue overhead sign (far left), hoarding notices, red/white median panel | None of these; only invented notice boards on the walkups + game HUD/minimap | P1 |
| 12 | Sky / light | Overcast, flat diffuse, near-white sky, **no cast shadows**, muted saturation | Bright blue sky + cumulus, hard crisp sun shadows, saturated greens, warm cream facades | P0 (mood flip) |
| 13 | Distance / horizon | Scaffolded mid-rise under construction + **tower crane**, cantilever gantry, overhead blue sign, continuous 玉兰灯 line | Brick mid-rise + generic trees/fence receding; no crane, no gantry, no lamp line | P1 |
| 14 | Sidewalk material | Plain grey concrete/asphalt footway, grey concrete kerb | Light grey brick-pattern pavers + yellow tactile strip | P2 |
| 15 | Asphalt | Light-mid grey, worn, smooth grain | Dark charcoal with white aggregate flecks | P2 |
| 16 | Capture artifacts | Baidu blue hood bottom-centre + ©Baidu watermark (ignore) | Handlebar/computer/HUD/minimap = gameplay rig (ignore for fidelity) | — |

**Keep (what genuinely matches):** double-yellow centre lines; white dashed lane lines + solid edge line; grey asphalt; tree-lined boulevard on both sides; low green boundary on the left; `2021-07` epoch alignment; HUD road name 湖陵二路 ↔ real station road 孝贤大道 (renamed section — consistent with the project's own real-facade naming).

### 1.4 1:1 real-streetview fidelity score — Shot 01

| Sub-dimension | Weight | Score | Justification (brutal) |
|---|---:|---:|---|
| Road cross-section & markings | 25 % | **3.50** | Marking vocabulary + double yellow match; missing 回纹 median guardrail, 1 lane per side, real 3-lane scale; invented bike lane |
| Roadside greenery & street trees | 20 % | **4.00** | Both sides are tree-lined + hedged; species, scale, **no whitewash**, hedge form, kerb strip all wrong |
| Street furniture & signage | 15 % | **2.50** | 玉兰灯 missing (the street's signature), no real signs, generic cobra lamps |
| Built frontage & landmarks | 20 % | **2.50** | Right side fabricated residential; left pavilion/gate over-prominent & wrongly staged; real hoarding/apron/tree wall absent |
| Vehicles, two-wheelers & people | 10 % | **1.00** | Zero vehicles; no tricycle/scooter; no left footway pedestrians |
| Atmosphere & light | 10 % | **2.50** | Blue sunny sky + hard shadows vs overcast flat light |
| **Weighted 1:1 fidelity** | 100 % | **2.90** | 0.25·3.5 + 0.20·4.0 + 0.15·2.5 + 0.20·2.5 + 0.10·1.0 + 0.10·2.5 = 0.875+0.800+0.375+0.500+0.100+0.250 = **2.900** |

### 1.5 Top 3 actionable Wave 12 fixes — Shot 01
1. **`Div-2` Road cross-section & median:** widen the spawn corridor to **3 motor lanes per direction** (≈3.4–3.5 m lanes; ~21–23 m carriageway), drop/demote the 3 m marked bike lane in this stretch (or make it an unmarked shoulder), and model the **bronze 回纹 Chinese-lattice central guardrail** (~1.05 m, posts ~1.4 m, pyramid caps, black base blocks, double-yellow beneath, occasional red/white reflective panel) plus **continuous clipped hedge + brown mulch strip + concrete gutter** on both kerbs (remove the yellow tactile strip here).
2. **`Div-4` Trees, whitewash, 玉兰灯, traffic & props:** replace the big Platanus with **slender pinnate-leaved street trees (~7–10 m, 6–8 m spacing) with whitewashed lower trunks (1.0–1.2 m)**; build the **玉兰灯 multi-globe candelabra lamp** (taupe pole, 5 petal arms + central bud, white oval globes) on both curbs + median every ~30 m; add real traffic (white SUV oncoming, white NEV sedan w/ green plate, red + silver VW sedans, grey sedan, silver MPV, parked white sedan on the apron) and left-footway props (cargo tricycle 篷式三轮, e-scooter + rider + child, 2 pedestrians).
3. **`Div-1`/`Div-3` Spawn frontage correction:** replace the right-side notice-board walkups / 3-storey house / conifer / red wall with the **2021 GT reality — tree-shaded hardened concrete apron + ~2.4 m dark-green construction hoarding with two small white/blue notice boards** (the W9–W11 roof-kit effort is aimed at buildings that do not exist on this block; move roof kits to streets where walkups really front the road). Left side: add the **3–4 m grey footway**, set the **pale-green/cream ornate park fence back ~4–5 m**, push 孝贤阁 much further back/behind the tree wall, log the real signage (blue `P` sign left; blue 2-column guidance sign right — placeholder glyphs only, **no fabricated Chinese**), and add the distant scaffolded mid-rise + tower crane + cantilever gantry. Optional `Div-5`: add an overcast-diffuse lighting preset option so a fidelity view is not sunny blue sky.

---

## 2. Shot 02 — `shot_02` (`02_spawn_third_person.png`)

### 2.1 Metadata header
- **targetId:** `shot_02` · **title:** 湖陵二路出生点 · 孝贤广场旁 · 第三人称追尾视角 · kind `third`
- **GT PNG:** `/tmp/yutai-real-streetview-gt/shots/gt_shot_02.png` — **3D PNG:** `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/02_spawn_third_person.png`
- **sid** `0901630012210706175342616HM` · **captureDate** `20210706` · **zoomLevel** 4 (z4, 8×4, 4096×2048) · **stationDistM** 15.64 · **stationRoadName** 孝贤大道 · **moveDir/heading** 175.75°
- **yawDeg** −165.953 · **pitchDeg** −13.178 · **fovDeg** 58.0 · camH 2.437 m · world (−25.167, −99.573) · expectedEpoch 2021-07 · freshnessViolation false
- Same panorama as Shot 01 (same `sid`), lower pitch / narrower FOV → more foreground road and guardrail detail visible.

### 2.2 Real Baidu Streetview inventory (native 1280×720 px coords)

**Sky & weather:** identical overcast, flat, near-white (top band y ≈ 0–200, luma ~180–230); no cast shadows; muted colour.

**Median guardrail (foreground hero of this frame):** bronze/red-brown steel 回纹 lattice fence, ~1.05 m tall, square posts with caps on black base blocks, running `(0–600, 420–720)` into the distance; double yellow beneath `(270–560, 560–720)`; **red/white warning panel** attached to a panel at `(709–722, 256–278)`; a slimmer inner guardrail line visible further on.

**Road cross-section:**
- Camera lane (next to guardrail): **red VW sedan** at `(760–800, 240–278)`.
- Dashed white lane line #1 → lane 2 (**silver VW sedan** `(890–980, 250–305)`).
- Dashed white lane line #2 → lane 3 (outer) → **solid white edge line** `(955, 480)`→`(1150, 400)` → kerb.
- Northbound: **white BYD NEV sedan (green plate)** `(522–628, 253–325)`; **dark grey sedan** `(620–660, 240–280)`; **silver MPV** `(665–700, 225–250)`; **white Ford Kuga SUV** `(90–332, 262–355)`; more cars to the horizon (`(800–830, 225–260)`).
- Surface: light-mid grey smooth asphalt; grey concrete kerb; concrete gutter strip at hedge base; **no bike-lane marking, no 机非隔离护栏**.

**Right kerb & frontage:**
- Continuous **clipped boxwood hedge** (irregular clumps, 0.8–0.9 m) from `(940–1280, 280–420)` on a **brown soil strip** behind the concrete kerb.
- Behind the hedge: grey hardened apron with **parked cars** — white car `≈(1030–1075, 235–255)`, dark car `≈(1070–1105, 240–258)`.
- **Dark-green construction hoarding** behind the apron: `(1003–1073, 170–240)` and `(1160–1274, 170–240)`.
- **Blue 2-column guidance/parking sign** on the verge at `(952–973, 188–222)` (white header icon + two columns of white text — **illegible at z4**).
- Street trees: slim dark trunks, **whitewashed lower 1.0–1.2 m** confirmed at `(1130–1147, 217–252)` (and `(1033–1047, 210–233)`), dense pinnate foliage behind.

**Left kerb, footway & frontage:**
- Clipped hedge along the left kerb `(0–340, 283–345)` on a mulch strip; concrete kerb `(0–340, 340–365)`; grey concrete footway.
- Footway props: **cargo tricycle with pale cab frame + rusty flatbed** `(0–63, 205–280)`; **blue `P` parking sign** `(76–111, 225–242)`; **pedestrian in pink** `(78–100, 245–283)`; **seated e-scooter rider + child in purple** `(103–135, 260–288)`.
- **Pale-green/cream ornate park fence/balustrade** set back behind the footway `(150–420, 240–262)` with trees behind.
- **Red vertical banners/panels** behind the left tree line at `(482–515, 225–250)` (two), plus a **red signboard with yellow text** far behind trees `≈(357–385, 218–235)` (illegible at z4).
- **No 孝贤阁 pavilion / gate wall / lawn** visible on the left in the real frame — tree wall + fence + banners only.

**Distance / horizon:** **overhead blue direction sign** `(681–712, 172–198)` (illegible); **cantilever gantry** in the far distance; **玉兰灯** lamps along the median/right at `(727–732, 177–197)` etc.; **scaffolded mid-rise under construction + tower crane** at `(800–815, 180–220)` and crane mast `≈(755–765, 177–215)`.
**Legible text:** blue `P` sign only; all other text below z4 legibility. Capture artifacts: Baidu hood bottom-centre + `©Baidu` watermark.

### 2.3 Brutal 3D vs real-photo reality gaps — Shot 02

| # | Element | Real GT (2021-07-06) | 3D Wave 10 (`02_spawn_third_person.png`) | Severity |
|---|---|---|---|---|
| 1 | Centre median | Bronze 回纹 lattice guardrail in the near foreground (huge, `(0–600, 420–720)`) on double yellow + red/white warning panel | **No guardrail**; open double-yellow lines only → the 3D foreground left is empty asphalt | **P0 identity gap** |
| 2 | Lane count | **3 + 3 motor lanes** | **2 + 2 motor lanes** + 3 m bike lane each side | P0 |
| 3 | Street lamps | **玉兰灯** 6-globe candelabra lamps along median + curbs | Generic grey cobra-head poles only | **P0 identity gap** |
| 4 | Street trees | Slender pinnate-leaved trees, **whitewashed lower trunks 1.0–1.2 m** | Big Platanus with Y-forks, mottled bark, no whitewash, dark tree pits | P0 |
| 5 | Right kerb strip | Continuous clipped hedge + mulch strip + concrete kerb | Discrete hedge boxes, tiled pavers, **bright yellow tactile strip**, tree pits | P1 |
| 6 | Right frontage | **Dark-green construction hoarding + hardened apron with parked cars + trees**; no buildings | **Fabricated** 3-storey cream walkup row + notice-board frieze + blue awning + far brick residential | **P0 fabricated frontage** |
| 7 | Left frontage | Hedge → footway (tricycle, `P` sign, scooter+child, 2 pedestrians) → **pale-green ornate fence set back** → tree wall + red banners | White picket fence at kerb line + open lawn + red/gold 孝贤阁 pavilion + compound wall + stone bollards; no footway, no footway props | P0 |
| 8 | Traffic | ≥8 vehicles incl. white Ford Kuga SUV, white BYD NEV (green plate), dark grey sedan, silver MPV, red VW, silver VW, parked cars on apron | **Zero vehicles**; only the cyclist player | **P0 empty road** |
| 9 | Two-wheelers / people | Cargo tricycle (篷式三轮), e-scooter + adult + child, 2 pedestrians on left footway | 2–3 distant pedestrians on the right sidewalk only; no tricycle, no scooter | P1 |
| 10 | Signage | Blue `P` sign (left), blue 2-column guidance sign (right `(952–973, 188–222)`), overhead blue sign, hoarding notices, red/white median panel, red banners | None; only invented notice boards on walkups; HUD/minimap overlay | P1 |
| 11 | Sky / light | Overcast flat, no shadows, muted | Blue sky + cumulus, hard crisp shadows (rider + bike shadow), saturated greens | P0 (mood flip) |
| 12 | Distance | Cantilever gantry, scaffolded mid-rise + tower crane, 玉兰灯 line, overhead blue sign | Brick tower + trees/fence receding; no crane/gantry | P1 |
| 13 | Sidewalk / asphalt | Grey concrete footway + kerb; light-mid grey smooth asphalt | Brick pavers + yellow tactile strip; dark charcoal asphalt w/ aggregate flecks | P2 |
| 14 | Player rig | Baidu hood bottom-centre (capture artifact — ignore) | Cyclist + bike + SDF shadow (gameplay, fine) | — |

**Keep (matches):** double-yellow; dashed + solid white lines; grey asphalt; tree-lined both sides; hedges both sides; left park boundary fence concept; dense green corridor feel; 2021-07 epoch.

### 2.4 1:1 real-streetview fidelity score — Shot 02

| Sub-dimension | Weight | Score | Justification (brutal) |
|---|---:|---:|---|
| Road cross-section & markings | 25 % | **3.50** | Same as 01 — foreground guardrail absent, 2+2 vs 3+3, invented bike lane |
| Roadside greenery & street trees | 20 % | **4.00** | Tree-lined + hedged both sides true; species/whitewash/hedge form wrong |
| Street furniture & signage | 15 % | **2.50** | 玉兰灯 missing; no real signs; generic lamps |
| Built frontage & landmarks | 20 % | **2.50** | Right hoarding+apron+parked cars fabricated away; left pavilion staged wrongly; footway missing |
| Vehicles, two-wheelers & people | 10 % | **1.50** | Two distant walkers on right sidewalk exist; still zero vehicles/tricycles/scooters/footway life |
| Atmosphere & light | 10 % | **2.50** | Sunny blue sky vs overcast flat |
| **Weighted 1:1 fidelity** | 100 % | **2.95** | 0.25·3.5 + 0.20·4.0 + 0.15·2.5 + 0.20·2.5 + 0.10·1.5 + 0.10·2.5 = 0.875+0.800+0.375+0.500+0.150+0.250 = **2.950** |

### 2.5 Top 3 actionable Wave 12 fixes — Shot 02
1. **`Div-2` Median guardrail + cross-section:** the 02 foreground is dominated by the bronze 回纹 lattice guardrail in the real frame (`(0–600, 420–720)`) — add it (posts, caps, black base blocks, double-yellow beneath, occasional red/white warning panel) and re-cut the carriageway to **3 + 3 lanes** with continuous kerb hedges + mulch strip; remove the marked 3 m bike lane / yellow tactile strip on this block.
2. **`Div-4` 玉兰灯 + whitewashed trees + live traffic & footway life:** swap cobra lamps for the 6-globe 玉兰灯 candelabra line (median + both curbs); swap Platanus for slender pinnate-leaved street trees with **whitewashed 1.0–1.2 m trunk bands**; populate with the real traffic mix (white SUV oncoming, white NEV sedan green plate, dark grey sedan, silver MPV, red VW, silver VW, parked cars on right apron) and the left footway set (cargo tricycle 篷式三轮, e-scooter + rider + child, 2 pedestrians, blue `P` sign).
3. **`Div-1`/`Div-3` Frontage correction:** replace the right-side walkups/notice boards with the **dark-green ~2.4 m construction hoarding + hardened apron + parked cars + trees**, and re-stage the left side as **hedge → 3–4 m grey footway → pale-green ornate park fence set back 4–5 m → tree wall with red banners**, with 孝贤阁 pushed far back/screened (do not let it dominate the 02 frame); add the blue 2-column guidance sign on the right verge (placeholder glyphs, no fabricated Chinese), the distant scaffolded mid-rise + tower crane + cantilever gantry, and (optional `Div-5`) an overcast-diffuse light preset for fidelity captures.

---

## 3. Cross-target summary

| Target | GT PNG | sid | captureDate | zoom | stationDistM | freshnessViolation | 1:1 Fidelity |
|---|---|---|---|---|---:|---|---:|
| shot_01 | `/tmp/yutai-real-streetview-gt/shots/gt_shot_01.png` | `0901630012210706175342616HM` | `20210706` | 4 | 16.10 m | false | **2.90 / 10** |
| shot_02 | `/tmp/yutai-real-streetview-gt/shots/gt_shot_02.png` | `0901630012210706175342616HM` | `20210706` | 4 | 15.64 m | false | **2.95 / 10** |

**Sharpest mismatches (both frames, same station):**
1. **Missing bronze 回纹 central median guardrail** on double yellow — in the real photo it is the single most prominent object on the carriageway (foreground hero of 02, continuous line in 01); the 3D has empty double-yellow.
2. **Missing 玉兰灯 multi-globe candelabra street lamps** — the street's signature fixture, on both curbs + median every ~30 m; the 3D uses generic cobra-head poles.
3. **Fabricated right-side frontage** — real is a **dark-green construction hoarding + hardened concrete apron + parked white sedan + trees**; 3D shows invented 3-storey cream walkups with notice-board friezes, a 3-storey house, conifer, red wall. (Implication: the Wave 9–11 roof-kit/loggia work at spawn targets buildings that are not in the 2021 GT here.)
4. **Road cross-section** — real **3 + 3 motor lanes** (~21–23 m) with continuous kerbside hedges, **no marked bike lane, no 机非隔离护栏**; 3D is 2 + 4.5/3.0 m split (15 m) with a dedicated bike lane, tiled sidewalk and yellow tactile strip (invented).
5. **No whitewashed tree trunks / wrong tree species** — real: slender pinnate-leaved street trees (国槐/白蜡/栾树-type, 7–10 m, 6–8 m spacing) with **white lower trunks 1.0–1.2 m**; 3D: big mottled-bark Platanus with Y-forks, no whitewash.
6. **Zero vehicles / missing Yutai roadside life** — real: white Ford Kuga SUV, white BYD NEV sedan (green plate), dark grey sedan, silver MPV, red VW, silver VW, parked cars + cargo tricycle (篷式三轮), e-scooter + adult + child, pedestrians, blue `P` sign, blue 2-column guidance sign; 3D: nothing moving, no tricycles/scooters/cars, none of the real signs.
7. **Overcast vs sunny-blue** — real 2021-07-06 is a flat overcast day (near-white sky, no cast shadows); 3D renders bright blue sky + cumulus + hard shadows.
8. **Left-side staging** — real: kerb hedge → 3–4 m grey footway → pale-green ornate park fence set back 4–5 m → tree wall (孝贤阁 not visible in frame); 3D: picket fence at the kerb + lawn + oversized red/gold 孝贤阁 pavilion + gate wall.

**Note on sign text honesty:** at z4 (4096×2048 pano) the **only legible glyph in either GT frame is the blue `P` parking sign**. The right-side blue guidance sign (two white text columns), overhead blue sign, hoarding notices, red signboard behind the left trees and the median red/white panel are all below legibility; their wording must be treated as placeholder glyphs, **not** fabricated Chinese shop/institution names. **No shopfront or commercial sign is visible in this stretch at all** — it is a civic/landscape corridor with a construction frontage on the east side and the 孝贤广场 park boundary on the west.

**Caveat recap:** station is ~16 m south of the 3D spawn pose and the GT camera is ~3–3.5 m further left on the cross-section (real: innermost motor lane; 3D: bike lane at 5.5 m right of centre). These account for part of the lateral framing drift but none of the identity gaps above (guardrail, 玉兰灯, whitewash, lane count, hoarding, traffic, overcast would all be in frame at either pose).
