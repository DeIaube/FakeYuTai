# WAVE 12 PHASE-0 — QA SLOT 3 (QA-3) · REAL BAIDU STREETVIEW 1:1 GROUND-TRUTH REALITY-GAP AUDIT

- **Auditor:** QA-3 (Resident Acceptance Inspector, Division 6)
- **Project:** `/Users/bytedance/project/bike-around-yutai`
- **Assigned targets:** `shot_04`, `shot_09`
- **GT fetcher run (verified, read-only against repo/cache, writes only GT outputs):**
  `/Users/bytedance/project/bike-around-yutai/.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets shot_04,shot_09 --slot 03`
  - `[gt] shot_04 -> /tmp/yutai-real-streetview-gt/shots/gt_shot_04.png | sid=09016300011603291118477295H date=20160329 timeline=['201603'] zoom=z4(8x4) size=1280x720 stationDist=6.04m moveDir=173.26 policy=nearest_any_epoch_2016_sole_zone freshViolation=False lum=153.02 nonBlack=0.9942`
  - `[gt] shot_09 -> /tmp/yutai-real-streetview-gt/shots/gt_shot_09.png | sid=09016300011604121220224925H date=20160412 timeline=['201604'] zoom=z4(8x4) size=1280x720 stationDist=3.41m moveDir=84.62 policy=nearest_any_epoch_2016_sole_zone freshViolation=False lum=137.72 nonBlack=0.9992`
  - `[slot 03] wrote /tmp/yutai-real-streetview-gt/meta/slot-03.json (2 ok, 0 failed)`
- **Isolation compliance:** No tracked repo file edited; `dist/` and port 4188 untouched; no builds, no browsers. Only writes: the 2 GT PNGs + `meta/slot-03.json` (fetcher) and this report; read-only inspection crops in `/tmp/qa3_w12/` (scratch, outside repo).
- **Freshness:** both `freshnessViolation == false`; `width=1280, height=720`; `epochFallback == false`; `zoomFallback == false`; `panoSource=repo_cache_z4`; `panoSize=[4096,2048]`; `candidateCount` 62 (04) / 77 (09). Both 2016 sole-epoch captures — **the real street is a 2016 county-town street, and it looks nothing like the idyllic 3D boulevard.**

## 0. Verdict Summary (brutal, zero inflation)

| Target | GT PNG | 3D PNG | sid | Capture | zoom | stationDist | Freshness | **1:1 Real-Photo Fidelity** |
|---|---|---|---|---|---|---|---|---|
| `shot_04` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_04.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/04_huling2_streetscape.png` | `09016300011603291118477295H` | `20160329` | 4 (z4 8×4) | 6.04 m | `false` | **2.80 / 10** |
| `shot_09` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_09.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/09_yuxin1_commercial_signs.png` | `09016300011604121220224925H` | `20160412` | 4 (z4 8×4) | 3.41 m | `false` | **3.50 / 10** |

Both renders read as a *generic* tree-lined Chinese county boulevard. **04** is the worse offender: wrong building massing, wrong trees, wrong centre-line treatment, wrong vehicle fleet, invented signage — and its real station is named **孝贤大道**, not 湖陵二路. **09** is closer in street typology (tree-lined 2-4 storey shop row, both sides) but has **zero real shop names**, no pedestrians, wrong tree character, and wrong road markings.

---

# TARGET 1 — `shot_04` (湖陵二路商业街景 · 南行)

## 1.1 Metadata Header

