# QA-7 · Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth vs 3D Reality-Gap Audit (Slot 07 · `shot_10`, `shot_11`)

**Reviewer:** QA-7 (Resident Acceptance Inspector) → Division 6 / GEMINI-N-Accept-6
**Date:** 2026-12-24 (GT generated 22:30:23–24 CST = 14:30:23–24 UTC; paired 3D captures Wave 10, 17:36:51–52 CST)
**Isolation:** No tracked repo files edited; `dist/` untouched; no builds, no browsers, no port 4188. Writes only under `/tmp/yutai-real-streetview-gt/` (`shots/gt_shot_10.png`, `shots/gt_shot_11.png`, `meta/slot-07.json`, `slot-07-crops/*`, `reports/slot-07.md`).

**Fetch summary:** `fetch_gt_perspective.py --targets shot_10,shot_11 --slot 07` → 2 ok, 0 failed. Both PNGs **1280×720 RGB**, `zoomLevel = 4` (z4, 8×4 tiles, 4096×2048 pano), `freshnessViolation = false`, `zoomFallback = false`.

| Target | sid | captureDate | zoom | stationDistM | stationRoadName | freshnessViolation | GT PNG | Paired 3D PNG |
|---|---|---|---:|---:|---|---|---|---|
| `shot_10` | `09016300011604121422400485H` | 20160412 | 4 | 100.72 | *(empty)* | **false** | `/tmp/yutai-real-streetview-gt/shots/gt_shot_10.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/10_feiyue_renmin_hub.png` |
| `shot_11` | `0901630012210706175630635HM` | 20210706 | 4 | 89.66 | 湖陵二路 | **false** | `/tmp/yutai-real-streetview-gt/shots/gt_shot_11.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` |

> **Ground-truth caveat (both targets):** both targets use `cameraType = aerial_ground_anchor` — the GT station is the nearest Baidu pano to the shot's **lookAt ground anchor**, standing at eye height 2.32 m, pitch +4°, FOV 72°. Neither GT frame actually contains the 3D hero subject. `shot_10`: nearest station is **100.72 m** from anchor (491.15, 751.46) and lands in an old-town/village courtyard alley; nearest on-road candidate is 115.57 m away on 鱼新二路. `shot_11`: station is **89.66 m** west of the government lookAt anchor (28.6, -876.63) on 湖陵二路, looking down the road away from the compound. Scores below therefore measure *1:1 streetscape/context fidelity*, not facade accuracy — the facades themselves remain **unverified by GT**.

---

## TARGET 1 — `shot_10` — 人民商场 / 飞跃时代广场商圈 · 英雄机位

### Metadata
- `targetId`: `shot_10` · `category`: audit_shot · `kind`: free
- GT PNG: `/tmp/yutai-real-streetview-gt/shots/gt_shot_10.png` (1280×720, meanLum 124.41, nonBlack 0.9998)
- 3D PNG: `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/10_feiyue_renmin_hub.png` (1280×720)
- `sid`: `09016300011604121422400485H` · `captureDate`: `20160412` (timeline `['201604']`, sole epoch)
- `zoomLevel`: 4 · `stationDistM`: **100.72** · `stationRoadName`: *(empty)* · `moveDir` 193.16
- Anchor yaw/pitch/fov: **yaw 44.496° / pitch +4.0° / fov 72.0°** (3D shot: pos [530, 23.5, 791] → lookAt [491.15, 0.54, 751.46], pitch −22.5°)
- `epochPolicy`: nearest_any_epoch_2016_sole_zone · `epochFallback`: false · `freshnessViolation`: **false**

### Real Baidu Streetview Inventory (what the 2016 photo actually shows)
- **Scene type:** old-town / village **courtyard compound alley** — NOT a commercial plaza, no mall in frame.
- **Concrete signs & Chinese text visible:**
  - Main gate (x≈480–700, y≈355–505): dark-green double metal doors with gold **`福`** on each leaf (x≈545–575 and 625–655, y≈388–408); red spring couplets with gold characters on both jamb posts — left reads **`福照家门富生辉`** (x≈497–518, y≈375–490), right partially legible (x≈700–720, y≈375–490); red horizontal **横批** strip above door (x≈570–640, y≈360–378; 4 chars, illegible at z4); small red lantern/peony string above (x≈600–670, y≈349–362).
  - Second gatehouse in left alley (x≈290–440, y≈360–460): matching green doors, red couplets both sides, red 横批.
  - Small blue-green sticker/plate on left yellow wall (x≈26–40, y≈300–322); torn paper poster/flyer (x≈22–38, y≈395–432); faint stencil/spray digits bottom-left (x≈0–10, y≈488–512).
  - No shop signs, no brand signs, no road signs anywhere in frame.
