# Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth Reality-Gap Audit — Slot 02 (QA-2: Shots 03, 22)

- **Reviewer**: QA-2 (Division 6 · GEMINI-N-Accept-6 · Acceptance Inspector)
- **Project**: `/Users/bytedance/project/bike-around-yutai`
- **Scope**: 1:1 ground-truth reality-gap audit of Shots 03 & 22 against fresh Baidu Streetview 2021-07-06 panoramas rendered at the target camera poses.
- **Isolation**: read-only against repo and `dist/`, no builds/browsers, no port 4188; writes only to `/tmp/yutai-real-streetview-gt/` (2 GT PNGs, `meta/slot-02.json`, this report). Temporary inspection crops were created outside the repo and removed after inspection.
- **Fetcher run**: `/Users/bytedance/project/bike-around-yutai/.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets shot_03,shot_22 --slot 02` → 2 ok / 0 failed.
- **Verification**: both PNGs **1280×720 RGB**, **`freshnessViolation: false`**, 2021-07-06 captures (`timeline: 202107, 201603`), `epochPolicy: nearest_2021_within_120m`, `zoomFallback: false`, `panoSource: repo_cache_z4`.

---

## Target 1 — `shot_03` (孝贤广场 & 孝贤阁 · 英雄机位)

### Metadata header

| Field | Value |
|---|---|
| targetId | `shot_03` |
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_03.png` |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/03_xiaoxian_plaza_hero.png` |
| sid | `0901630012210706175415210HM` |
| captureDate | `20210706` |
| zoomLevel | `4` (z4, 8×4 tiles, pano 4096×2048) |
| stationDistM | `16.34` m |
| station | world `(8.35, 40.16)` on **孝贤大道**; stationDeviceHeightM 2.32 |
| yawDeg / pitchDeg / fovDeg | `-57.467` / `-17.854` / `72.0` (cameraType `street_level`; 3D shot is an elevated free-cam at y=14.2 m, so the GT proxy is a street-level pano from the nearest 孝贤大道 station, looking ENE across the road) |
| renderStats | meanLum 99.7 · nonBlackFrac 0.9942 · nonWhiteFrac 0.9997 |

> **Viewpoint caveat**: the 3D Shot 03 hero camera sits at 14.2 m altitude (free-cam) — not a real vehicle viewpoint. The GT fetcher renders the real 2021 Baidu pano from the nearest 孝贤大道 station toward the same compass bearing. The real frame therefore shows the actual street frontage across 孝贤大道 at the geolocation of the 3D hero view.

### Real Baidu Streetview inventory (2021-07-06, overcast)

**Concrete signs & Chinese text (visible in real photo)**
- Red-framed bus-stop/publicity shelter row (3 bays) on the far sidewalk:
  - Right lightbox: **`TATA木门`** (red poster, dog-mascot silhouette, phone icon + 11-digit number beginning **`177…`**, blurred; small caption line below).
  - Middle lightbox: beige/tan artwork with large **red brush calligraphy** (cultural/孝贤-themed poster; individual characters not reliably legible).
  - Left lightbox: reddish sepia photograph/poster.
  - Red top-fascia band above all panels: white 4-phrase campaign slogan; legible fragments **`…文明城市`**, **`…卫生县城`**, **`鱼台是我家`**, **`卫生靠大家`**.
  - Leftmost end: dark navy/teal **bus timetable board (公交站牌)** with pale blue rows on a white pole.
- Brown-red kiosk (right of shelters): single-storey masonry hut with round emblem + white wall characters **`城市管理`** (+ 2 further characters, blurred); red **LED ticker** with red text (fragment **`…争创全国文明…`**); a blue regulatory poster board with pictogram + white text; a **blue vertical public-service banner** with white title (likely 乡风文明/健康生活, blurred) + portrait of a man; white utility cabinet.
- No other shop signage is readable; background buildings have no legible signage.

**Buildings (story counts, materials, roofs, setback)**
- Background residential towers: **6–8 storey** white/light-gray apartment slabs with strong white vertical pilasters, balconies, flat roofs with small stair bulkheads and **red-brown cornice caps**; one modern glass high-rise visible top-left corner.
- Kiosk: 1 storey, brown-red masonry, dark-brown tiled **hipped roof** with white ridge/fascia.
- Curb/setback: far sidewalk is light-gray concrete/stone paving; shelters sit **~2–4 m behind the curb**; hedge line ~4–6 m behind the curb; park tree belt ~8–15 m; pond/lake edge ~20–30 m.