| Field | Value |
|---|---|
| `targetId` | `shot_04` |
| GT PNG path | `/tmp/yutai-real-streetview-gt/shots/gt_shot_04.png` (1280×720, `freshnessViolation: false`) |
| 3D PNG path | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/04_huling2_streetscape.png` (mtime 2026-12-24 17:36:50, 1,134,319 B) |
| `sid` | `09016300011603291118477295H` |
| `captureDate` / timeline | `20160329` / `['201603']` |
| `zoomLevel` / `tileGrid` / `panoSize` | `4` (z4) / `8x4` / `[4096, 2048]` |
| `stationDistM` | `6.04 m` (station at world x 32.9, z 473.07; anchor 12986321.95, 4140074.52) |
| `stationRoadName` / `moveDir` | **`孝贤大道`** / `173.26°` (heading 173.26°, deviceHeight 2.32 m, pitch +1.39°, roll 0.89°) |
| `yawDeg` / `pitchDeg` / `fovDeg` | `-175.302` / `0.0` / `72.0` (world 27.17, 475; cameraHeight 1.52 m) |
| 3D HUD road label | `湖陵二路 · 向南` — **NAME MISMATCH vs real station 孝贤大道** |

## 1.2 Real Baidu StreetView Inventory (2016-03-29, 孝贤大道/湖陵二路, heading 173°)

### A. Concrete shop/institution signs & visible Chinese text
- **Right side, white continuous fascia, legible:**
  - **「ABC」 + 绿色椭圆 logo（母婴标识）+「中…」** — black Latin "ABC" + green oval emblem + black 中…, on white fascia, green band below with red LED ticker (…680元…); physical ≈ 1060–1280 × 270–345.
  - **「恒源祥」** — red 3D characters on white fascia (classic Hengyuanxiang knitwear), ≈ 940–1035 × 300–330.
  - **「婴姿坊」** — pink/red logo + red characters on white panel, pink frame (mother-and-baby store), ≈ 888–940 × 315–355.
  - Further left of 婴姿坊: small red sign on a red-brick 3-storey building (4 white chars, unreadable due to motion blur, ≈ 815–865 × 330–350).
  - Pole sign: blue circular **禁止停车（红圈红叉）** sign on utility pole at ≈ 805–825 × 262–285.
- **Left side, ground-floor fascias (mostly motion-blurred/unreadable):** pink/white boards, dark-blue fascia, yellow poster in window, red boards, a woman-figure fashion sign; no legible brand text. Upper wall: **purple billboard** (≈ 330–375 × 215–270) + **large blue wall billboard with red characters** (≈ 395–445 × 205–300); skeletal rooftop characters on the roofline read **「… 筑 大 厦」** (e.g. "建 筑 大 厦", ≈ 115–430 × 30–130 in left crop / physical ≈ 95–330 × 0–30).
- **Far/mid:** glass-front building with rooftop letters (≈ 690–720 × 250–280) and green base sign; blue billboard tower text illegible; distant blue directional road signs + horizontal traffic-light gantry ≈ 665–700 × 340–355.

### B. Building storeys, facade colors/materials, roof forms, curb setback
- **Right (east side):** 5–6 storey **salmon/pink-red brick** residential blocks (white concrete bands/pilasters, enclosed balconies with white frames + dark security grilles, AC outdoor units, flat roof + parapet; a small water-tank/roof structure at the near corner). Ground floor = continuous 1-storey shop podium with white fascia (ABC/恒源祥/婴姿坊). Curb-to-facade apron ≈ **7–9 m**, rough **hardened concrete / broken earth apron** (no tile pattern, no tactile strip).
- **Left (west side):** 3-storey **white/grey plastered** commercial building with **green-painted eave bands** and green window lintels, enclosed windows with grilles, AC units, flat roof with skeletal rooftop characters 「…筑 大厦」. Behind it, a 5-storey grey/white block with red window trims. Curb-to-facade apron ≈ **5–6 m**, concrete + shop step.
- **Mid/far:** white/grey 6–8 storey blocks both sides; **white 8–9 storey corner tower on the right** carrying a **huge blue vertical billboard** (circular logo top, white Chinese text, yellow strip bottom, ≈ 702–735 × 223–310) with a **rooftop telecom antenna/mast** above it (≈ 712–728 × 185–225). Flat-roof silhouettes, no pitched roofs except the left building's green eave trim.

### C. Landmark / civic silhouette details
- The **blue vertical billboard tower + telecom mast** is the sole vertical landmark on the right mid-distance (≈ 700–735 × 185–360). No bridge, no plaza, no pagoda/civic building in frame. Distant traffic-light gantry and blue road signs at ≈ 665–700 × 340–355.

### D. Road cross-section
- **Motor lanes:** wide straight asphalt, ~2 lanes each direction (≈ 16 m total), plain grey asphalt with **cracks, patches, oil stains**; **no lane arrows, no lane dashes near camera**.
- **Center divider:** a **physical centre median guardrail** (中央/机非隔离护栏): white/light-grey arched picket panels bolted to **black rubber bases**, posts with **orange reflectors**, and **advertising banners** hung on the panels — magenta/purple 「…银行」 banner + orange/yellow banner, ≈ 0–570 × 350–720 (perspective to vanishing point ≈ 640, 352). **NO double-yellow paint line** — the fence IS the centre divider.
- **Curb-side guardrails:** **none** — open curb with vehicles parked on the apron (blue/cream/red e-trikes, SUVs, scooters).
- **非机动车道标线 (bike lane markings):** **none visible** — no bike icons/pictograms, no painted non-motor lane.
- **门前硬化水泥坪:** right side = rough **concrete/earth-hardened apron** with broken concrete edges and dirt patches (≈ 880–1280 × 420–470); left side = concrete apron with parked e-scooters, blue-tarp cargo trike, blue flatbed tricycle (≈ 0–300 × 380–470).
- White edge line only faintly visible near right curb; otherwise raw asphalt.

### E. Street trees, traffic, props, sky
- **Street trees:** **near-field essentially treeless.** Only a single small green crown peeking above the right parapet (≈ 735–762 × 222–247) and a couple of thin young trees far down the road (≈ 640–700 × 335–360). **No mature canopy corridor; no whitewashed trunks visible** (行道树树干涂白 N/A here — there are no street trees to whitewash in this stretch).
- **Utility poles / streetlights:** slim grey **utility poles with cantilever lamp arms and dense overhead wires** on both sides (e.g. pole + transformer at ≈ 445–470 × 210–350 left; pole + no-parking sign at ≈ 795–820 × 250–360 right). No decorative double-arm lamps.
- **Vehicles / Yutai traffic (signature):** heavy **电瓶三轮篷车 (enclosed e-trikes)** traffic — **red** enclosed trike (≈ 1055–1110 × 405–465), **cream-white** enclosed trike with roof rack (≈ 1100–1160 × 420–500), **blue** enclosed trike with roof bars + spare-wheel emblem (≈ 1140–1280 × 425–560, foreground right), orange enclosed trike + magenta enclosed trike (driving, ≈ 640–740 × 400–440), far red/white enclosed trike (≈ 840–875 × 395–420); plus black sedan (≈ 185–340 × 390–440), silver minivan, white sedan, white SUV, dark-red SUV, green flatbed tricycle, many e-scooters, **blue-tarp cargo tricycle** (≈ 60–200 × 400–470 left).
- **Pedestrians:** 2–3 people (dark clothes) at ≈ 1000–1060 × 375–420 near the ABC store; 3 tiny figures in the far distance right (≈ 870–895 × 380–395).
- **Sky / light:** **bright overcast white-grey sky** (blown white), flat diffuse light, almost no hard shadows; slight haze. Bottom-center shows the yellow capture-rig (Baidu bike rig, ≈ 430–640 × 690–720) and "BaiDu" watermark (≈ 400–425 × 620–630).

## 1.3 Brutal 3D vs Real-Photo Reality Gaps (`shot_04`)

| # | Issue | Real photo (GT) | 3D render | Severity |
|---|---|---|---|---|
| G04-1 | **Centre divider is fabricated** | Physical centre **arched-picket median fence** on black rubber bases, orange reflectors, magenta 「…银行」 + orange ad banners, running to horizon (GT ≈ 0–570 × 350–720) | **Double-yellow painted line** (3D ≈ 630–660 × 420–600) + 4-lane white dashes; **no fence at all** on the centreline | CRITICAL |
| G04-2 | **Curb-side fences are invented** | **No** sidewalk/curb guardrail; open curb with parked 篷车 | White picket **guardrails on both sidewalk curbs** (3D left ≈ 0–560 × 360–430; right ≈ 770–1090 × 355–425) + yellow tactile strips | CRITICAL |
| G04-3 | **Right building massing wrong** | 5–6 storey **salmon/pink-red brick** residential block, white bands, enclosed balconies w/ grilles, AC units, flat parapet (GT ≈ 880–1280 × 0–300) | **14-storey brown highrise tower** with repetitive balconies (3D ≈ 790–1280 × 0–270) + generic dark-grey podium | CRITICAL |
| G04-4 | **Street trees opposite** | Near-field **treeless**; single small crown over right parapet + thin distant trees (GT ≈ 735–762 × 222–247) | Continuous **mature lush sycamore canopy corridor** both sides (3D left ≈ 0–330 × 0–290; right ≈ 560–1280 × 180–340), brown mottled trunks, tree pits | CRITICAL |
| G04-5 | **All shop names invented** | 「ABC 中…」, 「恒源祥」, 「婴姿坊」 + red-brick shops; left = pink/blue/red fascias, purple + blue billboards, rooftop 「…筑 大厦」 | 「六六大顺酒楼」, 「醉香馆」, 「食品批发」, 「阿水大杯茶」, 「华莱士」, gold 「掌上…」 — **none of the real signs present** | CRITICAL |
| G04-6 | **Vehicle fleet wrong** | Fleet of **enclosed 电瓶三轮篷车** (red/cream/blue/orange/magenta/red-white), sedans, SUVs, silver minivan | Open cargo trikes/scooters only (4 right ≈ 1005–1255 × 368–413; blue-canopy trikes left ≈ 0–280 × 350–400); one distant white van; **zero 篷车, zero sedans** | CRITICAL |
| G04-7 | **Missing landmark** | White 8–9 storey corner tower with **blue vertical billboard + telecom mast** mid-right (GT ≈ 700–735 × 185–360) | Absent (replaced by generic far blocks) | MAJOR |
| G04-8 | **Left facade invented** | 3-storey white/grey plaster w/ **green eave bands**, rooftop skeletal 「…筑 大厦」, purple + blue wall billboards | 3–5 storey photo-facade walk-ups with red restaurant signage; no green bands, no rooftop characters, no billboards | MAJOR |
| G04-9 | **Road surface / sky / apons** | Cracked old asphalt, overcast white sky, rough concrete/earth apron (no tactile strip) | Clean new asphalt, blue sky with clouds, tiled sidewalks with bright **yellow tactile strips** both curbs, no cracks/patches | MAJOR |
| G04-10 | **Poles / wires / lighting** | Slim utility poles + cantilever lamps + dense overhead wires, flat overcast light | Decorative double-arm streetlamps with banners, few visible wires, crisp blue-sky sun light | MODERATE |
| G04-11 | **Road label** | Baidu station road = **孝贤大道** | HUD = **湖陵二路 · 向南** | MODERATE |
| G04-12 | **Curb setback/apron** | Right ≈ 7–9 m rough concrete apron; left ≈ 5–6 m | Tiled sidewalk ≈ 4–5 m with tactile paving, planters, clean curb | MODERATE |

What 3D *does* share with GT: straight 4-lane commercial street on the same bearing (≈ 173°), shop-lined both sides, 3-storey-ish left walk-up height class, Chinese sign boards on both sides, some tricycles/scooters, a white-ish right fascia, and an urban grey palette. That is the **entire** overlap — massing, trees, centre treatment, fleet, signage, landmark, sky all diverge.

## 1.4 1:1 Real-Streetview Fidelity Score (`shot_04`)

| Dimension | Weight | Score | Why |
|---|---|---|---|
| Road cross-section & markings | 20% | 2.0 | Centre fence + banners missing, double-yellow invented, curb fences invented, raw cracked asphalt vs clean lanes |
| Building massing / storeys / facades / setback | 25% | 2.5 | 14F tower vs 5–6F red-brick; left facade class/colour/billboards off; setback/apron/tactile off |
| Signage & shop names | 15% | 2.0 | Zero real brands (ABC/恒源祥/婴姿坊/rooftop chars) — invented restaurant names |
| Vehicles / traffic / props | 20% | 2.5 | No 篷车 fleet (signature of Yutai), no sedans/SUVs/minivan, no utility pole/wire lacing |
| Trees / sky / atmosphere / landmark | 20% | 3.5 | Wrong tree density (lush corridor vs treeless near-field), blue sky vs overcast, blue-billboard tower/mast missing |
| **Weighted 1:1 Fidelity** | 100% | **2.80 / 10** | **Overall: little resemblance to real Yutai on this stretch; generic idealized boulevard.** |

## 1.5 Top 3 Actionable Wave 12 Fixes (`shot_04`)

1. **[Div-2] Rebuild the 04 road cross-section to the real 孝贤大道/湖陵二路:** remove the double-yellow centre line and the 4-lane white dashes; install the **centre median arched-picket guardrail** (white/silver panels, black rubber bases, orange post reflectors, magenta 「…银行」-style + orange banner panels) running to the vanishing point; **delete both curb-side white picket fences** and the yellow tactile strips; plain cracked/patched asphalt with a single white edge line; widen the right apron to a **rough hardened concrete/earth curb setback ≈ 7–9 m** (left ≈ 5–6 m concrete apron).
2. **[Div-3 + Div-1] Swap the invented massing & signage for the real block:** replace the 14-storey brown tower with a **5–6 storey salmon-red brick residential block** (white concrete vertical bands, enclosed balconies + dark security grilles, AC units, flat parapet) over a 1-storey white-fascia shop podium carrying real atlases/signs **「ABC（绿椭圆logo）中…」 / 「恒源祥」 / 「婴姿坊」**; rebuild the left 3-storey as **white/grey plaster with green eave bands, rooftop skeletal 「…筑 大厦」 characters, purple + blue wall billboards**; add the **white 8–9 storey corner tower with blue vertical billboard + rooftop telecom mast** at mid-right as the landmark.
3. **[Div-4 + Div-5] Fix the tree/fleet/atmosphere truth:** strip the continuous mature sycamore corridor (near-field **treeless**; only one small crown behind the right parapet + thin saplings far ahead); add the **电瓶三轮篷车 fleet** — red, cream-white w/ roof rack, blue w/ roof bars + spare-wheel emblem (foreground right), orange + magenta driving on the left carriageway, red/white far — plus black sedan, silver minivan, white sedan/SUV, dark-red SUV, blue-tarp cargo tricycle, and 2–3 pedestrians at the ABC frontage; add slim **utility poles + cantilever lamps + overhead wires**; switch lighting/sky to **bright overcast white** with flat diffuse shadows.

---

# TARGET 2 — `shot_09` (鱼新一路东行 · 沿街店招与骑楼立面)

## 2.1 Metadata Header

| Field | Value |
|---|---|
| `targetId` | `shot_09` |
| GT PNG path | `/tmp/yutai-real-streetview-gt/shots/gt_shot_09.png` (1280×720, `freshnessViolation: false`) |
| 3D PNG path | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/09_yuxin1_commercial_signs.png` (mtime 2026-12-24 17:36:51, 1,244,213 B) |
| `sid` | `09016300011604121220224925H` |
| `captureDate` / timeline | `20160412` / `['201604']` |
| `zoomLevel` / `tileGrid` / `panoSize` | `4` (z4) / `8x4` / `[4096, 2048]` |
| `stationDistM` | `3.41 m` (station at world x 123.38, z 648.18; anchor 12986435.82, 4139861.43) |
| `stationRoadName` / `moveDir` | `鱼新一路` / `84.62°` (heading 84.62°, deviceHeight 2.32 m, pitch +1.69°, roll 0.5°) |
| `yawDeg` / `pitchDeg` / `fovDeg` | `-85.067` / `0.0` / `72.0` (world 120.0, 648.63; cameraHeight 1.52 m) |
| 3D HUD road label | `鱼新一路 · 向东` — matches GT station road ✓ |