- **Buildings / stories / materials / roofs:**
  - Foreground gatehouse: **1-storey 门楼** with pitched **gray clay-tile (小青瓦) roof** and **ridge ornaments (脊兽)** — 5–6 dark figures along the ridge (x≈480–715, y≈265–300); gray/white plastered side walls with red-brown timber door frame; 3 concrete steps (y≈475–520) with a central ramp/drainage slot.
  - Left building: **2-storey** weathered **mustard/ochre mud-plaster wall** with water stains and patch repairs (x≈0–230, y≈0–720); white-painted upper storey with exposed concrete eaves; **metal security grille (防盗窗)** on tall window (x≈120–205, y≈215–480); wall-mounted meter/lamp box + eaves conduit (x≈180–290, y≈0–330).
  - Right-side wall and behind-gatehouse: 1-storey **yellow mud-plaster courtyard wall** (x≈740–1280, y≈280–480) with gray concrete skirt; another gatehouse (green door) visible in right alley (x≈1160–1200, y≈335–390); tile-roof houses behind the tree (x≈760–1050, y≈170–300).
  - Curb setback: no road curb — the alley is wall-to-wall **~4–6 m** wide; gatehouse façade set back only ~2–3 m from the lane edge behind a bare concrete apron.
- **Landmark / civic silhouette:** none. No plaza, no LED, no high-rise; skyline is tiled roofs and tree canopy.
- **Road cross-section:** narrow **concrete lane** (x≈180–740, y≈470–720) and a **hardened bare-concrete apron (门前硬化水泥坪)** before the main gate (x≈380–950, y≈480–720) with expansion joints, cracks, dirt/litter drifts along the left wall base (x≈230–300, y≈430–700); no motor lanes, no centerline, no double yellow, no **机非隔离护栏**, no bike-lane markings/icons, no painted lines, no curb; a small asphalt/concrete lane opening at far right (x≈1140–1280, y≈390–470).
- **Trees & street planting:** one broadleaf tree with feathery compound foliage at right foreground (x≈750–1280, y≈20–470), shaded trunk; a thin background tree (x≈285–330, y≈280–365); spiky yucca-type ornamental plants (x≈840–960, y≈430–485; x≈960–1000, y≈450–490). **No whitewashed trunks** (no roadside trees here); no lawns or hedges — bare concrete + soil strips.
- **Real Yutai traffic/props:** **light-green enclosed electric tricycle 电瓶三轮篷车** with white roof rack, chrome bull bar, wiper, tiny door lettering (x≈930–1280, y≈435–720); a parked motorbike/scooter in left alley (x≈390–425, y≈400–455); red plastic bucket (x≈790–815, y≈485–512); utility pole + cables in right alley (x≈1190–1210, y≈340–470). No streetlights, no bus, no e-bike row.

### Brutal 3D vs Real-Photo Reality Gaps
1. **Total typology mismatch.** The 3D frame is a full glass-and-gold commercial mall block (`飞跃时代广场` LED, `人民商场` roof billboards, 时代影城, 小米之家, KFC/luckin/IMAX, granite plaza, membrane roof, ~82 m frontage); the real photo 100.7 m from the anchor is **1–2 storey ochre mud-plaster courtyard houses with clay-tile gatehouses and green metal 福 gates**. Zero shared architecture, materials, palette, roofline, or scale. The mall's real facade is **unverified** — it is a procedural "generic Chinese mall", not streetview-grounded.
2. **Materials & palette fabricated.** 3D uses dark glass curtain wall, gold mullions, white roof membrane, light-gray granite tiles; real Yutai fabric here is ochre/mustard mud plaster, weathered whitewash, dark gray clay tile, dark green painted steel, crimson couplets, bare concrete.
3. **Streetscape/ground wrong.** 3D has a tiled plaza with a regular grid of hedge planters, shared e-bike bays and lamp posts; the real scene is a tight 4–6 m concrete lane with **hardened cement apron**, drainage slot, dirt/litter margins — no lawn, no hedge grid, no marked bays.
4. **Props generic.** 3D shows a colourful shared-bike/e-bike row; the real local vehicle signature is the **light-green enclosed e-trike 电瓶三轮篷车** (plus old motorbike, red bucket) — absent from 3D.
5. **Signage invented.** 3D displays international chain tenants (`肯德基 KFC`, `瑞幸咖啡 luckin`, `时代影城 IMAX`) and promo tickers; real frame shows only Chinese folk signage (春联/福/横批) — chains unconfirmed by any real capture.
6. **HUD irony.** 3D HUD reads `谷亭老城街巷 · 向北` — which is geographically consistent with the real old-town courtyard fabric right at this anchor, yet the rendered scene is a glass mall; the 3D block edge lacks the old-town courtyard texture that actually surrounds the hub within ~100 m.

