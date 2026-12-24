# QA-10 — WAVE 12 PHASE-0 · REAL BAIDU STREETVIEW 1:1 GROUND-TRUTH vs 3D REALITY-GAP AUDIT (SHOTS 17 & 18)

**Auditor:** QA-10 (Division 6 / GEMINI-N-Accept-6)
**Date:** 2026-12-24 ~22:45 CST
**Workspace lock:** writes ONLY under `/tmp/yutai-real-streetview-gt/` (`shots/gt_shot_17.png`, `shots/gt_shot_18.png` via the mandated fetcher, `meta/slot-10.json`, this report; scratch zoom crops under `/tmp/yutai-real-streetview-gt/slot-10-crops/`). Zero tracked-repo edits, zero `dist/` writes, zero browsers, zero builds, port 4188 untouched.
**Verdict tone:** brutal, zero grade inflation. Fidelity is judged 1:1 against the real 2016-04-12 Baidu panorama perspective projected from the exact 3D camera pose (FOV 72°).

---

## 0. Fetch Summary

Command run (as mandated):
```
/Users/bytedance/project/bike-around-yutai/.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets shot_17,shot_18 --slot 10
```
Result: `2 ok, 0 failed`.

| Field | `shot_17` | `shot_18` |
|---|---|---|
| `targetId` | `shot_17` | `shot_18` |
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_17.png` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_18.png` |
| 3D PNG (paired, same pose) | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/17_yuxin1_real_shopfronts.png` (mtime 2026-12-24 17:36:53, 1,262,468 B) | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/18_sinopec_school_gate.png` (mtime 2026-12-24 17:36:53, 1,053,497 B) |
| `sid` | `09016300011604121221026315H` | `09016300011604121221068965H` |
| `captureDate` | `20160412` (timeline `201604` only) | `20160412` (timeline `201604` only) |
| `zoomLevel` / `tileGrid` / `panoSize` | `4` (z4) / `8x4` / `4096×2048` | `4` (z4) / `8x4` / `4096×2048` |
| `stationDistM` | **7.27 m** (station world 371.15, 626.66) | **6.52 m** (station world 420.49, 624.16) |
| `freshnessViolation` | **false** | **false** |
| `epochPolicy` / `epochFallback` | `nearest_any_epoch_2016_sole_zone` / false | `nearest_any_epoch_2016_sole_zone` / false |
| GT image size | 1280×720 | 1280×720 |
| `worldX`, `worldZ` | 364.0, 628.0 | 427.0, 623.73 |
| `yawDeg` / `pitchDeg` / `fovDeg` | `-60.161` / `0.0` / `72.0` | `-66.749` / `-0.501` / `72.0` |
| `bearingDeg` | 60.161° (ENE) | 66.749° (ENE) |
| camera height | 1.52 m (first-person, riding) | 4.0 m shot pos (GT projection camera 2.32 m above ground; shot `pos [427,4,623.73]`, `lookAt [463.75,3.65,607.94]`) |
| `stationRoadName` / heading | 鱼新一路 / moveDir 85.46 | 鱼新一路 / moveDir 85.24 |
| GT render stats | meanLum 141.19, nonBlack 0.993 | meanLum 182.83, nonBlack 0.9999 |
| `panoPath` | `/tmp/yutai-sv-cache/panos/09016300011604121221026315H.jpg` | `/tmp/yutai-sv-cache/panos/09016300011604121221068965H.jpg` |