## 2.2 Real Baidu StreetView Inventory (2016-04-12, 鱼新一路, heading 84.6° east)

### A. Concrete shop/institution signs & visible Chinese text
- **LEFT side (east-bound, north side), west→east:**
  1. **「兰州拉面」** (yellow brush chars on green slat board) + **「鱼台分店」** (small yellow chars, bottom-right) — ≈ 0–105 × 225–320.
  2. **「…米线」** (4 red chars on **yellow vertical-slat board**; blue small text above, best-effort reading 「过桥/鸡丝米线」; phone/address line at bottom, unreadable) — ≈ 105–215 × 240–330.
  3. **「华莱士」** logo + **「炸鸡」** (yellow 3D chars on **red board**; white 「华莱士」 small chars at top; 「全国连锁…」 white subtitle line) — ≈ 215–285 × 245–340.
  4. **「千串百味」** (white chars on **maroon slat board**) + **「回转小火锅」** subtitle — ≈ 285–350 × 285–355.
  5. White board with **red 3D characters** (4 chars, partly branch-occluded, unreadable) — ≈ 350–430 × 280–350.
  6. **Blue fascia with green vertical logo panel** (partly branch-occluded; telecom-style logo) — ≈ 440–520 × 300–360; further small blue/white/yellow shops to ≈ 600.