### 1:1 Real-Streetview Fidelity Score: **2.50 / 10**
> Brutally low because the only ground-truth photo at this anchor shares **no visual vocabulary** with the 3D render (typology, materials, roof forms, props, signage, ground surface all disagree), and the hero mall cannot be validated against real imagery. A 2.5 reflects the single correct datum (old-town alley fabric is where the HUD suggests) against a fabricated mall spectacle.

### Top 3 Actionable Wave 12 Fixes — `shot_10`
1. **`Div-3` + `Div-1` — Ground the mall in real imagery & keep the old-town edge.** Pull real Baidu/POI facade photos along 鱼新二路 for 人民商场/飞跃时代广场 and replace the generic curtain-wall/LED/billboard set with the real story count, cladding, sign band and setbacks; at the block periphery (within ~100 m of the anchor) build the real **old-town courtyard edge**: 1–2 storey ochre mud-plaster walls, gray clay-tile 门楼 with ridge ornaments, dark-green metal 福 gates, red couplets/横批, red lantern strings. Verify anchor georeferencing so nearest station isn't 100+ m off-road.
2. **`Div-4` — Swap generic props for real Yutai prop set.** Replace shared-bike rows with **light-green enclosed e-trikes 电瓶三轮篷车** (white roof rack, chrome bull bar), parked motorbikes/scooters, red buckets, utility poles + cables, spiky yucca planters; add concrete **门前硬化水泥坪** with expansion joints, cracks, dirt/litter drifts along wall bases; remove lawn/hedge-grid language at the courtyard edge.
3. **`Div-2` + `Div-5` — Real lane cross-sections & signage honesty.** Model the 4–6 m unmarked concrete alley (no centerline/guardrail) at the old-town edge vs the arterial markings only where real road footage supports them; strip unverified international chain tenants (KFC/luckin/IMAX) unless source photos confirm, substituting documented local Chinese signage; reconcile HUD road label (`谷亭老城街巷` vs spec `鱼新二路`) and remove dead flat gray lots.

---

## TARGET 2 — `shot_11` — 鱼台县人民政府 · 英雄机位

### Metadata
- `targetId`: `shot_11` · `category`: audit_shot · `kind`: free
- GT PNG: `/tmp/yutai-real-streetview-gt/shots/gt_shot_11.png` (1280×720, meanLum 134.15, nonBlack 0.9845)
- 3D PNG: `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` (1280×720)
- `sid`: `0901630012210706175630635HM` · `captureDate`: `20210706` (timeline `['202107', '201603']`)
- `zoomLevel`: 4 · `stationDistM`: **89.66** · `stationRoadName`: **湖陵二路** · `moveDir` 355.88
- Anchor yaw/pitch/fov: **yaw 0.0° / pitch +4.0° / fov 72.0°** (3D shot: pos [28.6, 22, -815] → lookAt [28.6, 7, -876.63], pitch −13.68°)
- `epochPolicy`: nearest_2021_within_120m · `epochFallback`: false · `freshnessViolation`: **false**

### Real Baidu Streetview Inventory (what the 2021-07-06 photo actually shows)
- **Scene type:** wide urban arterial (湖陵二路) looking along the road; heavy green shelterbelt both sides; **no government building, gate, flag, emblem, fountain or plaza visible** (compound is ~90 m east/behind the station, excluded by yaw/FOV).
- **Concrete signs & Chinese text visible:**
  - No shop/institution signs in frame. Distant: white rectangular roadside sign board on the left (x≈572–585, y≈392–407, illegible), blue rectangular overhead direction sign near vanishing point (x≈625–635, y≈400–413, illegible), distant pale 11–12-storey slab building (x≈563–597, y≈377–400).
  - Watermarks: Baidu capture hood/logo at bottom centre (x≈430–840, y≈630–720) and faint `©Baidu` watermarks — capture artifacts, not scene.