**Landmark / civic silhouette**
- This GT frame shows **no 孝贤阁 pavilion, no stele walls, no 闵子骞 statue, no 6 m 「孝」 medallion, no granite plaza**. Across 孝贤大道 at the 3D camera's geolocation the real scene is a **hedge-lined lakeside park**: continuous trimmed hedge → tree belt → white-rimmed pond/lake with curved stone shore → park paths → residential towers. The 孝贤-themed monument complex that dominates the 3D is not present in the real 2021 street frontage at this location.

**Road cross-section**
- Wide asphalt urban arterial (**≥ 2–3 lanes visible** in frame), **white dashed lane dividers** and **solid white edge line**; no 机非隔离护栏 and no double-yellow centerline visible in this frame; no painted bike-lane pictogram/icon visible in this crop.
- Front apron: the shelter apron is paved light-gray concrete/stone (hardened 门前硬化), not grass; the road-to-sidewalk curb is light stone.

**Street trees & Yutai traffic/props**
- Tall dense broadleaf trees (camphor/willow-like, ~8–12 m, spacing ~6–8 m), **whitewashed lower trunks (树干涂白, white paint ~1.2 m)** clearly visible on park trunks behind the parked bikes.
- Clipped rounded shrubs, trimmed hedge walls, terracotta-brown rectangular planter boxes (2, with red flowers), red banner on a park lamp pole.
- **E-bikes/scooters parked on sidewalk**: 2+ with **purple/lilac sunshade canopies**, a delivery scooter with yellow/blue box, a blue-white shared bicycle with basket; e-bike rider passing; pedestrians in park; orange traffic cone; white trash bin.
- Streetlight: tall white pole with ornate double-arm lamp (left edge).
- Sky: overcast white, diffused shadowless light, high air haze.

### Brutal 3D vs Real-Photo reality gaps (Shot 03)

1. **The hero landmark is not the real site.** 3D displays a monumental stone plaza: octagonal double-eave **孝贤阁** pavilion with gold finial/red columns, 8 stele walls (孝德载物/孝感动天/芦衣顺母/孝贤文化), 闵子骞 bronze statue on tiered 须弥座, 「孝」 6 m medallion with octagonal granite inlay, couplets, urns, kerbs, flower beds. The real GT at the same geolocation shows **a lakeside park frontage on 孝贤大道: red-framed bus shelters (`TATA木门`), `城市管理` kiosk, trimmed hedge, dense trees, pond, purple-canopy e-bikes, planter boxes**. Every 3D hero element is absent from reality at this spot; every real frontage element is absent in 3D. The 3D is a thematic invention building on Yutai's 孝贤 culture brand, not a reproduction of the actual site.
2. **Road frontage is missing entirely.** Real: 3-bay red/white bus shelters with lightboxes + benches + bus timetable board, shelter apron paving, hedge strip, kiosk with LED ticker. 3D: no road, bus stop, shelter, sidewalk paving, hedge or kiosk at this bearing — only open granite plaza with lamp posts and planters.
3. **Procedural/apartment backdrop wrong.** 3D backdrop: uniform 6–7 storey orange/cream slab apartments with stylized repeated window grids and flat tops. Real: white/gray residential towers (6–8 storeys) with white pilasters, balconies and red-brown cornice caps, plus one modern glass high-rise; no orange slab blocks.
4. **Fake prop set vs real Yutai street life.** 3D has 12 generic walkers, a vendor cart, urns, stone benches. Real has **parked e-bikes with purple sunshade canopies, delivery scooter, blue-white shared bicycle, terracotta planters, red pole banner, bus timetable board, kiosk** — none modelled in 3D.
5. **Trees & ground mismatch.** Real: continuous trimmed hedge + dense tall tree belt with **whitewashed trunk bases** + pond/water edge + clipped shrubs. 3D: scattered lawn trees/pines/cypress clumps, ball-flower planters, no whitewashed trunks, no hedge belt, no visible pond/lake in the hero view (it appears only as far-right lawn/pergola dressing).
6. **Lighting/atmosphere.** Real: overcast, white sky, shadowless diffuse light, humid haze. 3D: sunny blue-sky afternoon with crisp long shadows, warm stone — strong tonal/time-of-day divergence.
7. **Signage.** Real: commercial (`TATA木门`), civic (`城市管理`), campaign slogans, bus board, blue public-service banner. 3D: only invented heritage signage (孝贤阁 plaque, 8 steles, 孝 medallion, 闵子骞 tablet). Zero overlap.