- **RIGHT side (south side), west→east:**
  1. White fascia: **「…东手机商城」** — 5–6 big **red 3D characters** on white panel (first char hidden behind tree trunk; reads 「?东手机商城」) — ≈ 955–1185 × 245–305.
  2. **「全网通」** (blue chars + orange carrot-like logo, white panel; subtitle 「一…三网…」) — ≈ 905–960 × 265–320.
  3. Green strip: **「OPPO R9 全面上市」** — ≈ 960–1015 × 310–330.
  4. Vertical blue sign: **「维修手机」** (white chars, top→bottom) — ≈ 1193–1225 × 385–460.
  5. **Tan-panel sign with red 3D characters (…宾馆) + phone number line** (branch-occluded; ≈ 805–910 × 280–345).
  6. Green fascia with **「鱼…」** + orange awning at right edge — ≈ 1245–1280 × 225–320.
- **Additional:** red lanterns hung under the left shop eaves; red-brick slat trim; overhead wires; pole banners (white with red/black text, ≈ 680–700 × 290–335).

### B. Building storeys, facade colors/materials, roof forms, curb setback
- **Left (north):** 2–3 storey **grey/white** tile/plaster buildings; ground-floor shop boards (continuous signage band 1 storey tall); dark-framed windows; some enclosed balconies; **flat roofs**; signage band ≈ 1.0–1.3 m tall.
- **Right (south):** 3 storey **tan/beige-brown brick-tile** building, white window frames, **white fascia band** at ground floor with phone-mall glass storefront (glazed doors + full-height windows, phone posters); flat parapet; the tan-red sign building next door is 2–3 storey.
- **Mid/far:** grey/white 2–4 storey shop rows receding; hazy white sky.
- **Curb setback:** left apron ≈ **4–5 m** (concrete/tile, tree pits, scooters parked); right apron ≈ **6–8 m** (large grey **tile/cement apron**, tree pits cut in, open curb, e-scooter row, pedestrians).