- **Buildings / stories / materials / roofs:** none legible at street level; behind both tree belts is dark dense foliage; only the far slab tower and a low distant block emerge. No residential blocks, no storefronts visible.
- **Landmark / bridge / civic silhouette:** **not in frame** — GT confirms only a tree-screened corridor; the 3D civic ensemble (stone 5-storey block, portico, `鱼台县人民政府` roof board, emblems, flags, tiered fountain, 4 planting beds, fences) is entirely **unverified** by this capture.
- **Road cross-section:** asphalt arterial, two carriageways split by **double yellow centerline** (x≈300–610, y≈540–600); camera-side (right) carriageway shows **3 motor lanes** with white **dashed lane dividers** (dashes near x≈590–610, y≈470–565 and x≈685–700, y≈458–548), a **solid white edge line** on the right (x≈1150–1268, y≈545–600); **no center median barrier**, **no 机非隔离护栏** anywhere; **no bike-lane markings/icons** on the asphalt; non-motor surface is a **red/pink brick paved path** behind the right-side hedge (x≈1090–1280, y≈438–472); patched, cracked, tyre-polished asphalt (x≈560–740, y≈545–625). Curb/edge: white edge line → narrow shoulder → clipped hedge strip (~1 m) → red-brick path (~2–3 m) → tree line.
- **Street trees & whitewashed trunks:**
  - Right side: mature **法桐 (London plane)** row with mottled pale olive-gray bark, **lower trunks whitewashed (行道树树干涂白) to ~1.0–1.2 m** — clearly visible at x≈1020–1032 y≈398–440, x≈928–944 y≈412–448, x≈1128–1140 y≈435–472, x≈858–870 y≈420–452; spacing ≈8–10 m; full canopy over the right path (x≈760–1280, y≈0–470).
  - Left side: layered belt — back row of tall **毛白杨 / poplars** with whitewashed bases (x≈0–40, y≈300–460; x≈420–470), front row of medium broadleaf (planes/ash) also whitewashed (x≈95–125 y≈400–460, x≈225–250 y≈392–452, x≈415–440 y≈402–452).
  - **Continuous clipped hedges (冬青/黄杨绿篱)** ~0.6–0.8 m high along both kerbs (left x≈0–430, y≈428–472; right x≈760–1280, y≈430–512); no lawns, no flower beds, no planters in frame.
- **Real Yutai traffic/props:** gray-blue MPV (Buick GL8-style, blue plate) in right lane (x≈745–915, y≈445–545); dark sedan ahead (x≈622–648, y≈420–440); white/silver sedan (x≈600–615, y≈415–425); light commercial vehicle far; distant bus-size vehicle near vanishing point. Streetlights: **white/silver poles, single curved arm + dark lamp head** on the right (x≈758–772 y≈235–420; x≈742–756 y≈248–420; x≈668–682 y≈285–420); **white poles with double arms** (main + lower short arm) on the left (x≈300–330, y≈205–420; x≈460–480, y≈280–420); spacing ≈35–40 m; no banners, no decorative lanterns, no overhead cables visible.
- **Sky/light:** overcast milky-white, diffuse shadowless light, no blue sky, no sun disk.