### 1:1 Real-Streetview Fidelity Score (Shot 03)

**`3.0 / 10`** — The 3D hero view is visually rich and internally coherent as an invented 孝贤 monument plaza, but as a 1:1 representation of the real 2021 street frontage at this geolocation it bears **very little resemblance**: the actual site is a hedge/tree/pond park frontage with a bus shelter row and 城管 kiosk. Only generic cues overlap (Yutai, roadside open space, broadleaf trees, residential skyline). Do not inflate for craft — the craft is high, the geographic fidelity is low.

### Top 3 actionable Wave 12 fixes (Shot 03)

1. **`Div-1` + `Div-3` — Re-ground the frontage in real Yutai.** Model the actual 孝贤大道 roadside strip: 3-bay red/white bus shelters with real lightbox ads (`TATA木门` red poster + phone line, campaign-slogan red fascia, bus timetable board), white benches, `城市管理` kiosk with tiled hip roof + LED ticker + blue vertical banner, gray concrete apron; or if the 孝贤阁 complex is intentionally retained as a landmark, relocate/label it as a stylized destination and stop presenting it as the street frontage at this camera pose.
2. **`Div-4` + `Div-2` — Real street furniture, planting & micro-traffic.** Add continuous trimmed hedge belt + tall tree belt with **whitewashed trunk bases (树干涂白)**, terracotta planter boxes, purple-canopy e-bikes, delivery scooter, blue-white shared bikes, shared-bike rack, orange cone, white trash bin, red pole banner; add real lane cross-section with white dashed lanes/edge line and road-edge curb apron.
3. **`Div-1` + `Div-5` — Skyline & atmosphere.** Replace generic orange slab backdrop nearest the site with white/gray 6–8 storey towers with white pilasters, balconies, red-brown cornices + one glass high-rise; add overcast/hazy lighting variant option so the GT-matched illumination is achievable (or document art-direction divergence).

---

## Target 2 — `shot_22` (170 m 高空鸟瞰大地图 · 孝贤广场—湖陵二路—西支河)

### Metadata header

| Field | Value |
|---|---|
| targetId | `shot_22` |
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_22.png` |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/22_aerial_city_map_170m.png` |
| sid | `0901630012210706175359774HM` |
| captureDate | `20210706` |
| zoomLevel | `4` (z4, 8×4 tiles, pano 4096×2048) |
| stationDistM | `11.61` m |
| station | world `(6.23, 102.15)` on **孝贤大道**; stationDeviceHeightM 2.32 |
| yawDeg / pitchDeg / fovDeg | `0.0` / `+4.0` / `72.0` (cameraType `aerial_ground_anchor`: ground anchor at 3D lookAt `(-4.82, 105.71)`, due north; 3D shot itself is `170 m` aerial, `yaw 0`, `shotPitch -55.923°`, `shotFov 54°`) |
| renderStats | meanLum 162.59 · nonBlackFrac 0.9994 · nonWhiteFrac 0.9825 |

> **Viewpoint caveat**: the 3D Shot 22 is a 170 m bird's-eye city map; the GT proxy is the street-level pano at the shot's ground anchor looking due north up 孝贤大道. This is not a pixel-to-pixel frame match; the audit compares real corridor ground truth (road cross-section, barrier, lamps, trees, buildings, skyline, sides) against what the 3D aerial map depicts at the same corridor.

### Real Baidu Streetview inventory (2021-07-06, overcast with light haze)

**Concrete signs & Chinese text**
- **Blue rectangular traffic sign** on a white pole inside the right-side hedge strip: white pictogram plate on top (camera/vehicle-like) + two vertical columns of 4 white Chinese characters (blurred at 10×; regulatory reminder consistent with 礼让行人 / 减速慢行 — exact characters not legible).
- **West-side construction hoarding**: dark-green wall (~2.2–2.5 m) with red rectangular slogan panels (white text, blurred) and **white circular emblem medallions** (4 visible).
- No readable shop names in this frame (far commercial strip blurry/occluded by trees); distant skyline has no legible signage.