### C. Landmark / civic silhouette details
- No landmark/civic silhouette in frame; the street is a flat 2–4 storey commercial corridor. Distant hazy tree line closes the vista at vanishing point ≈ (640, 360). No bridge/plaza.

### D. Road cross-section
- **Motor lanes:** 2 lanes undivided (one each direction), plain dark asphalt; **single yellow broken/dashed centre line** (visible segment ≈ 360–490 × 565–720); **white solid edge lines** both sides (left ≈ 0–250 × 545–720; right ≈ 640–940 × 520–720); **no lane arrows, no double-yellow, no lane dashes**.
- **Center divider:** **none** (paint only).
- **机非隔离护栏 / curb-side guardrails:** **none** — open curb both sides; no railings anywhere.
- **非机动车道标线:** **none** — no bike icons/pictograms or painted non-motor lane.
- **门前硬化水泥坪:** both sides have **hardened tile/cement aprons** in front of shops where e-scooters/e-trikes/small trucks park (right apron ≈ 900–1280 × 400–520; left apron ≈ 0–600 × 400–470); **no yellow tactile strips** visible.

### E. Street trees, traffic, props, sky
- **Street trees:** mature **法桐 / plane trees** along both curbs in square tree pits: left trunks ≈ 140–165, 225–245, 300–320, 410–430, 515–535 (x); right trunks ≈ 700–720, 795–815, **big leaning trunk ≈ 950–1010 × 170–430** sweeping across the phone-mall fascia; spacing ≈ **7–9 m**; **pale grey/tan mottled plane bark** (some trunks lighter/whitish at the base; no stark white paint band clearly legible in this frame); **airy spring light-green foliage** (April), pruned limbs, branches overhanging the road.
- **Utility poles / streetlights:** utility poles both sides with dense overhead wires; T-arm streetlight at ≈ 930–950 × 280–300; pole banners.
- **Vehicles (real Yutai traffic):** **white Skoda sedan** driving away in centre (≈ 375–550 × 410–525); **dark grey car** ahead (≈ 625–680 × 390–435); **woman in red blazer on white e-scooter** foreground-left (≈ 0–185 × 480–720, carrying a bag); **blue flatbed cargo tricycle** parked left (≈ 235–370 × 430–480); **red enclosed e-trikes** left (≈ 350–430 × 390–430); **teal/green enclosed e-trike truck** parked right (≈ 700–740 × 378–425); **blue small truck** right (≈ 740–790 × 385–420); pile of green mesh/tarps on apron (≈ 750–800 × 400–425); **row of ~15–20 parked e-scooters/e-bikes** on right apron (≈ 875–1010 × 400–485 and ≈ 1085–1280 × 390–490); **white sedan** far right (≈ 880–970 × 370–395); distant cars/scooters.
- **Pedestrians:** **3 schoolchildren in blue-white uniforms with red backpacks** walking on right apron (≈ 805–845 × 375–410); woman on scooter (fg left); 2–3 people near shops/left (≈ 480–500 × 400–425; 370–395 × 385–425).
- **Sky / light:** **bright overcast white-grey sky**; soft diffuse shadows (faint cast shadows under vehicles); slightly hazy; no blue sky.
- **Watermark:** "BaiDu" at ≈ 400–425 × 585–600 and yellow capture rig bottom-center ≈ 430–640 × 690–720.

