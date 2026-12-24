# Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth & Reality-Gap Audit · QA-14

- **Inspector:** QA-14 (Acceptance Inspector, Division 6 / GEMINI-N-Accept-6)
- **Slot:** 14 · **Targets:** `corridor_05`, `corridor_06`
- **Date:** 2026-12-24 · **Fetcher:** `/tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets corridor_05,corridor_06 --slot 14` (exit 0, 2 ok, 0 failed)
- **Isolation:** Zero tracked repo files edited; `dist/` untouched; port 4188 untouched; zero builds; zero browsers launched. Only writes: the 2 GT PNGs (by fetcher), `meta/slot-14.json` (by fetcher), and this report.
- **GT PNG dimension check:** both `1280×720` RGB (PIL-verified). Both `freshnessViolation == false`, `epochFallback == false`, `zoomFallback == false`, `panoSource == repo_cache_z4`, `panoSize == [4096, 2048]`, `tileGrid == 8x4`, `expectedEpoch == 2021-07`.

> **Headline finding both targets share:** there is **no matched-perspective 3D street-level render** for either corridor. `targets.json` maps BOTH corridors to the same `nearestAuditShotPng = 11_county_government.png` — a hero shot of the 鱼台县人民政府 building at `(28.6, 22, -815)` looking north, **755.49 m** away from `corridor_05` (x=-700, z=-676.854) and **173.72 m** away from `corridor_06` (x=-50, z=-721.714). `current3dPath` is `null` for both. The 22-shot audit set contains **zero** street-level 观鱼大街 shots. Therefore the 1:1 scores below are brutally low: the paired 3D evidence does not depict the target corridor at all, and 3D street-level fidelity for 观鱼大街 is **unverified**.

---

## Target 1 — `corridor_05` (观鱼大街 西)

### Metadata Header
| Field | Value |
|---|---|
| targetId | `corridor_05` |
| corridorName / roadName | 观鱼大街 西 / 观鱼大街 |
| category | `corridor_checkpoint` |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_05.png` |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` |
| Nearest audit shot | `shot_11` (`11_county_government.png`), **755.49 m** away — different location & camera pose |
| `sid` | `0901630012210705175807866HM` |
| `captureDate` | `20210705` (timeline `202107` current, `201603` historical; epochPolicy `nearest_2021_within_120m`) |
| `zoomLevel` | `4` (z4, 8×4 tiles, 4096×2048 pano, repo_cache_z4) |
| `stationDistM` | `2.8` m (station road: 观鱼大街) |
| Pose | worldX `-700.0`, worldZ `-676.854`, yawDeg `-87.246` (bearing 87.2456° ≈ east along 观鱼大街), pitchDeg `4.0`, fovDeg `72.0` |
| `freshnessViolation` | `false` |
| Render stats | meanLum 100.47, nonBlackFrac 0.9781, nonWhiteFrac 1.0 |
| GT PNG size on disk | 905,180 B, 1280×720 |

### Real Baidu Streetview Inventory (2021-07-05, summer, bright hazy-blue sky with white cloud banks)

**Signage / Chinese text actually legible at 1280×720**
- Red steel-frame **公交站台 (bus shelter)** on the left (north) sidewalk with 3 illuminated ad lightboxes + red top banner with white Chinese characters (banner text illegible at 1280×720; it is an advertising/shelter header, not a shop sign).
- Lightbox 1 (left, dark blue/purple): large white characters ending **「…综合体」** (prefix illegible — looks like a commercial-complex ad; do NOT invent the prefix).
- Lightbox 2 (blue): white/pink ad text beginning **「昭阳…」** (likely 昭阳房地产/花园 ad; only first two glyphs reliably suggested, remainder illegible).
- Lightbox 3 (yellow): small red/black ad text, illegible at this resolution.
- Right-side **blue overhead direction guide sign** (blue panel, white Chinese destination text + white left/straight/right arrows on a gray pole): destinations illegible at 1280×720; clearly a multi-destination arterial guide board, not a shop sign.
- White VW sedan (adjacent lane): VW grille badge, blue Chinese license plate partially visible (`…A·3…` legible only in part).
- **No shopfront / retail / institution sign is visible in this frame** — the north frontage is residential high-rise + bus shelter; the south frontage is guardrail + green belt + construction high-rise. No 门前硬化水泥坪 / shopfront apron exists in this frame (not applicable here — residential arterial, not commercial street).