**Buildings (story counts, materials, roofs, setback)**
- **West side (left)**: large cleared/construction site behind the dark-green hoarding; a long single-storey warehouse/shed with **blue corrugated-metal roof** and white/light gable end; low buildings partially visible; a big tree cluster behind the hoarding.
- **East side (right)**: behind the hedge/parking strip, a blue-gray panel low-rise commercial building and a row of low commercial frontage; a white cube kiosk/utility building with 2 wall AC units.
- **Skyline**: background mid-rise white/gray residential slabs (6–8 storeys); **two tall high-rise towers (~25–30 storeys)** left-of-center, one **with a tower crane** (under construction); on the right a **blue-glass curtain-wall commercial tower** (~12–14 storeys) plus a tall beige residential tower (~20+ storeys); far distance fades into haze.
- Sidewalk setback on the right: guardrail → side lane → curb → double-row clipped hedge (~0.8–1.0 m) → sidewalk/parking strip with parked cars → tree row → commercial frontage.

**Road cross-section**
- Wide divided urban arterial; **≥ 3 motor lanes per direction** in view with **white dashed lane dividers** and **solid white edge lines**; **yellow solid edge line** running along the barrier.
- **Brown/bronze decorative geometric-lattice metal guardrail** (Chinese meander pattern) immediately right of camera's lane: posts with **orange/yellow reflective bands**, **black rubber base feet**, running the full frame length — reads as a motor/non-motor (机非隔离) or lane-divider barrier separating the near lane from the inner lanes/edge strip.
- No double-yellow centerline in view; no zebra crossing or signalized intersection visible ahead within the near/mid ground (~150 m+ of straight uninterrupted arterial); road markings otherwise clean.
- No painted bike-lane icon visible in the GT crop; the non-motor lane is physically separated by the lattice guardrail rather than by paint.

**Street trees & Yutai traffic/props**
- Large dense broadleaf street trees (~10–12 m, spacing ~7–10 m): right-side row with layered dark-green canopies; west/left row with **whitewashed lower trunks (树干涂白, white ~1.2 m)**; hedge rows clipped into rounded blocks; shrubs.
- **Giant white lattice-sphere (openwork globe) high-mast lamp** on a tall white pole (distinctive Yutai landmark streetlight, left-of-center).
- Ornate **multi-globe "中华灯"** brass/gold streetlights with clusters of white globes along the median/right side (4+ visible receding into distance).
- Traffic: white **VW sedan** approaching (blue plate), dark SUV, silver + black sedans at left, distant red/white cars; **cyclist in blue** on the left; a dark enclosed three-wheeler/pedicab-like vehicle under the right trees near parked white cars; many parked white/silver cars & a white van behind the hedge; pedestrians on far right sidewalk; no bus visible.
- Sky: overcast white, soft shadowless light, visible haze on distant towers.

### Brutal 3D vs Real-Photo reality gaps (Shot 22)

1. **Missing lattice guardrail / yellow edge line / road cross-section.** Real 孝贤大道 at the anchor has a continuous **brown geometric-lattice metal guardrail with orange reflective bands and black base feet** on a yellow edge line, separating the near lane from the main carriageway, with 3+ dashed lanes. 3D 湖陵二路 has a plain double-yellow centerline + dashed lanes + **a full signalized 4-way intersection with zebra crossings immediately at the anchor** — the real 2021 photo shows an **uninterrupted straight arterial with no intersection or zebra crossing ahead for ≥150 m**, and no guardrail at all.
2. **Skyline scale is wrong.** Real background: 25–30 storey high-rise towers (one with tower crane), a blue-glass curtain-wall commercial tower, tall beige residential tower, mid-rise slabs. 3D skyline: **only 5–7 storey walkups** across the entire frame, zero high-rises, zero glass tower, no crane — the city reads far smaller/flatter than real Yutai.
3. **West side is a construction site in reality, walkup blocks in 3D.** Real west of the road: dark-green construction hoarding with red slogan panels + white circular emblems, blue corrugated-roof shed, cleared lot. 3D: dense 5–7 storey cream/brick apartment blocks with green courtyard beds right up to the west kerb.
4. **East side: hedge + parking strip vs open plaza/park.** Real east beside the road: continuous double-row clipped hedge, blue regulatory sign on pole, parking strip full of parked cars/SUVs/van + dark three-wheeler, tree row, low commercial + white cube kiosk with AC units. 3D east: kerbed planter beds, open lawns with saplings, and the giant invented 孝贤广场 immediately north-east; no hedge corridor, no parking row, no blue sign, no commercial strip.
5. **Signature streetlights missing.** Real has a **giant white lattice-sphere high-mast lamp** (highly distinctive) and **multi-globe 中华灯** poles. 3D has generic single/dual-arm street lamps — no sphere lamp, no globe clusters.
6. **Street trees & whitewashed trunks.** Real: uniform large dense broadleaf rows (10–12 m) with **whitewashed trunk bases** on the left row and a clipped hedge belt; 3D: smaller trees of mixed species/sizes, lighter olive canopies, no whitewash, no continuous hedge belt along the road.
7. **Traffic density/vehicles.** Real: active traffic (white VW sedan, dark SUV, silver/black sedans, cyclist, dense parked-car rows, enclosed trike). 3D: near-empty roads with a few tiny flat cars; no guardrail-protected lane, no parked-car strip, no enclosed e-trike/篷车.
8. **Atmosphere/haze.** Real: overcast white sky with haze fading distant towers. 3D: clear afternoon, saturated greens, flat teal river, no aerial haze — reinforces the stylized-map feel rather than 1:1 Yutai ground truth.