**1:1 Fidelity Score (0.00–10.00):** `shot_17` = **4.60 / 10** · `shot_18` = **2.80 / 10**.
(Shot 17 earns credit for a camera pose and two genuine photo-atlas shopfronts that match the real shops; the surrounding 60 % of the frame is a different, idealized street. Shot 18's headline landmark placement is largely fabricated — a school gate that does not exist in the real 2016 frame and a gas station displaced ~50–90 m into the foreground.)

---

## 1. TARGET `shot_17` — `gt_shot_17.png` vs `17_yuxin1_real_shopfronts.png`

### 1.1 Metadata Header
- `targetId`: `shot_17` — 鱼新一路实景商铺 · 百度街景立面 / 电线杆 / 三轮车
- GT PNG: `/tmp/yutai-real-streetview-gt/shots/gt_shot_17.png` (1280×720, fresh 22:38:29)
- 3D PNG: `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/17_yuxin1_real_shopfronts.png` (1280×720)
- `sid`: `09016300011604121221026315H` · `captureDate`: `20160412` · `zoomLevel`: `4` (z4, 8×4) · `stationDistM`: `7.27`
- `yawDeg`: `-60.161` · `pitchDeg`: `0.0` · `fovDeg`: `72.0` · camera height `1.52 m` · `freshnessViolation`: `false`

### 1.2 Real Baidu Streetview Inventory (what is actually there, 2016-04-12)

**Concrete signs & Chinese text visible (left → right, exact glyphs read from GT + full pano):**
- Far-left red sign (partially cut by frame): `…家电` with appliance photos, `维修各种小家电 / 电脑配件 / 电话:13562745845 / 批发` and a red vertical `…` banner at the door; red lanterns under the eaves.
- Large blue sign: **`洛阳轴承集团`** (huge white glyphs), `LUO YANG ZHOU CHENG`, `…兴瑞轴承有限公司`, `三…带座总代理`, phones **`13562785548`** and **`6212739`**; hanging red vertical banner **`洛阳轴承`** at the doorway.
- Blue sign: **`鹏…手机 全国连锁`** (partly tree-occluded; icons of shaver/radio/radio-cassette/MP3/keyboard), `手机配件 手机维修`, `打火机 · 电动剃须刀`, `收音机 · 复读机 · 小家电`, `内存卡 · 电脑配件 · 键盘`, `电话…`.
- Next signs: black/yellow **`重庆小面`**; red **`黄焖鸡`** with mascot logo; pink-red vertical **`金鑫宾馆`** (4 chars); a dense yellow price-list board with red text; red/white vertical **`步行街`** sign (yellow header); small red vertical **`宾馆`**; orange/red canopy tents at kerbside; red-hooded e-trike under the tent.
- Rooftop billboard over the corner building: huge arc billboard **`天高任飞 海阔任游`** (beach chairs, sea) + phone **`13355183538`** + slogan `人人尽责…`; below it the 2nd-storey stacked-balcony facade and red sign **`泰顺机电城`** (`专业电动工具 气动工具 手动工具 焊割设备`) + red **`同乐小家电`**.
- Right side (north side, further east): 3-storey tan/brown-brick building with a long red roofline banner with yellow text; ground-floor shops with red signs; a blue-green roadside kiosk/sign; a small green street sign near the pole.

**Buildings / stories / materials / roof forms / setbacks:**
- Left shop row: mostly 1–2 storey, tiled/painted columns, glass doors + roller shutters, dark-brown tiled upper facade with a corrugated lean-to roof band; **2-storey corner block** carrying the big arc billboard (curved roofline), with a recessed 2nd-floor balcony colonnade.
- Directly behind/east of the row: **5-storey tan/ochre tiled residential building** with vertical grey-blue window strips and enclosed balconies (GT frame ≈ x 560–710, y 165–360); flanked by 2-storey white-tile low blocks and a grey/white 2-storey building with small windows. Far-east low 1–2 storey shops; distant low-rise white skyline with a hazy horizon.
- Shopfronts sit **directly on a hardened concrete apron** with no planted setback (apron depth ≈ 4–6 m, then kerb/gutter, then carriageway). No lawn anywhere in frame.

**Road cross-section (real):**
- Wide, worn **grey-brown asphalt carriageway**, **no lane markings whatsoever** in frame — no center divider, no double-yellow, no white lane lines, no stop line, no zebra crossing, no bike-lane markings or bicycle stencils.
- **No 机非隔离护栏** (no motor/non-motor guardrail), no median barrier, no bollards.
- Left edge: a **dark open concrete drainage gutter / stone kerb strip** (~0.4–0.6 m) separating the concrete apron from the asphalt; the apron is cracked weathered cement slabs with a round cast-iron manhole cover, red plastic bucket, blue bicycle, blue/white e-scooter, stacked tires, oil drums/barrels, plastic crates, sacks, tarp stalls (orange/blue-white striped canopy), and a thick concrete utility pole with small-ad stickers and a vertical **`小家电`** pole banner.
- Right edge: open apron with parked white/grey cars, hedge planter, low shop plinth.

**Landmark / silhouette details:** no bridge, no civic building; dominant silhouettes are the **arc billboard** on the 2-storey corner block, the **5-storey tan tiled block**, the **3-storey tan-brick building with red roofline banner** on the right, and **sagging overhead cables** fanning across the sky from the foreground concrete pole.

**Street trees & traffic / props (real):**
- Street trees: 2–3 **sycamore / Platanus** trees in front of the shops with **sparse bright spring-green leaves** (April foliage; canopy partially overhangs the shop signs); square tree pit in the concrete apron. Trunks are **mottled grey-brown — NOT whitewashed** (the pale lower bands are ad stickers on the concrete utility pole, not tree whitewash). Distant trees line both sides far east.
- Traffic: multiple **电瓶三轮篷车 / 电动三轮** (orange-red enclosed canopy trike, red cargo trike with driver), e-bikes/scooters (yellow delivery box rider, helmeted rider, two more riders ahead), a man in dark clothes walking in the road, parked bicycles and e-scooters along the frontage, **grey sedan, white sedan, white SUV, dark-blue minibus with white lettering** on the right, a **white box truck** driving away, distant vans/bus; 1 utility pole with crossarms + many **overhead power/telecom wires**.

**Lighting / weather (real):** flat overcast/hazy bright-white sky, very soft/no cast shadows, muted colors, slight haze in distance. April, midday-ish.

### 1.3 Brutal 3D vs Real-Photo Reality Gaps (`shot_17`)

| # | Real photo | 3D render | Gap |
|---|---|---|---|
| 1 | Shop row continues: `鹏…手机 全国连锁` → `重庆小面` → `黄焖鸡` → `金鑫宾馆` → yellow price board → `步行街` → orange tents; 2-storey corner block with balcony colonnade + rooftop arc billboard `天高任飞 海阔任游 13355183538`; **5-storey tan tiled building** right behind the row (x ≈ 560–710, y 165–360) | Only `家电`-wall + `洛阳轴承`-wall real facades; east of bld_01587 a **grey corrugated shed** + plain white low strip; **no 重庆小面/黄焖鸡/金鑫宾馆/步行街 shops, no coral-red upper floor, no arc billboard, no 5-storey tan block** (empty sky / small distant generic tower) | **Massive** — ~2/3 of the frontage and the entire upper-storey skyline are missing or substituted |
| 2 | `bld_01587` blue sign headline **`洛阳轴承集团 / LUO YANG ZHOU CHENG`** is the dominant element | The 3D tile top edge (`y_max = 6.26`) **slices off the headline glyph row** — only blue/white glyph fragments remain under the white parapet (x 483–560, y 291–297); `62785548 / 6212739` + `洛阳轴承` are present | Large — the real sign's main lettering is clipped in the atlas/3D |
| 3 | **Thick weathered concrete utility pole** at foreground-left (GT x ≈ 150–190, y 0–620) with vertical `小家电` banner + **dense sagging black cable web** across the whole sky | Foreground pole **removed** (Wave 8 framing shift); at that spot a 3D sycamore trunk; only a couple of distant poles, **no cable web** | Large — the defining foreground foreground layer of the real frame is absent |
| 4 | Bare weathered asphalt, **zero paint**; cracked concrete/dirt apron; open **drainage gutter**; manhole; red bucket; bicycle; barrels; tires; crates; tarp stalls; red lanterns; red ribbon streamers on the tree; e-trikes/e-bikes parked | Clean **grey paver sidewalk + yellow tactile strip + yellow granite curb + yellow edge lines + white lane dividers + zebra crossing** (≈ x 815–1040, y 355–390); 2 tree pits; only 2 trikes + 1 tiny red cart; no gutter/ditch, no buckets/barrels/bicycle, no tents, no streamers | **Massive** — the 3D invents a modernized, sanitized streetscape |
| 5 | Right side: 3-storey tan-brick building with **long red roofline banner**, ground shops, hedge, **parked grey/white sedans, dark-blue minibus, white box truck**, e-bike riders | Right side = wide empty plaza, 2-storey white block, 2-storey grey corrugated sheds, distant beige residential towers; a few tiny parked trikes; **no red-banner building, no sedans/minibus/box truck** | **Massive** — right third is a different block |
| 6 | Spring sparse bright-green sycamore crowns (April 12), overcast white sky, flat soft light | Dense dark summer-green low-poly crowns; saturated blue sky with cumulus; crisp long afternoon shadows | Large — wrong season, weather, lighting and tree species look |
| 7 | Shop signage color mix: red/blue/yellow boards, yellow `步行街`, salmon `金鑫宾馆` | 3D facade shows photo text from a neighboring wall (`继续进行中 / 一店 / 看戏机批 / 信誉至上`), partly cut at frame left; the shop names after `洛阳轴承` don't exist | Large — partial real match then invention |

### 1.4 1:1 Real-Streetview Fidelity Score
**`shot_17` = 4.60 / 10.**
Justification: the camera coordinate is within 7.3 m of the real Baidu station, the first 30–40 m of shopfront (`家电 / 13562745845`, `洛阳轴承 / 6212739 / 13562785548`) is **genuine reverse-projected photo ground truth** and reads credibly; the road/side orientation and general "commercial street with sycamores" gestalt hold. But: missing the rest of the shop row + rooftop billboard + 5-storey tan building, missing the foreground utility pole/cable web, fabricated paver/tactile/yellow-curb/zebra/lane paint where reality has bare asphalt, wrong right-side buildings/vehicles, wrong season/sky/light, missing e-trikes/e-bikes/props → the frame reads as a *stylized, genericized* street with one authentic shopfront patch, not the real 鱼新一路.

### 1.5 Top 3 Actionable Wave 12 Fixes (`shot_17`)
1. **Div-1 (real facades/atlases) — complete and de-clip the real shop row.** Re-window `bld_01587:1` upward to include the full `洛阳轴承集团 / LUO YANG ZHOU CHENG / 兴瑞轴承有限公司 / 带座总代理` headline (raise `y_max` to include the top sign row, or retouch the top edge), and add/replace the east continuation with the real `鹏…手机 全国连锁`, `重庆小面`, `黄焖鸡`, `金鑫宾馆`, `步行街` facades plus the 2-storey corner block with the **`天高任飞 海阔任游 13355183538` rooftop arc billboard** and the **5-storey tan tiled backdrop building** (add to `public/data/yutai-ir.json.gz` or a landmark module).
2. **Div-2 (road cross-section / kerbs / aprons) — de-modernize 鱼新一路 at shot 17.** Per GT: remove yellow tactile strip, yellow curb, white lane dividers, yellow edge lines and the mid-block zebra at this block (IR itself says `has_guardrail:false, has_median:false`, and the real road has **no paint at all**); rebuild the north frontage as a **cracked concrete/cement shopfront apron** with an open **concrete drainage gutter** strip at the kerb, manhole cover, and no brick paver band; keep the asphalt worn grey-brown.
3. **Div-3 + Div-4 (buildings/setbacks + trees/props) — restore the real foreground & right side.** Bring back the foreground **weathered concrete utility pole + vertical `小家电` banner + sagging overhead cable bundle** (either re-add the pole to the scene and reframe slightly, or place the camera so the real pole lands at GT x ≈ 150–190, y 0–620); replace the right-side empty plaza with the **3-storey tan-brick building + long red roofline banner + hedge + parked grey/white sedans + dark-blue minibus + white box truck**; add e-trikes/e-bikes/scooters, orange canopy tents, red ribbon streamers + red lanterns on the sycamores, and swap spring sparse foliage + overcast hazy flat light for the current summer/blue-sky treatment (**Div-5**).

---

## 2. TARGET `shot_18` — `gt_shot_18.png` vs `18_sinopec_school_gate.png`

### 2.1 Metadata Header
- `targetId`: `shot_18` — 中石化易捷加油站 & 谷亭镇建设小学门楼
- GT PNG: `/tmp/yutai-real-streetview-gt/shots/gt_shot_18.png` (1280×720, fresh 22:38:29)
- 3D PNG: `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/18_sinopec_school_gate.png` (1280×720)
- `sid`: `09016300011604121221068965H` · `captureDate`: `20160412` · `zoomLevel`: `4` (z4, 8×4) · `stationDistM`: `6.52`
- `yawDeg`: `-66.749` · `pitchDeg`: `-0.501` · `fovDeg`: `72.0` · GT projection camera height `2.32 m` (shot free-cam pos `[427, 4.0, 623.73]` → lookAt `[463.75, 3.65, 607.94]`) · `freshnessViolation`: `false`

### 2.2 Real Baidu Streetview Inventory (2016-04-12)

**Concrete signs & Chinese text visible (GT left → right):**
- Left 1-storey shop row (north side, west-to-east before the station):
  - Blue billboard with a beverage bottle + blurred man's face (personalized ad; red text at left edge `…`).
  - Blue sign with sun/mountain + `…老…` (partly hidden by the pole/banner).
  - Blue sign `…炸酱面` (noodle bowl + man photo; likely `老北京炸酱面`).
  - Orange sign **`糁汤馆`** (white/orange lettering, subtitle `糁汤 · 羊汤 · …`).
  - Blue sign **`海洋静雅`** (four white glyphs; small phone/details line beneath; 末字辨认为“雅”，清晰度有限).
  - Vertical red sign **`朝鲜冷面`** at the kerb (4 chars, white on red); blue/purple shop signs further east.
- Utility pole (left-center, x ≈ 165–210, y 0–470) wrapped with a long vertical banner/poster; sagging cables everywhere.
- Center-left far: **Sinopec canopy** — red fascia with white **`中国石化 SINOPEC`** + white emblem end-caps on grey/white square columns; behind it a **tall yellow-ochre 5–6 storey building** with vertical window columns and an **external steel staircase** on its west face; orange-red signs at its ground floor; red vertical **`批发`** sign at the station entrance; low grey/white service building/kiosks behind the canopy.
- Right side 2-storey raw brick/tan house (GT x ≈ 1100–1280, y ≈ 240–400): unfinished window openings, large **blue-white billboard hoarding** on the upper wall, ground-floor red sign **`刘强电器`** (yellow/white glyphs on red); adjoining low shop row; further east (in the pano, beyond frame) `瑞宏宾馆`, `生鲜卖场`, `智慧树童车总汇` etc.
- No text for `谷亭镇建设小学`, no school gate archway, no `好好学习 天天向上`, no flagpole, no `EASY JOY / 易捷` sign anywhere in the real GT frame.

**Buildings / stories / materials / roof forms / setbacks:**
- Left/north: continuous **1-storey shop row** with white-tile/plaster columns, roller shutters + glass doors, flat concrete roof band; behind it the yellow 5–6 storey tower at the station.
- Right/south: **2-storey raw red-brown brick/tan plaster house** with bare window openings and billboard hoarding; 1-storey low shops east; distant pink/red high-rise apartment towers (x ≈ 960–1040, y 270–310); generic mid-rise skyline in haze.
- Apron set-back: shops open directly onto a dirt/weathered-concrete hardstand 4–6 m deep (no kerb pavers, no tactile strip, no grass); the Sinopec forecourt is a broad concrete pad behind the roadside hardstand.

**Road cross-section (real):**
- Wide single **grey-brown bare asphalt** carriageway with **zero paint** — no center double-yellow/divider, no lane lines, no stop line, no zebra, no bike-lane markings or bicycle icons. A few white debris specks; slight patches/crown.
- **No 机非隔离护栏**, no median, no bollards; both edges are **hardened concrete/dirt shopfront aprons** (门前硬化水泥坪) with potholes, dirt, parked bikes/e-trikes, debris; no raised kerb stone / no paver sidewalk.
- Parking on right apron: blue open-bed cargo trike (x ≈ 985–1050), bicycles, green-tarp cart, dark sedan.

**Landmark / silhouette details:** Sinopec canopy + tall yellow tower + external steel stair is the only real landmark; no bridge, no school gate; **two leaning/vertical utility poles and a high wire-catenary web dominate the sky**; right side is a flat 2-storey raw-brick streetwall, no red steel arch.

**Street trees & traffic / props (real):**
- Trees: thin early-spring trees with **sparse pale yellowish-green leaves** (right side near the 2-storey brick house, x ≈ 900–1060, y 250–420; a small sapling at left edge near the shops). Trunks grey-brown, **not whitewashed** (no 涂白 seen in this frame or the 360° pano crop).
- Traffic (real): **red enclosed 电瓶三轮篷车** driving toward camera (x ≈ 410–515, y 375–510), **red cargo e-trike** with driver (x ≈ 620–720, y 365–440), **blue-covered e-trike** with driver, **white box truck** driving away (x ≈ 815–860, y 350–405), white sedan (x ≈ 890–920), dark sedan right, **3–4 blue flatbed trucks** parked at Sinopec (x ≈ 640–750, y 365–390), white van/pickup by shops, **woman in blue jacket on green/yellow e-bike** foreground-right (x ≈ 1040–1150, y 440–610), scooter rider far left, man walking at right edge (x ≈ 1255–1280, y 395–465), several pedestrians near the shops.
- Props: blue ice-cream freezer box by the shops; parked yellow shared bikes + red/black scooters; white SUV; orange-toned bollard? none; overhead cables with big loops.

**Lighting / weather (real):** overcast bright-white hazy sky, flat shadowless diffuse light, dust/haze, muted low-saturation palette.

### 2.3 Brutal 3D vs Real-Photo Reality Gaps (`shot_18`)

| # | Real photo | 3D render | Gap |
|---|---|---|---|
| 1 | **No school gate** anywhere in the GT frame. Right side = 2-storey raw red-brick/tan house with blue billboard hoarding + `刘强电器` red shop sign + low shop row. The real `谷亭镇建设小学` frontage (if it exists) is not at this spot/angle | 3D builds a full **`谷亭镇建设小学` red steel-frame archway + white-tile pillars + `好好学习 天天向上` wall + whitewashed flanking walls + hedge + flagpole with red flag + annex courtyard + teaching wing** at x ≈ 1020–1280, y ≈ 300–470 | **Fabricated landmark** — the 3D's right-hand hero does not exist in the real 2016 street view; it replaces the real 2-storey brick house/`刘强电器` block |
| 2 | Sinopec station is **~90–100 m ahead** on the north side (fascia spans ≈ 16° / ~200 px at GT x ≈ 460–660, y 265–320), behind a left shop row; **tall yellow-ochre 5–6 storey tower with external steel stair** rises right behind/above it; **3–4 blue flatbed trucks** parked in front; red vertical `批发` sign; canopy columns slender grey/white | 3D Sinopec sits **~15 m from camera** filling the left foreground (canopy x ≈ 0–590, y ≈ 230–480; fascia clipped at x=0); giant **`EASY JOY 易捷便利店`** storefront with shelves/coolers; 5-storey pale-brick residential block behind (not the yellow tower); 2 parked sedans + attendant; no blue trucks; no `批发` sign | **Massive spatial + scale fabrication.** The 3D anchor is 26 m west of the real pano location (see `src/world/yutaiMicroScenes.ts:7014–7030` comment: station "shifted 26 m west" from pano 1108555H at ENU (468.41, 622.41)); the whole left third is a close-up gas-station tableau instead of a mid-distance canopy behind a shop row |
| 3 | Left/north side has a **continuous 1-storey shop row** with beverage billboard, `…炸酱面`, `糁汤馆`, `海洋静雅`, vertical `朝鲜冷面`, white-tile columns, blue freezer, parked bikes | 3D left side is **all Sinopec forecourt** (grey pavers, pumps, sedans, Easy Joy); **zero shops** between camera and station | **Massive** — an entire real frontage row + its signs are missing |
| 4 | Road: worn **bare asphalt, zero paint**, dirt/concrete hardstand aprons, debris, no kerb pavers | 3D: **grey paver sidewalks + yellow tactile strips + yellow granite curbs + yellow edge lines** (no center paint in frame, but full sidewalk infrastructure), clean asphalt, dark rectangular tree pits | Large — again a modernized, fictional sidewalk treatment vs real mud/concrete aprons |
| 5 | **Huge sagging black cable arcs** crisscross the whole sky; leaning utility pole at left-center; hazy overcast white sky; flat shadowless light; early-spring thin trees | 3D: clean **blue sky with cumulus**, crisp directional afternoon shadows, only a few thin streetlight poles, **no cable catenary web**, dense dark-green avenue trees | Large — weather/sky/wire infrastructure/season all differ |
| 6 | Traffic dominated by **电瓶三轮篷车** (2 red enclosed trikes, covered e-trike), e-bikes, box truck, blue flatbed/cargo trikes | 3D: two parked sedans + attendant at pumps, ~10 parked clone trikes far on sidewalk, one townsman walking; **no moving e-trikes/box trucks/flatbed trucks** | Large — vehicle population and motion are wrong |
| 7 | Sinopec fascia is plain red `中国石化 SINOPEC` with emblem end-boxes at distance; no `EASY JOY` sign legible; station behind row | 3D canopy fascia repeated huge `中国石化 SINOPEC` + `SINOPEC` emblem + enormous `EASY JOY 易捷便利店` green/amber storefront with shelves | Moderate–large — branded detail over-stated; real station has no visible Easy Joy storefront at this angle |

### 2.4 1:1 Real-Streetview Fidelity Score
**`shot_18` = 2.80 / 10.**
Justification: essentially only the broad "wide road, Sinopec somewhere on the north side" premise matches. At the actual GT pose: location/scale of Sinopec is off by ~50–90 m (station pulled 26 m west + modeled oversized in foreground), the real left shop row (`炸酱面/糁汤馆/海洋静雅/朝鲜冷面`) is missing entirely, the 3D's right-hand `谷亭镇建设小学` archway/motto wall/flagpole does not exist in the real 2016 frame (real: 2-storey brick house + `刘强电器`), the tall yellow tower + blue flatbed trucks are missing, road markings/sidewalk pavers are fabricated, and sky/wires/light/vehicles are all mismatched. It is a "plausible Chinese county street" but not the real 鱼新一路 block at `sid 09016300011604121221068965H`.

### 2.5 Top 3 Actionable Wave 12 Fixes (`shot_18`)
1. **Div-3 (buildings/setbacks/landmarks) — de-fabricate the school, restore the real south frontage.** Remove (or relocate to a verified real-world site away from Shot 18) the `谷亭镇建设小学` archway, `好好学习 天天向上` wall, whitewashed walls, flagpole and annex courtyard from x ≈ 440–470 south side; build instead the real **2-storey raw red-brown brick/tan house with blue-white billboard hoarding + red `刘强电器` shop sign + low 1-storey shop row** with early-spring thin trees; keep the real `海洋静雅`/`生鲜卖场`/`智慧树童车`/`瑞宏宾馆` signs further east as the real arc allows.
2. **Div-3 (spatial) + Div-2 (forecourt) — put Sinopec back where it really is.** Move the Sinopec anchor east from x≈442.5 to the real pano position (~pano 1108555H camera ENU 468.41, 622.41; canopy ≈ x 490–505, z≈598–600, ~50 m east of the shot camera and set back beyond the north shop row), reduce its visual dominance (fascia ≈ 16° angular width at GT distance, not 46 % of frame), add the **tall yellow-ochre 5–6 storey tower with external steel stair** directly behind/next to the canopy, the **3–4 blue flatbed trucks** on the forecourt, red vertical `批发` sign, and de-emphasize `EASY JOY` signage to the real invisible distance level.
3. **Div-2 + Div-4 + Div-5 — rebuild the real cross-section, traffic, wires and weather.** Replace grey paver sidewalks/yellow tactile/yellow curbs/tree-pit squares with **bare worn asphalt (zero paint) + dirt/weathered-concrete hardened shopfront aprons** (with blue ice-cream freezer, bikes/scooters, debris); add the **left 1-storey shop row** (`…炸酱面`, `糁汤馆`, `海洋静雅`, vertical `朝鲜冷面`, beverage billboard on white-tile shopfronts) before the station; add **sagging overhead cable web + leaning utility pole**; populate with **red enclosed 电瓶三轮篷车, red cargo e-trikes, blue flatbed trucks, white box truck, green/yellow e-bike rider, walking man**; switch lighting/sky to **overcast hazy white flat light** with sparse spring foliage; remove the extra sedans/attendant at the pump.

---

## 3. Cross-Target Summary

| Target | `sid` | `captureDate` | `zoomLevel` | `freshnessViolation` | Fidelity |
|---|---|---|---|---|---:|
| `shot_17` | `09016300011604121221026315H` | 20160412 | 4 (z4) | false | **4.60** |
| `shot_18` | `09016300011604121221068965H` | 20160412 | 4 (z4) | false | **2.80** |

**Hard conclusions:**
- The real 鱼新一路 (2016-04-12) is a **wide, bare, unmarked asphalt county road** with **hardened concrete/dirt shopfront aprons**, **no guardrails, no median, no painted bike lanes, no zebra/lane paint**, **no whitewashed tree trunks**, **sparse April foliage**, **overcast flat hazy light**, **heavy sagging overhead cable webs**, and a vehicle population dominated by **电瓶三轮篷车 / cargo e-trikes / blue flatbed trucks / e-bikes / box trucks** — none of which the current 3D render represents faithfully on either shot.
- The 3D's twin failure modes: (a) **modernized invented infrastructure** (paver sidewalks, yellow tactile paving, yellow curbs, lane/zebra paint, clean plazas) where the real street is raw and worn; (b) **fabricated / relocated hero content** (school gate at `shot_18`, oversized near-foreground Sinopec, missing shop rows/rooftop billboard/5-storey tan block at `shot_17`).
- The genuine win to protect: the **reverse-projected facade atlases** for `bld_01591:3` / `bld_01587:1` (and `bld_01585` if made visible) — those walls literally match the real 2016 photo. Div-1 should widen coverage to the rest of the real row and un-clip the `洛阳轴承集团` headline rather than re-invent signs.

---

## 4. Evidence Files (read-only)
- Metadata: `/tmp/yutai-real-streetview-gt/meta/slot-10.json`; targets `/tmp/yutai-real-streetview-gt/targets.json`.
- GT PNGs: `/tmp/yutai-real-streetview-gt/shots/gt_shot_17.png`, `gt_shot_18.png`.
- Full-res source panoramas (read-only): `/tmp/yutai-sv-cache/panos/09016300011604121221026315H.jpg`, `09016300011604121221068965H.jpg`.
- Zoom crops kept under `/tmp/yutai-real-streetview-gt/slot-10-crops/` (`gt17_left_signs.png`, `gt17_mid_signs.png`, `gt17_right_road.png`, `gt17_ground_left.png`, `gt17_east_yellow_signs.png`, `gt18_left_shops.png`, `gt18_center_sinopec.png`, `gt18_right_shops.png`, `gt18_sign_blue6x.png`, `gt18_road_surface.png`, `p17_roof_billboard.png`, `p17_tree_trunk.png`, `p18_hotel_tree_trunk.png`, `p18_right_shops.png`, …).
- Code/data cross-checks (read-only): `src/world/yutaiMicroScenes.ts:7000–7060` (Sinopec "shifted 26 m west" comment + school anchor), `public/data/yutai-ir.json.gz` (`rd_0009 鱼新一路`: `lanes:4, width_m:7.0, bike_lane_w:2.5, sidewalk_w:5.0, has_guardrail:false, has_median:false, surface:asphalt`), `src/world/roadBuilder.ts` (zebra/lane/tactile paving generation).