**Buildings: story counts, colors, materials, roofs, setbacks**
- North (left) side: two tall beige/salmon-pink residential high-rise towers, **~18–26 stories** (tops cropped by frame; at least 18 floors visible), concrete/plaster facade with stacked balconies, window grids, external AC units, **flat roofs**; set back roughly **25–40 m** behind the sidewalk + willow tree belt + parking forecourt.
- South (right) side: a cream/beige **~18–20-story residential tower under construction** with a **tower crane** rising above it (flat roof / bare concrete top), set back behind the green belt (~15–25 m).
- Far vanishing point: low white mid-rise blocks (~4–8 stories) closing the horizon.
- No traditional/tiled roofs, no landmark, no bridge, no civic silhouette in this frame.

**Road cross-section**
- Wide multi-lane asphalt arterial (≥ 2 lanes each direction; at least 4 motor lanes total visible width), **white dashed lane dividers**, white solid edge line on the right side.
- **Black metal 机非隔离护栏** (motor/non-motor guardrail: black posts + horizontal rails) running along the right (south) side separating the carriageway from a parallel non-motorized/side lane beyond it.
- **No bike-lane icon/pictogram or bike box marking visible** in this frame; **no double-yellow centerline is clearly readable** at 1280×720 (camera sits near the centre/left lane; the opposite carriageway is visible but the divider stripe is not reliably distinguishable — flag for adjacent stations, do not fabricate).
- Left (north) sidewalk: **red-brick paver sidewalk** with gray curb, bus shelter set ~2–3 m back from curb, white bench under the shelter.
- Camera car: blue Baidu streetview car hood intrudes at bottom center; small Baidu watermarks.