## 2.3 Brutal 3D vs Real-Photo Reality Gaps (`shot_09`)

| # | Issue | Real photo (GT) | 3D render | Severity |
|---|---|---|---|---|
| G09-1 | **Zero real shop names** | 兰州拉面·鱼台分店 / …米线 / 华莱士 炸鸡 / 千串百味 回转小火锅 / ?东手机商城 / 全网通 / OPPO R9 全面上市 / 维修手机 / …宾馆 / 鱼… | 小超市便利店 / 烟酒百货 / 五金水暖 / 新日电动车 0537-6213238 / 鑫源建材 / 飞毛腿电池 — **invented; none of the real shops** | CRITICAL |
| G09-2 | **Shop typology wrong** | Left = noodle/fried-chicken/malatang restaurants with red lanterns; right = **phone mall glass storefront** (posters, repair sign, potted plants) | Left = supermarket + tobacco/alcohol + hardware; right = e-bike shop + building-materials shop with wood-slat interiors | CRITICAL |
| G09-3 | **Pedestrians absent** | Woman in red blazer on e-scooter fg-left (≈ 0–185 × 480–720); 3 schoolchildren in blue-white uniforms w/ backpacks right (≈ 805–845 × 375–410); shop patrons | No near/mid pedestrians (only two tiny distant figures ≈ 840–851 × 356–366) | CRITICAL |
| G09-4 | **Vehicle fleet wrong** | White Skoda + grey car mid-road; blue flatbed cargo trike left; red enclosed e-trikes; teal enclosed e-trike truck + blue small truck right; white sedan far; ~20 parked e-scooters right apron | Blue van + white van left (≈ 320–460 × 360–410); two blue cargo trikes right (≈ 1013–1270 × 355–415); distant shared bikes; **no sedans, no 篷车, no scooter rider** | CRITICAL |
| G09-5 | **Road markings wrong** | **Single yellow broken centre line** + white edge lines; plain asphalt | Three **white** lines (left-of-centre, right edge, diagonal fg-left); **no yellow dashed centre**; no lane arrows | MAJOR |
| G09-6 | **Tactile paving invented** | Apron = plain grey tile/cement, **no yellow tactile strips** | Bright **yellow tactile strips** along both curbs (0–1280 × 430–470) | MAJOR |
| G09-7 | **Trees character wrong** | 法桐 plane trees, **pale grey/tan mottled trunks** (lighter/whitish bases), **airy spring light-green** foliage, limbs leaning over road, ~7–9 m spacing, big leaning trunk crossing the phone-mall fascia | Dense **dark-green summer canopy** corridor, **dark brown trunks**, symmetric, no lean, denser crowns; no whitewashed/light bases | MAJOR |
| G09-8 | **Building height/material drift** | Left 2–3F grey/white tile, dark-framed windows; right 3F tan/beige-brown tile, **white fascia + glass phone-mall**; flat roofs | Left 3F cream/beige w/ white classical cornices + big grey windows (3D ≈ 40–200 × 110–290); right 4F tan-brown w/ balcony bands + white-sill windows (3D ≈ 900–1280 × 0–290); no phone-mall glass front | MAJOR |
| G09-9 | **Apron/setback & tree pits** | Right ≈ 6–8 m grey tile apron w/ square tree pits + 15–20 parked scooters + green tarp pile; left ≈ 4–5 m concrete apron | Narrower sidewalk, small dark tree pits, no scooter rows, no tarp/props, no wide apron depth | MODERATE |
| G09-10 | **Sky / light / shadows** | Overcast white, soft diffuse light, faint shadows | Blue sky with clouds, strong sun + dappled tree shadows (nice but not GT) | MODERATE |
| G09-11 | **Poles/signage furniture** | Poles + **overhead wires dense**, pole banners, T-arm streetlight, utility boxes | Pole at 853–882 w/ wires, one T-arm lamp, banners minimal; no pole banners | MODERATE |
| G09-12 | **Far vista / mid content** | Distant hazy tree line + low shop rows; far shopping street continues; no high-rises | Similar straight vista + far trees ✓; distant far buildings pale; **no high-rises** ✓ | — (match) |