### 1:1 Real-Streetview Fidelity Score (Shot 22)

**`3.4 / 10`** — The 3D 170 m map is a clean stylized city illustration with plausible arterial/intersection/tree/water composition, but against the real 2021 corridor ground truth it diverges on nearly every measurable fact visible in the ground anchor: road cross-section (no lattice guardrail/yellow line; invented intersection), skyline heights (no high-rises/glass tower/crane), west construction site vs walkups, east hedge/parking/commercial vs plaza lawn, signature streetlights (lattice sphere + 中华灯), whitewashed trunk rows, and traffic/vehicle mix. Viewpoint difference (aerial vs street-level) prevents pixel scoring; even discounting that, the corridor-level mismatch is large.

### Top 3 actionable Wave 12 fixes (Shot 22)

1. **`Div-2` — Real road cross-section at the anchor:** add the brown geometric-lattice **机非隔离护栏** with orange reflective bands, black base feet and yellow edge line along 湖陵二路; remove/relocate the invented intersection + zebra immediately at the anchor (or align it to the real street grid) and match 3+ dashed lanes; add the blue regulatory sign + clipped double-row hedge strip on the east road edge.
2. **`Div-3` + `Div-1` — Correct the 2021 fabric around this corridor:** replace the west-side walkup blocks nearest the anchor with the **dark-green construction hoarding + blue corrugated-roof shed + cleared lot** (and keep mid-rise blocks behind); add the **25–30 storey high-rise pair (one with tower crane), blue-glass commercial tower and tall beige tower** to the skyline so Yutai's real vertical scale reads; add the white cube kiosk with AC units + low commercial strip behind the east parking row.
3. **`Div-4` + `Div-5` — Signature street furniture, trees, vehicles, haze:** model the **giant white lattice-sphere high-mast lamp** and **multi-globe 中华灯** streetlights; make street-tree rows uniform dense broadleaf with **whitewashed trunk bases (树干涂白)** + clipped hedge belts; add realistic car density (white VW-like sedans, SUVs), parked-car strips, cyclist, enclosed 电瓶三轮篷车; add subtle overcast/haze lighting option and far-skyline haze falloff.

---

## Slot-02 Reality-Gap Summary

| Target | GT PNG | 3D PNG | sid | captureDate | zoom | stationDist | freshnessViolation | 1:1 Fidelity |
|---|---|---|---|---|---|---|---:|---:|
| `shot_03` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_03.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/03_xiaoxian_plaza_hero.png` | `0901630012210706175415210HM` | `20210706` | 4 | 16.34 m | **false** | **3.0 / 10** |
| `shot_22` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_22.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/22_aerial_city_map_170m.png` | `0901630012210706175359774HM` | `20210706` | 4 | 11.61 m | **false** | **3.4 / 10** |

**Bottom line**: Both Wave 10-audited hero shots are strong as stylized 3D art, but neither is a 1:1 reflection of real 2021 Yutai at the assigned geolocations. Shot 03's 孝贤阁/stele/statue/medallion plaza does not exist in the real 孝贤大道 park frontage (bus shelters `TATA木门`, `城市管理` kiosk, hedge, pond, whitewashed trees, purple-canopy e-bikes). Shot 22's aerial map omits or contradicts the real corridor's lattice guardrail + yellow edge line, high-rise skyline (25–30 storeys + crane + blue-glass tower), west construction hoarding/blue-roof shed, east hedge/parking strip, sphere high-mast lamp, 中华灯 globes, whitewashed trunks, and traffic density. These are the decisive Wave 12 Div-1…Div-5 targets.

---

*End of QA-2 Wave 12 Phase-0 Real-Baidu-Streetview 1:1 Reality-Gap Audit — Slot 02 (Shots 03, 22) — `/tmp/yutai-real-streetview-gt/reports/slot-02.md`*