**Street trees & real Yutai props/traffic**
- North side: **dense mature weeping willows (垂柳)** with long drooping branches forming a continuous curtain behind the bus shelter, plus taller poplar/locust-like background trees; spacing ~5–8 m.
- South side: dense broadleaf **green belt** (poplar/locust-type) behind the guardrail; line of ornamental streetlights with **golden double-arm/lotus-flower sculptural heads** on both sides.
- **Whitewashed tree trunks (树干涂白): NOT observable in this frame** — lower trunks are hidden by the shelter, hedge and willow drapery (willows' branches reach near ground). Do not claim whitewash here; verify on other corridor stations.
- Traffic: **1 white VW sedan** (adjacent lane, front facing camera), **1 distant bus** silhouette at the vanishing point, **1 pedestrian** (woman in pink top, dark trousers, standing by the bus shelter). **No enclosed e-trikes (电瓶三轮篷车), no e-bikes, no cyclists visible in this frame.**
- Other props: tower crane + construction site (south), blue guide sign, gold ornamental streetlamps, traffic signals far ahead at the next junction.

### Brutal 3D vs Real-Photo Reality Gaps
1. **Wrong place entirely:** the paired 3D render is the 鱼台县人民政府 hero shot (beige 4-story neoclassical box with 「鱼台县人民政府」 rooftop sign, colonnade, huge gray tiled plaza, geometric planters, white stone balustrades, generic lollipop trees, black modern lamp posts, generic beige/orange apartment slabs behind). It is **755 m away**, with **zero** shared landmarks, perspective, road geometry or frontage with the real 观鱼大街 west corridor. No 3D street-level evidence for this corridor exists in the audit set.
2. **Missing skyline/landmark mass:** real corridor is defined by two ~20–26F salmon/beige residential towers (north), an ~18–20F under-construction cream tower + tower crane (south). The 3D paired shot shows a 4-story civic block and low generic slabs — wrong story counts, wrong colors, wrong roof silhouettes, wrong setback logic (3D gov building sits at a ~200 m open plaza setback; real towers sit 25–40 m behind a tree belt).
3. **Road cross-section absent:** no multi-lane asphalt, no white dashed lane dividers, no black metal 机非隔离护栏, no parallel non-motor lane, no red-brick sidewalk, no blue overhead guide sign, no gold ornamental twin-arm streetlamps anywhere in the 3D evidence. The 3D shows an empty pedestrian plaza instead of an arterial road.
4. **Vegetation mismatch:** real = dense mature weeping-willow curtain + broadleaf green belt; 3D = sparse small lollipop deciduous trees on flat tiled ground with tiny rectangular planters. Canopy volume and species are wrong; no tree-lined corridor at all.
5. **Street furniture/life mismatch:** real = red steel bus shelter with 3 glowing ad lightboxes + bench + pedestrian + white VW + distant bus + tower crane; 3D = zero buses, zero cars, zero riders, zero pedestrians, zero construction crane, zero commercial/ad lightboxes.
6. **Signage:** real = blue multi-destination guide sign + red bus-shelter ad lightboxes; 3D = no road guide sign (only the government roof sign + HUD label 「谷亭老城街巷 · 向西北」, which is also the wrong road name for this corridor).
7. **No shopfront apron issue here:** the real corridor has no ground-floor shops in frame — any future 3D "green lawn replacing cement apron" fix does NOT apply to this station; the correct fix is residential tower forecourt + red-brick sidewalk + parking frontage, not shop aprons.

### 1:1 Real-Streetview Fidelity Score: **2.0 / 10**
Brutally honest breakdown: matched-perspective 3D evidence = **0/10 (does not exist; paired shot is a different location 755 m away)**; generic "Chinese urban scene" theme overlap = ~2/10 (some beige mid-rise blocks, some trees, blue sky). Score held at 2.0 — no credit for unverified street-level features.

### Top 3 Actionable Wave 12 Fixes
1. **[Div-3 · buildings/setbacks/landmarks + Div-1 · facades]** Build/verify the real 观鱼大街 west corridor: north-side ~20–26F salmon/beige residential towers (balcony grid, AC units, flat roofs, 25–40 m setback behind tree belt), south-side ~18–20F cream tower under construction + tower crane, distant low white mid-rises at the vanishing point; and add a matched-perspective audit shot at worldX -700 / worldZ -676.854 / yaw -87.246° / pitch 4° / FOV 72° (no 3D evidence currently exists for this corridor).
2. **[Div-2 · road cross-section]** Rebuild the carriageway: 2+ lanes each way asphalt with white dashed dividers and solid white edge line, **black metal 机非隔离护栏** separating the south-side parallel non-motor lane, red-brick north sidewalk with gray curb, blue multi-destination overhead guide sign; add bike-lane markings (verify presence at adjacent 观鱼大街 stations before painting icons); verify double-yellow centreline against adjacent stations (not readable in this frame).
3. **[Div-4 · trees/props/traffic]** Replace generic lollipop trees with mature **weeping willows (垂柳)** along the north sidewalk and a dense broadleaf green belt on the south; install golden twin-arm/lotus ornamental streetlamps on both sides; add red steel bus shelter with 3 illuminated ad lightboxes + bench, white VW sedan (blue plate), a distant bus, a pedestrian; if other stations confirm, add 树干涂白 whitewash to street trees (not observable in this GT frame).

---

## Target 2 — `corridor_06` (观鱼大街 中)

### Metadata Header
| Field | Value |
|---|---|
| targetId | `corridor_06` |
| corridorName / roadName | 观鱼大街 中 / 观鱼大街 |
| category | `corridor_checkpoint` |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_06.png` |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` |
| Nearest audit shot | `shot_11` (`11_county_government.png`), **173.72 m** away — different location & camera pose |
| `sid` | `0901630012210706175616718HM` |
| `captureDate` | `20210706` (timeline `202107` only; epochPolicy `nearest_2021_within_120m`) |
| `zoomLevel` | `4` (z4, 8×4 tiles, 4096×2048 pano, repo_cache_z4) |
| `stationDistM` | `8.49` m (stationRoadName empty in metadata; nearby candidates list 观鱼大街 & 湖陵二路) |
| Pose | worldX `-50.0`, worldZ `-721.714`, yawDeg `-84.712` (bearing 84.712° ≈ east along 观鱼大街), pitchDeg `4.0`, fovDeg `72.0` |
| `freshnessViolation` | `false` |
| Render stats | meanLum 149.73, nonBlackFrac 0.9993, nonWhiteFrac 0.9958 |
| GT PNG size on disk | 835,466 B, 1280×720 |

### Real Baidu Streetview Inventory (2021-07-06, summer, bright white-haze overcast sky)

**Signage / Chinese text actually legible at 1280×720**
- **Signal gantry (right)**: white pole with red/white band at base, long horizontal arm carrying **red left-turn arrow**, **red full-circle signal**, and **red LED countdown displays showing digits 「2」** (two countdown boards; full multi-digit number not reliably legible — looks like 2x). China-style signal layout with LED countdown digits.
- **Blue circular regulatory sign with white arrow** (keep-right / turn-right) on a white-red pole at the center-right island.
- **Red-white striped bollard poles** at the corner island edges.
- **Long red banner signboard with white Chinese characters** mounted across the **white membrane canopy** at the left (NW) corner: text illegible at 1280×720 (likely a public slogan/notice; do not fabricate wording).
- **White stone plaque / corner sign** with red emblem + red/black text at far-right corner: illegible at 1280×720 (likely the corner/road or park-name stone; do not fabricate).
- **No retail shop names visible** — all frontage in frame is landscaped civic greenery, not commercial.
- 门前硬化水泥坪 (shopfront hardened cement apron): **not applicable / none visible** in this frame.

**Buildings / landmarks / civic silhouette**
- No foreground building facade in frame. **Continuous mature tree canopy** lines both sides and closes the perspective (a green corridor).
- Left (NW) corner: **white membrane canopy/pavilion** (white steel frame + white stretched fabric roof) with the red banner panel underneath, set behind the corner landscape bed.
- Far distance at vanishing point: faint low-to-mid-rise blocks/greenery, no tower, no bridge, no distinct civic landmark silhouette. No bridge anywhere in frame.

**Road cross-section**
- **Large signalized intersection** immediately ahead: very wide **zebra crosswalks** across the foreground in both directions, white stop lines and lane markings, **≥ 4 approach lanes** on the 观鱼大街 axis, asphalt surface.
- **White metal 机非隔离护栏** (white picket-style guardrail) along the left median/sidewalk edge and along the right side of the far carriageway, plus white low picket edging around the corner landscape beds.
- Corner islands: **clipped green hedge beds** (curved/rectangular boxwood-type hedges) with low white picket border, plus a single **sculpted topiary pine (造型松)** — pruned ornamental pine with layered pads — at the left-foreground corner.
- Foreground corner sidewalk: **light-gray stone/granite pavers** with curb.
- **No bike-lane icon markings visible** in this frame; **no double-yellow centerline readable** at the junction (approaches are controlled by stop lines/zebra); no 门前硬化水泥坪.
- Tall **white streetlight pole** (very close, left foreground, high mast with decorative curved arm) and double-arm white streetlamps receding along the road.

**Street trees & real Yutai traffic/props**
- Dense mature **weeping willows (垂柳)** and broadleaf (locust/poplar-type) trees forming a continuous green corridor both sides, spacing ~5–7 m; foreground **topiary pine (造型松)**; clipped hedges.
- **Whitewashed trunks (树干涂白): NOT clearly observed** in this frame at 1280×720 (canopy/hedges shadow lower trunks; the foreground topiary pine trunk is dark/natural, not whitewashed). Flag for adjacent stations — do not fabricate.
- Traffic & riders:
  - **≥ 5 two-wheelers**: e-scooters/mopeds with riders at left (1), center (2, one two-up), right-mid crossing (1), distant cyclist (1).
  - Cars queued/crossing: **white SUV/MPV**, **red sedan**, **dark blue/black sedan**, 1 more white car behind, distant vehicles.
  - **No enclosed e-trikes (电瓶三轮篷车) and no buses visible in this frame.**
- Props: signal gantry with red countdown, blue keep-right circular sign, red-white bollards, white metal guardrails, white stone plaque, white canopy with red banner, tall white streetlight mast, hedge beds, topiary pine.

### Brutal 3D vs Real-Photo Reality Gaps
1. **Wrong place entirely:** paired 3D PNG is the 鱼台县人民政府 hero shot at 173.72 m distance — a 4-story beige neoclassical box with rooftop sign 「鱼台县人民政府」, a massive ~200 m gray/beige tiled plaza, diagonal geometric planters, generic lollipop trees, black modern lamp posts, white stone balustrades and generic background apartment slabs. **Zero** of the intersection's elements exist in the paired 3D evidence — no zebra crossings, no stop lines, no signal gantry, no red countdown, no blue regulatory sign, no guardrail, no corner landscape island, no canopy, no hedges, no topiary pine.
2. **Road cross-section wrong type:** real = wide asphalt signalized intersection with zebra crosswalks, stop lines, multi-lane approach, white 机非隔离护栏, stone-paver corners. 3D evidence = flat pedestrian plaza with tiled paving and zero road markings / zero guardrails / zero crosswalks. No 门前硬化水泥坪 mismatch here (neither has shopfronts); the gap is asphalt-vs-tile plaza and missing intersection geometry.
3. **Vegetation / silhouette mismatch:** real = dense continuous mature willow/broadleaf corridor + clipped hedge beds + sculpted topiary pine + white-striped light poles; 3D = sparse small uniform lollipop trees in geometric planters on a flat gray plaza — completely different canopy density, species language and urban silhouette.
4. **Traffic/street-life absent:** real = e-bikes with riders crossing, white SUV, red sedan, dark sedan, cyclist; 3D = **zero vehicles, zero riders, zero pedestrians** — an empty mausoleum-like plaza. No enclosed e-trikes in this real frame either, so 电瓶三轮篷车 is not evidenced at this station.
5. **Signage mismatch:** real = blue circular keep-right sign, red LED countdown digits, red/white striped bollards, red banner on white canopy, white corner stone plaque; 3D = no intersection signage at all (only the government roof sign + HUD label 「谷亭老城街巷 · 向西北」 — wrong road name for 观鱼大街).
6. **Canopy/lighting mismatch:** real = bright white-haze summer sky with soft overcast shadows and heavily backlit green canopy; 3D paired shot = saturated blue sky with cartoon cumulus and hard directional shadows — time-of-day/atmosphere handling does not match the real 2021-07 Yutai summer look.
7. **No shopfronts in either** — so any "fake green lawn replacing cement apron" callout does not apply at this station; the real corner is genuinely landscaped civic greenery (hedges/topiary/lawn), which the 3D currently replaces with an oversized paved plaza + generic planters.

### 1:1 Real-Streetview Fidelity Score: **2.5 / 10**
Brutally honest breakdown: matched-perspective 3D evidence = **0/10 (does not exist; paired shot 173.72 m away, different location)**; partial generic overlap (some trees, some white fences/rails, blue sky, mid-rise backdrop) ≈ 2.5/10. No credit for the unverified intersection features.

### Top 3 Actionable Wave 12 Fixes
1. **[Div-2 · road cross-section + Div-3 · landmarks/setbacks]** Build the actual signalized intersection at 观鱼大街 中: wide asphalt with foreground zebra crosswalks, stop lines, ≥4-lane approach markings, white metal 机非隔离护栏 on median/right side, light-gray stone-paver corner sidewalks/curbs; signal gantry (white pole + red/white base band, arm with red left-turn arrow, red light, red LED countdown digits), blue circular keep-right sign, red-white striped bollards. Add a matched-perspective audit shot at worldX -50 / worldZ -721.714 / yaw -84.712° / pitch 4° / FOV 72°.
2. **[Div-3 · buildings/landmarks + Div-4 · trees/props]** Build the NW-corner landscape island: curved clipped hedge beds with low white picket edging, one sculpted topiary pine (造型松), white membrane canopy with long red banner signboard, white corner stone plaque with red emblem; dense mature weeping willows + broadleaf tree rows forming a continuous green corridor on both sides of 观鱼大街 (not sparse lollipops); tall white streetlight mast in foreground. If adjacent stations confirm, add 树干涂白 whitewash (not visible in this GT frame).
3. **[Div-4 · vehicles/props + Div-5 · lighting/HUD]** Populate real Yutai street life: e-scooters/e-bikes with riders crossing the intersection (incl. one two-up), white SUV, red sedan, dark blue sedan, distant cyclist; fix atmosphere to bright white-haze summer overcast (soft shadows, pale milky sky) instead of saturated blue sky + hard shadows; correct the HUD/road label so this corridor reads 观鱼大街 instead of 谷亭老城街巷.

---

## Cross-Target Summary

| Metric | `corridor_05` | `corridor_06` |
|---|---|---|
| corridorName | 观鱼大街 西 | 观鱼大街 中 |
| sid | `0901630012210705175807866HM` | `0901630012210706175616718HM` |
| captureDate | `20210705` | `20210706` |
| zoomLevel | 4 (z4 8×4, 4096×2048) | 4 (z4 8×4, 4096×2048) |
| stationDistM | 2.8 | 8.49 |
| yawDeg / pitchDeg / fovDeg | -87.246 / 4.0 / 72.0 | -84.712 / 4.0 / 72.0 |
| freshnessViolation | `false` | `false` |
| GT PNG (1280×720) | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_05.png` | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_06.png` |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` (755.49 m away) | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` (173.72 m away) |
| **1:1 Fidelity Score** | **2.00 / 10** | **2.50 / 10** |

**Systemic blocker (not per-corridor polish):** the Wave 11/12 audit set has **no street-level 3D screenshot on 观鱼大街**; both checkpoint targets fall back to the county-government hero shot hundreds of metres away. Until matched-perspective 3D renders exist for `corridor_05` and `corridor_06`, no street-level claims for 观鱼大街 can be certified PASS at any wave. This is a Phase-2 pipeline gap for the audit-shot list (add corridor_checkpoint street-level shots to `scripts/robot-cyclist.mjs` `AUDIT_SHOTS` in a future wave) before 1:1 street-level grading becomes meaningful.

**Non-fabrication notes:** texts in the real photos that are not legible at 1280×720 are explicitly marked illegible above and are not asserted (bus-shelter banner, ad copy beyond 「…综合体」/「昭阳…」, blue guide-sign destinations, red canopy banner, corner stone plaque, full license plate, countdown digits beyond 「2」). Whitewashed trunks (`行道树树干涂白`) and enclosed e-trikes (`电瓶三轮篷车`) were **not observed** in either of my two real frames and are flagged as "verify on other corridor stations" rather than claimed. `specRoadName`-style historical labels were not used; only the live GT inventory was used.