What 3D *does* share with GT: tree-lined east-west commercial street on the same bearing (≈ 85°), 2-4 storey shop rows both sides with similar left/right height ordering, plane-tree species idea on both curbs, e-scooters/trikes present, a utility pole + overhead wires, straight sightline to a hazy vanishing point, and warm shop interiors where the GT has glass fronts. That is the **entire** overlap — every legible sign, every vehicle, every pedestrian, the road paint, the tree character, the sky and the apron differ.

## 2.4 1:1 Real-Streetview Fidelity Score (`shot_09`)

| Dimension | Weight | Score | Why |
|---|---|---|---|
| Road cross-section & markings | 20% | 3.0 | Yellow broken centre line missing (white lines instead), yellow tactile strips invented, otherwise open-curb 2-lane layout roughly right |
| Building massing / storeys / facades / setback | 25% | 4.0 | Left/right storey counts & tan-vs-cream colours roughly in the right family; but left grey/white tile & right white-fascia glass phone-mall missing; normal classical cornices invented |
| Signage & shop names | 15% | 1.0 | **Zero real shop names** — whole signage set invented (小超市便利店/烟酒百货/五金水暖/新日电动车/鑫源建材) |
| Vehicles / traffic / props | 20% | 3.0 | Vans/trikes present but no white Skoda/grey car, no flatbed trike, no teal e-trike truck, no blue small truck, no 20-scooter apron row, no scooter rider |
| Trees / sky / atmosphere / landmark | 20% | 4.5 | Species idea + both-sides line-up right; but dark dense brown-trunk canopy vs pale airy spring 法桐; blue sky vs overcast; no leaning trunk over fascia |
| **Weighted 1:1 Fidelity** | 100% | **3.50 / 10** | **Overall: only the generic street typology matches; specific Yutai content (signs, fleet, pedestrians, road paint, trees) is invented.** |

## 2.5 Top 3 Actionable Wave 12 Fixes (`shot_09`)