### Brutal 3D vs Real-Photo Reality Gaps
1. **Corridor identity absent from 3D frame.** Real 湖陵二路 at this station is defined by whitewashed-trunk **法桐 + 毛白杨** shelterbelts, continuous boxwood hedges, a red-brick non-motor path, white double/single-arm streetlights and an open 6-lane arterial. The 3D frame shows an enclosed granite-tile civic plaza with 4 flower-bordered planting beds, fences, a fountain — **zero** of the real corridor's vegetation or street-furniture grammar; black classic lantern poles in the 3D are not present in real Yutai.
2. **Hero unverifiable / likely stylised.** The 3D `鱼台县人民政府` facade (5-storey beige stone, 6-column portico, roof-giant red board, 2 emblems, foreground flag, tiered fountain, geometric beds) is not contained in the real capture — no real-photo evidence for story count, column count, emblem scale, sign dimensions, forecourt design, or even the open square's existence. Treat as art-directed, not grounded.
3. **Road markings & path types missing.** No double-yellow centerline, dashed lane lines, solid white edge line, patched cracked asphalt, red-brick bike path, or boxwood hedge strips anywhere in the 3D shot; 3D foreground is a uniform granite plaza with yellow diamonds and clipped hedges inside beds only.
4. **Trees wrong.** 3D trees have stylised rounded canopies and dark bare trunks with no whitewash, plus small conical conifers; real Yutai has tall planes with mottled bark + whitewashed bases, tall poplars behind, and clipped hedges — none of that signature is present.
5. **Vehicles/traffic absent.** Real corridor carries MPV + sedans + light vehicles; the 3D shot is completely empty — no vehicles, no pedestrians.
6. **Background & weather mismatch.** 3D backdrop is cream/peach residential blocks with solar heaters and boxy beige towers under warm blue sky + crisp long shadows; real is a dense-green belt with one distant pale slab tower under flat overcast light; 3D `specRoadName 北环路` / HUD `谷亭老城街巷` vs real station road **湖陵二路** — road-name context unverified/conflicting.

### 1:1 Real-Streetview Fidelity Score: **3.50 / 10**
> Slightly above shot_10 only because the 3D's genre (county-level civic building on a broad plaza) is a plausible county-seat typology and the axis/flag grammar is culturally correct; but every verifiable GT datum in the frame (whitewashed-trunk tree belts, boxwood hedges, red-brick path, white double-arm/single-arm streetlights, overcast diffuse light, double-yellow 3-lane arterial, MPV/sedans) is absent or contradicted, and the hero facade remains unverified.

### Top 3 Actionable Wave 12 Fixes — `shot_11`
1. **`Div-4` — Rain the real 湖陵二路 shelterbelt grammar into the approach/frame.** Add double/triple-row belts of **法桐 (mottled bark, whitewashed trunks 涂白 ~1.1 m)** + back-row **毛白杨**, continuous clipped **冬青/黄杨 hedges** along kerbs, red-brick non-motor path, and remove conical conifers + un-whitewashed stylised caps; verify the civic forecourt's own trees against real photos.
2. **`Div-2` — Reproduce the real arterial cross-section & traffic.** Model double-yellow centerline, 3 lanes per direction with dashed white dividers, solid white edge line, patched/cracked asphalt, curb + hedge buffer + red-brick bike path; add the real traffic mix (gray-blue MPV, dark/white sedans, distant light truck/bus); do **not** add 机非隔离护栏 (none observed in GT); replace generic granite-grid foreground apron with concrete/brick approach transitions and keep 门前硬化水泥坪 logic.
3. **`Div-3` + `Div-5` — Ground the civic hero and calibrate light/HUD.** Acquire real facade imagery for 鱼台县人民政府 (roof-sign width/height, emblem scale, storey/column count, flagpole/fountain/forecourt existence, setback from road) and rebuild to 1:1; calibrate weather/lighting option toward Yutai's overcast diffuse look (or document chosen sun preset), swap black classic lamps for **white/silver double-arm (left) & single-arm (right)** streetlights, and reconcile road identity (`湖陵二路` real station vs spec `北环路` / HUD `谷亭老城街巷`).

---

## Certification / scoring summary (no inflation)

| Target | sid | captureDate | zoom | freshnessViolation | stationDistM | GT PNG | Paired 3D PNG | 1:1 Fidelity |
|---|---|---|---|---|---:|---|---|---:|
| `shot_10` | `09016300011604121422400485H` | 20160412 | 4 | false | 100.72 | `/tmp/yutai-real-streetview-gt/shots/gt_shot_10.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/10_feiyue_renmin_hub.png` | **2.50 / 10** |
| `shot_11` | `0901630012210706175630635HM` | 20210706 | 4 | false | 89.66 | `/tmp/yutai-real-streetview-gt/shots/gt_shot_11.png` | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/11_county_government.png` | **3.50 / 10** |

*Both GT frames are 1280×720, z4, fresh (no freshness violation, no zoom fallback). Neither GT contains the 3D hero subject; both scores grade streetscape/context fidelity only. Crops: `/tmp/yutai-real-streetview-gt/slot-07-crops/`. Report written to `/tmp/yutai-real-streetview-gt/reports/slot-07.md` only; no repo or dist files touched; no builds or browsers run.*