1. **[Div-1] Replace the invented signage/facade set with the real 鱼新一路 set + real facade atlases:** left ground-floor board order 「兰州拉面·鱼台分店」(green slat, yellow chars) → 「…米线」(yellow slat, red chars) → 「华莱士 炸鸡汉堡」(red board, yellow 炸鸡, white 华莱士, 「全国连锁」 line) → 「千串百味 回转小火锅」(maroon slat) → red-3D-char shop → blue telecom-logo shop, with red lanterns under eaves; right: **「…东手机商城」** red 3D chars on white fascia, 「全网通」 blue/orange loan, 「OPPO R9 全面上市」 green strip, vertical blue 「维修手机」, tan 「…宾馆」 sign, green 「鱼…」 edge shop; add the **glazed phone-mall storefront** with posters/glass doors; make left a **2–3F grey/white tile** shell, right a **3F tan/beige-brown tile** shell with flat parapet (remove classical cornices/balconies).
2. **[Div-4] Fix trees + vehicles + pedestrians to real Yutai:** rebuild 09's trees as **法桐 plane trees** — pale grey/tan mottled trunks with lighter/whitish bases, **airy spring light-green** foliage, ~7–9 m spacing in square tree pits, including the **big leaning trunk sweeping across the phone-mall fascia** (≈ 950–1010 × 170–430 in GT); add the **white Skoda + grey sedan** mid-road, **blue flatbed cargo tricycle** left, **red enclosed e-trikes**, **teal enclosed e-trike truck + blue small truck** right, white sedan far, **~15–20 e-scooters parked in a row** on the right apron, the **woman in red blazer on a white e-scooter** fg-left and **3 schoolchildren in blue-white uniforms with red backpacks** on the right apron.
3. **[Div-2] Correct the 09 road surface & apron:** replace the 3D white center lines with a **single yellow broken centre line** + white edge lines; delete the **yellow tactile strips** on both curbs; keep open curb (no guardrails) and rebuild the right curb setback as a **≈ 6–8 m grey tile/cement apron with square tree pits** and left as **≈ 4–5 m concrete apron**; add pole banners, a T-arm streetlight and denser overhead wires (Div-4), and switch sky/light to **overcast white** flat diffuse (Div-5).

---

# Cross-Target Notes

1. **Global mismatch driver:** both 3D audit shots use a bright blue-sky summer palette with lush, dark, manicured trees, clean new asphalt, yellow tactile strips, tiled sidewalks and HUD/bike-cockpit. The 2016 real Yutai captures are **overcast, hazy, weathered, crowded with enclosed e-trikes (电瓶三轮篷车) and utility-wired poles** — that real county-town character is the single largest gap across both targets.
2. **Marking conventions:** real 04 has **no painted centre line** (physical median fence isolates directions); real 09 has a **single yellow broken centre line**. Neither GT has bike-lane icons, lane arrows, double-yellow, or curb-side fences.
3. **Street-tree whitewashing (树干涂白):** in these two frames the trunks read as pale grey/tan plane bark with lighter bases; no stark white paint band is clearly legible (and 04 has essentially no street trees near-field). Do not add bright-white bands blindly — match pale/light-grey plane trunks.
4. **Road-name check:** 04's real Baidu station is **孝贤大道** (3D says 湖陵二路); 09 matches **鱼新一路**. Worth verifying the 孝贤大道/湖陵二路 naming boundary (Div-5 HUD / Div-2 road data).
5. **No buses** appear in either GT frame; **no bridge/civic silhouette** appears in either frame (flat 2–9 storey county-town shop rows; 04's only vertical landmark is the blue-billboard telecom tower).

## Files written (all under `/tmp/yutai-real-streetview-gt/` + scratch crops)
- `/tmp/yutai-real-streetview-gt/shots/gt_shot_04.png` (1280×720, 1,168,741 B)
- `/tmp/yutai-real-streetview-gt/shots/gt_shot_09.png` (1280×720, 1,509,009 B)
- `/tmp/yutai-real-streetview-gt/meta/slot-03.json` (2 ok, 0 failed)
- `/tmp/yutai-real-streetview-gt/reports/slot-03.md` (this report)
- Scratch inspection crops: `/tmp/qa3_w12/*.png` (non-repo, read-only GT/3D sources)

**Final 1:1 Fidelity Scores: `shot_04` = 2.80 / 10 · `shot_09` = 3.50 / 10 · Slot-3 mean = 3.15 / 10.** Both fail 1:1 ground-truth fidelity; Wave 12 must rebuild road cross-section (04 centre fence / 09 yellow broken line), real signage+facades, vehicle fleets (篷车 / sedans / scooters), pedestrians, and plane-tree character to close the gap.
