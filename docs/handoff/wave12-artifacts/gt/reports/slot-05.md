# Slot-05 · Wave 12 Phase-0 · 1:1 Real Baidu Streetview Ground-Truth vs 3D Reality-Gap Audit

**Inspector:** QA-5 (Acceptance Inspector, Division 6 / GEMINI-N-Accept-6)
**Date:** 2026-12-24 22:25 +08:00
**Targets:** `shot_07`, `shot_15`
**Fetcher run (verified):** `/Users/bytedance/project/bike-around-yutai/.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py --targets shot_07,shot_15 --slot 05`
→ `[slot 05] wrote /tmp/yutai-real-streetview-gt/meta/slot-05.json (2 ok, 0 failed)`
**Isolation honored:** no tracked repo file touched; `dist/` untouched (read-only inspection only); port 4188 untouched; zero builds; zero browsers. Writes only under `/tmp/yutai-real-streetview-gt/` (2 GT PNGs, `meta/slot-05.json`, `meta/target-shot_07.json` / `target-shot_15.json`, inspection crops in `slot-05-crops/`, this report).
**Scoring bar:** 1:1 real-Yutai fidelity, 0.00–10.00, brutally honest, zero grade inflation. (This is NOT the `bikearoundnyc.com` polish bar — it measures how much the 3D world actually resembles the real 2016 county town.)

### Freshness / sanity gates — PASS
| Item | shot_07 | shot_15 |
|---|---|---|
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_07.png` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_15.png` |
| GT size / bytes / mtime | 1280×720 · 1,058,808 B · 22:15:45 | 1280×720 · 773,530 B · 22:15:48 |
| `freshnessViolation` | **false** | **false** |
| `zoomLevel` / `tileGrid` | **4** / 8×4 (4096×2048, repo cache z4) | **4** / 8×4 (4096×2048, repo cache z4) |
| `sid` | `09016300011603291118114735H` | `09016300011603291118075995H` |
| `captureDate` / timeline | **20160329** / `["201603"]` | **20160329** / `["201603"]` |
| `stationDistM` / road | **55.28 m** / 孝贤大道 | **2.32 m** / 孝贤大道 |
| `moveDir` | 176.27° | 175.35° |
| Paired 3D PNG (`auditShotPng` = `nearestAuditShotPng`) | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/07_xizhi_bridge_side_hero.png` (1280×720, mtime 17:36:51, Wave-10 audit render) | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/15_aerial_bridge_river.png` (1280×720, mtime 17:36:52, Wave-10 audit render) |

**Perspective caveats (must be read before scoring):**
- `shot_07` 3D is a **mid-river free camera** at (−40, 12, 221); the nearest real Streetview station is **55.28 m away on the bridge** (孝贤大道). The GT therefore shows the bridge deck, bridge railing, east-bank park and the river from *on the bridge* — a legitimate on-site ground truth, not the same camera pose.
- `shot_15` 3D is a **95 m aerial** (`[90,95,110] → [13,1.5,197.5]`); the GT is an `aerial_ground_anchor` **street-level pano at the bridge ground anchor** (2.32 m from the bridge station, pitch +4°, yaw 138.652°). It cannot be pixel-matched to the 3D aerial; the audit compares the *elements common to both* (bridge deck/railing, river + water colour, bank/dock buildings, boat fleet, building typology, traffic mix, trees, sky, distant bridge).
- No `current3dPath` key exists in `slot-05.json` (nor in sibling slot metas); `auditShotPng`/`nearestAuditShotPng` are the paired 3D path and equal the 17:36 Wave-10 audit PNGs.
- Facts NOT observable in either GT (therefore not scored as gaps): `行道树树干涂白` (no clearly whitewashed trunks in frame), `机非隔离护栏` (none present in either frame), `非机动车道标线` (none visible), `门前硬化水泥坪` (no street-level shopfront aprons in frame), aerial right-parcel contents (not visible from the bridge).

---

## TARGET 1 — `shot_07` · 西支河主桥 · 河面斜侧英雄机位

### Metadata Header
| Field | Value |
|---|---|
| `targetId` | `shot_07` (category `audit_shot`, kind `free`, cameraType `street_level`) |
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_07.png` (1280×720) |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/07_xizhi_bridge_side_hero.png` (1280×720) |
| `sid` | `09016300011603291118114735H` |
| `captureDate` | `20160329` (2016-03) |
| `zoomLevel` | `4` (8×4 tiles, 4096×2048 equirect) |
| `stationDistM` | `55.28` m (station on 孝贤大道 / bridge deck) |
| `yawDeg` / `pitchDeg` / `fovDeg` | `-74.5` / `-14.499` / `72.0` (shot pose: pos `[-40,12,221]` → lookAt `[11.31,-1.77,206.77]`) |
| `moveDir` | 176.27° |
| 3D render | free, pos `[-40,12,221]`, lookAt `[11.31,-1.77,206.77]`, fov 72 |

### Real Baidu Streetview Inventory (2016-03-29, on the bridge, 孝贤大道 / 西支河)
**Concrete signage / Chinese text actually visible**
- **`鱼台县全民…`** — low red-brown stone monument plinth with white characters, east-bank park, `x≈1154–1280, y≈282–306` (frame edge cuts the text after 民). This is the real park identity sign of the east-bank **全民健身** park.
- **Red vertical banner flag on pole** `x≈805–860, y≈180–265` — gold vertical characters (partially legible: 全… / 文明…; not reliably readable at pano res). A second **yellow/red flag on the railing** far-left `x≈40–60, y≈175–220`.
- **Blue vertical panel** on a tall white pole `x≈433–445, y≈70–125` (monitor/broadcast or lamp pole with antenna head `x≈425–455, y≈40–85`).
- Overhead **multi-strand power cables** crossing the whole sky `y≈85–200`.
- No shopfront fascia text is legible in this frame.

**Buildings / skyline**
- Far-left background `x≈115–355, y≈120–205`: **three clusters of 11–12-storey residential towers**, light grey/white render, dense regular window grid with white vertical pilasters, stepped roofline, **behind a green tree belt and the power lines**.
- Far-right bank `x≈880–1280, y≈180–230`: **2–3-storey pitched-roof village houses** (dark grey / red-brown roofs) behind a line of bare trees.
- No mid-rise or tall buildings on the immediate east-bank park edge.

**Landmark / bridge / civic silhouette**
- The bridge itself is a **plain modern concrete bridge** (camera standing on its sidewalk). Parapet = **weathered square concrete posts with chamfered caps + two flat horizontal concrete rails** (`x≈0–1280, y≈290–365`), with a **blue-grey painted steel pipe rail** along the road-side edge; posts are stained/yellow-marked. **No carved stone balusters, no balustrade panels, no lotus relief, no plaque, no arches visible.**
- River channel: **wide, straight, embanked canal**. Right (east) bank = **straight grey concrete block wall ~3–4 m high** with a **white stone balustrade on the coping**, a paved riverside walkway, single-arm lamp poles and a row of tall poplars/willows; a lone walker on the far walkway. Left (west/far) bank = concrete retaining wall with a **row of parked cars (blue/white) on the top apron** `x≈460–560, y≈205–218`. Channel runs straight to the horizon `x≈700–720, y≈205–215`.
- Water: **olive / grey-green, low-saturation, calm**, soft mirror reflections of trees and the far bank. **A white 2-storey tour/restaurant boat is moored mid-channel near the far bank** `x≈605–640, y≈203–225`.

**East-bank park (right side, `x≈790–1280, y≈210–330`)**
- Real **鱼台县全民(健身)公园**: winding **red/yellow brick path**, low clipped hedges, flower beds, evergreens + half-bare early-spring trees, a **5-globe white cluster lamp** `x≈1085–1135, y≈225–280`, a second cluster lamp deeper in the park, a person in a dark coat on the path `x≈1035–1050, y≈268–295`, the red-brown **`鱼台县全民…`** plinth sign, a red vertical banner flag, park benches/planters along the path.

**Road cross-section (bridge deck, foreground `y≈370–720`)**
- Worn grey **asphalt/concrete, no centre double-yellow, no lane dashes, no zebra, no stop line, no bike-lane markings or icons, no motor/non-motor guardrail** — just a single wide unmarked deck with a **narrow (~1.2 m) concrete sidewalk** between road edge and railing, at grade.
- Traffic actually present: **red enclosed electric tricycle (电瓶三轮篷车, 2 rows of side windows, mirrors, yellow promo stickers on body/rear, wet-look clear windscreen with wipers)** `x≈130–390, y≈235–395`; **e-scooter with 2 riders (woman in pink + child)** `x≈555–655, y≈295–380`; **e-scooter with 2 riders (man in brown jacket + girl in pink puffer)** `x≈650–830, y≈340–490` (with pink wind apron on the scooter); **white scooter** at left edge `x≈0–40, y≈340–420`; another scooter far-left `x≈0–55, y≈235–305`. **No cars on the deck in this view.**
- Trees: early-spring **2016-03-29** — willows greening, many **bare-branch deciduous trees**, poplars on the east bank; park ornamental trees still thin. **No whitewashed trunks clearly visible.**
- Sky: **pale overcast white/hazy** (`~RGB 205–225`), low contrast, spring haze.

### Brutal 3D vs Real-Photo Reality Gaps
1. **Bridge typology is invented.** 3D = classical **three stone-arch bridge** with carved white **stone balustrade** (vase balusters, lotus relief panels, classical posts) + dark plaque `西支河大桥`. Real 2016 = **plain concrete girder bridge** with **weathered square concrete posts + two flat horizontal concrete rails**, no balusters, no stone panels, no plaque, no visible arches from the deck. The hero landmark's single largest identity feature is fiction.
2. **Road surface & cross-section contradict reality.** 3D = pristine dark asphalt with **double-yellow centre line, dashed lane dividers, crisp zebra crossing, kerbed sidewalks**. Real = **unmarked worn concrete/asphalt** deck (no centre line, no dashes, no zebra, no bike-lane icons), narrow at-grade concrete sidewalk. The 3D invents a paint scheme that does not exist.
3. **Traffic & street props are missing on the bridge.** Real deck carries **red enclosed 电瓶三轮篷车 + 2-up e-scooters + white scooters constantly**. 3D deck is **completely empty** — no e-trikes, no e-bikes, no riders. Also missing: **overhead power cables** across the river, the **tall white pole with blue panel/antenna**, **red vertical banner flags**, the **yellow/red railing flag**.
4. **East-bank park identity is wrong.** Real = **`鱼台县全民…` red-brown plinth monument sign**, winding red/yellow brick path, low hedges, flower beds, **5-globe white cluster lamps**, red banner flag, pedestrians. 3D = a **memorial column** (`x≈1055–1105, y≈285–425`), a bench, a bin, one planter, one warm-globe double-arm lamp, **reeds**, and flat green willow "curtain" cards — none of the park's real signage, lamp style, path or identity exists.
5. **Skyline height/colour wrong.** Real = **11–12-storey white/grey towers** with stepped roofs behind a tree belt. 3D = ~6-storey **beige/brown slab blocks** with flat roofs across `y≈180–290`, plus a pavilion (孝贤阁) that is not in this real view.
6. **Water & boat programme wrong.** Real = **olive/grey-green calm canal**, soft reflections, a **white 2-storey tour boat moored mid-channel**, far-bank **rows of white/blue/yellow/red leisure boats** further upstream, parked cars along the west-bank apron. 3D = saturated **emerald/jade** water with sun glitter, and an invented foreground-left dock of **7 identical tan wooden boats** under a navy/gold canopy (boat colours/hulls do not match the real white/blue/yellow/red fleet; real dock structures are yellow building + blue colonnade pavilion on piles — see shot_15).
7. **Season & foliage wrong.** Real = **early-spring bare-branch trees + greening willows**, brownish young grass, overcast white sky. 3D = full-summer lush canopies, bright lawns, **vivid blue sky with clouds**, flat willow card curtains.
8. **No whitewashed trunks confirmed**; no guardrails or bike-lane markings exist in the real photo to add — but any 3D invention of lane paint (gap 2) is wrong.
9. What *does* match at geography level: river axis and width, bridge crossing the river on the same alignment, park on the east bank behind the bridge railing, dense trees on both banks, county-town residential blocks in the background.

### 1:1 Real-Streetview Fidelity Score
**4.20 / 10.00** — place identity (river + bridge + east-bank park) is recognizable, but the bridge architecture, parapet, road paint, traffic, park identity, skyline, water colour, boat fleet, season and sky are stylized/invented; bearing "little resemblance" beyond the map-level skeleton.

### Top 3 Actionable Wave 12 Fixes (shot_07)
1. **[Div-3] Rebuild the 西支河大桥 parapet & bridge identity to the real 2016 structure:** plain weathered concrete square posts + **two flat horizontal concrete rails** (+ blue-grey painted steel edge pipe), remove carved stone balusters/lotus panels/plaque-or-resize; verify the arch underside against real photos (GT implies a flat concrete girder bridge) and if the arch is kept, document it as a deliberate artistic deviation rather than claiming fidelity. Add the real **red-on-yellow railing banners and red pole flags**.
2. **[Div-4] Populate the deck and riverside with the real Yutai vehicle & prop mix:** **red enclosed 电瓶三轮篷车** (2 window rows, yellow stickers), **2-up e-scooters with rider+child**, white scooters, **overhead power cables**, tall white pole with blue panel/antenna, **5-globe white park cluster lamps**, red vertical banners; replace the 7 tan wooden dock boats with the real **white/blue/yellow/red leisure boats + white 2-storey mid-channel tour boat**.
3. **[Div-3 / Div-4 / Div-5] Rebuild east-bank park + skyline + water grade:** `鱼台县全民…` red-brown plinth monument sign, winding red/yellow brick park path, low hedges, flower beds, cluster lamps, pedestrians; **11–12-storey white/grey stepped-roof towers** behind the tree belt; move water from emerald-jade to **olive-grey-green** with soft tree reflections (Div-5); swap flat willow cards for layered weeping willows and add **bare-branch early-spring trees** (Div-4).

---

## TARGET 2 — `shot_15` · 高空俯瞰 · 西支河弯道与主桥

### Metadata Header
| Field | Value |
|---|---|
| `targetId` | `shot_15` (category `audit_shot`, kind `free`, cameraType `aerial_ground_anchor`) |
| GT PNG | `/tmp/yutai-real-streetview-gt/shots/gt_shot_15.png` (1280×720) |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/15_aerial_bridge_river.png` (1280×720) |
| `sid` | `09016300011603291118075995H` |
| `captureDate` | `20160329` (2016-03) |
| `zoomLevel` | `4` (8×4 tiles, 4096×2048 equirect) |
| `stationDistM` | `2.32` m (bridge deck, 孝贤大道) |
| `yawDeg` / `pitchDeg` / `fovDeg` | `138.652` / `4.0` / `72.0` (street-level anchor render at the shot lookAt `[13,1.5,197.5]`; 3D shot itself is free aerial `[90,95,110] → [13,1.5,197.5]`, pitch −38.7°) |
| `moveDir` | 175.35° |

### Real Baidu Streetview Inventory (2016-03-29, on the bridge deck at the 西支河 crossing, looking SW along 孝贤大道)
**Concrete signage / Chinese text actually visible**
- **`精益求精 铸…`** — **red banner with yellow characters** tied to the bridge railing, right side `x≈870–1280, y≈500–625` (frame cuts the final glyph; clearly reads 精益求精 铸…).
- **Blue flag on pole** near the railing `x≈865–910, y≈355–445`.
- **Yellow 2-storey building fascia sign** (red characters on yellow, 6 glyphs `x≈612–690, y≈393–410`) — illegible at pano resolution; above it a **large yellow rooftop billboard** `x≈640–700, y≈365–390` (illegible).
- **Construction hoarding** `x≈265–385, y≈385–425`: blue panels with white text + rows of **coloured vertical flags (pink/green/red)** along the top, plus a **red banner with white text** above `x≈265–400, y≈355–390` — all illegible at pano res.
- Distant tall building with **blue rooftop billboard + mast/antenna** `x≈185–200, y≈310–350` on the far-left skyline.
- No legible shopfront names on the near-left street frontages at this capture distance.

**Buildings / story counts / facade materials / roof forms / setback**
- **Row of 4–5-storey walk-ups** `x≈320–700, y≈315–420` (at least 5 blocks in a row + more behind): **lower three floors red-brick / red-tile facade, top floor white render**, regular windows with white frames, some enclosed balconies; **grey pitched tile roofs crowded with solar water heaters (rows of white/dark tanks on the ridges)**. Off the bridge approach, set back behind a narrow treed/sidewalk zone on the bank side.
- **Yellow ticket building** `x≈600–720, y≈385–445`: 2 storeys, ochre-yellow walls, red-brown pitched roof, glazed doors/windows, red-brown entrance steps, red-on-yellow fascia sign.
- **Long blue colonnade pavilion on piles** `x≈712–845, y≈385–430`: single-storey, **blue wall panels & columns**, **red-brown eaved roof**, built out over the water on concrete piles — the real boat-dock terminal; **grey stone tower/annex** at its right end `x≈800–845, y≈380–430`.
- **Construction site on the bank** `x≈470–700, y≈385–500`: **yellow excavator** `x≈540–590, y≈400–460`, blue hoarding panels, blue/white site booths, dirt and rubble bank, **concrete landing steps down to the water** `x≈500–700, y≈440–520`.
- Far-left street frontage `x≈0–240, y≈330–430`: hazy 2–4-storey mixed shop/residential blocks along the main road, utility poles with many wires, heavy traffic queue to the vanishing point (dense cars, vans, red/blue e-trikes).

**Landmark / river / bridge silhouette**
- The bridge itself: **plain concrete parapet = square concrete posts + two horizontal concrete rails** (weathered, grey-beige, stained caps), narrow concrete sidewalk at grade. No stone balustrade, no arches visible from deck.
- Bridge deck: **worn asphalt/concrete with NO lane markings, no centre double-yellow, no zebra, no bike-lane icons, no motor/non-motor guardrail** in view; heavy mixed traffic.
- River: **wide, olive-grey/light-green, low waves with reflections** of the yellow building and bare trees; straight **concrete-block embankments** both banks; far bank with **rows of greening willows + park strip**; in the distance `x≈900–1040, y≈375–415` a **low multi-span concrete girder road bridge** with piers, and behind/above it a **high steel pipe/truss bridge** crossing the river; **NO weir/dam** visible.
- **Moored boat fleet** along the far/right bank `x≈1140–1280, y≈430–480`: **~10–15 small leisure boats in rows — white/blue hulls, one red-hulled, yellow/white-canopy boats, white awning tops**; several more moored upstream along the pavilion bank.
- Near-bank water edge: **river wall + concrete steps/landing**, dirt construction bank (no landscaped park on this south-east bank at capture time).

**Road cross-section / traffic / street furniture**
- Road: wide 2-lane-plus bridge deck, **unmarked**, worn light-grey surface; sidewalk light concrete slabs with a slight curb, at grade.
- Traffic observed: **silver Hyundai-style minivan** `x≈55–240, y≈415–570` (blue plate blurred), **white sedan** `x≈5–70, y≈440–480`, **dense queue of cars/vans/e-trikes** to the distance `x≈0–220, y≈410–470`; **blue-framed enclosed e-trike with cartoon stickers on its rear box** `x≈410–530, y≈465–605`; **blue e-scooter with rider (pink handlebar mitts)** `x≈530–615, y≈480–615`; **pedestrian in dark jacket on the sidewalk** `x≈235–260, y≈425–455`; more pedestrians along the left sidewalk.
- Overhead **power lines** crossing the sky; **utility poles** along the road; no street lamps visible in this frame.
- Trees: **early-spring (2016-03-29)** — bare-branch deciduous trees + greening willows on the far bank, dark pines near the yellow building. **No whitewashed trunks clearly visible.**
- Sky: **overcast white haze**, very low contrast.

### Brutal 3D vs Real-Photo Reality Gaps
1. **Dock & north-bank architecture is fiction.** 3D = small **red-roofed kiosk with blue columns** + **7 identical tan wooden boats** at a tiny floating pier. Real = **2-storey yellow ticket building** (red-brown roof, red-on-yellow fascia, yellow rooftop billboard) + **long blue-wall colonnade pavilion on concrete piles with red-brown eaves** + grey stone annex tower + **10–15 moored white/blue/yellow/red leisure boats** in rows + an **active construction site** (yellow excavator, blue hoarding with white text & coloured flags, dirt bank, concrete landing steps). None of these exist in the 3D.
2. **Left-city building typology is wrong.** 3D = **brown/beige flat-roofed tower slabs** with plain window grids and big grey tile plazas. Real = **4–5-storey red-brick + white-top walk-ups with grey pitched tile roofs crowded with solar water heaters**, in a continuous row along the street, plus a distant tower with blue rooftop billboard + mast. Wrong colour, story count, roof form, roof clutter and setback.
3. **Road paint & traffic density are inverted.** 3D = clean asphalt with **double-yellow centre line, dashed lane dividers, crisp zebra crossings**, almost empty. Real = **unmarked worn bridge deck** with **heavy congested traffic** (minivan, white sedan, dozens of cars/vans, blue & red enclosed e-trikes, e-scooters, pedestrians on the sidewalk) and utility poles/overhead wires.
4. **Water colour, boat fleet & upstream landmark wrong.** 3D = **teal/jade** water with sun-glitter sparkle; a **white weir** bar across the far channel. Real = **olive-grey/light-green** water with reflections; no weir — instead a **low multi-span concrete girder road bridge** with piers and a **steel pipe/truss bridge** above it in the distance; the boat fleet is ~10–15 white/blue/yellow/red boats, not 7 wooden boats.
5. **Bridge railing & bridge typology wrong.** 3D = white carved **stone balustrade** (and 3-arch stone bridge). Real = **concrete square posts + two horizontal concrete rails**, with the red banner **`精益求精 铸…`** hung along the railing and a blue flag pole — none present in 3D.
6. **Bottom park is the wrong land use.** 3D = bright green **manicured park lawn + lollipop trees + garden beds**. Real near-south bank at capture = **dirt construction/rubble bank + concrete landing steps + weeds**; the real manicured **鱼台县全民…** park is on the east-bank park side (seen in shot_07 GT).
7. **Season, trees & sky wrong.** 3D = full-summer green canopies, vivid green lawn, clear blue sky. Real = **early-spring bare-branch trees + greening willows**, overcast **white haze** sky. No whitewashed trunks observed either way.
8. What *does* match at geography level: river width/axis, bridge crossing on the same alignment, bank-side dock with boats on the north/west bank, dense county-town fabric on the bridge approach, tree rows along the far bank.
9. Limitation: the GT is street-level while the 3D is a 95 m aerial — the aerial right parcel (parking bays, beds, compounds), the bridge's underside/arch form and the east-bank layout cannot be verified from this GT; the score reflects only the elements observable above.

### 1:1 Real-Streetview Fidelity Score
**3.70 / 10.00** — the map-level layout (river, bridge crossing, dock side, county-town fabric) is present, but every visible architectural, material, vehicle, traffic, water-colour, boat-fleet, season and sky fact in the real 2016 capture is either absent or stylized into a different town. Brutal, non-inflated band 3–4.

### Top 3 Actionable Wave 12 Fixes (shot_15)
1. **[Div-3] Re-author the dock + north bank to the real 2016 terminal:** 2-storey **yellow ticket building** (red-brown pitched roof, red-on-yellow fascia, yellow rooftop billboard) + **long blue-wall colonnade pavilion on concrete piles with red-brown eaves** + grey stone annex tower + **10–15 moored white/blue/yellow/red leisure boats** along the bank + **construction site dressing** (yellow excavator, blue hoarding with white text, coloured vertical flags, dirt bank, concrete landing steps). Keep the small red-roofed kiosk only if relocated/removed.
2. **[Div-3 / Div-1] Rebuild the bridge-approach urban fabric:** replace flat-roof brown slab towers with **4–5-storey red-brick lower floors + white top-floor walk-ups, grey pitched tile roofs with rows of solar water heaters**, continuous row along the street with shopfront strip, **utility poles + overhead wires**, and the distant landmark tower with blue rooftop billboard/mast; pair with Div-1 red-brick + white-render facade atlases.
3. **[Div-2 / Div-4 / Div-5] Fix road, traffic, bank and atmosphere:** strip lane paint/zebra from the bridge span (unmarked worn asphalt; keep markings only on the urban approaches if verified), add **heavy mixed traffic** (silver minivan, white sedans, dense car queue, **blue/red enclosed e-trikes**, e-scooters, sidewalk pedestrians); replace bottom lawn with **dirt construction bank + concrete steps**; shift water to **olive-grey-green** with base reflections; replace the weir with a **low multi-span concrete road bridge + steel pipe bridge** in the distance; switch trees to **early-spring bare/willow mix** and sky to **overcast haze**; add the railing banner **`精益求精 铸…`** + blue flag and the concrete post-and-rail parapet.

---

## Summary Table
| targetId | GT PNG | Paired 3D PNG | sid | captureDate | zoomLevel | stationDistM | freshViolation | 1:1 Fidelity |
|---|---|---|---|---|---|---:|---|---|---:|
| `shot_07` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_07.png` | `dist/audit-shots/07_xizhi_bridge_side_hero.png` | `09016300011603291118114735H` | 20160329 | 4 | 55.28 | false | **4.20** |
| `shot_15` | `/tmp/yutai-real-streetview-gt/shots/gt_shot_15.png` | `dist/audit-shots/15_aerial_bridge_river.png` | `09016300011603291118075995H` | 20160329 | 4 | 2.32 | false | **3.70** |

**Cross-target real-Yutai facts confirmed in both captures (for Div-1…Div-5 backlog):**
- Bridge parapet = **concrete square posts + two horizontal concrete rails** (no carved stone balustrade).
- Bridge deck = **unmarked worn asphalt/concrete** (no double-yellow, no dashes, no zebra, no bike-lane icons, no 机非隔离护栏).
- Dominant traffic = **enclosed e-trikes (红/蓝色电瓶三轮篷车)** + **e-scooters (often 2-up)** + cars/minivans; heavy on the 孝贤大道 approach.
- River = **olive/grey-green** calm water, **concrete-block embankments**, early-spring **bare trees + greening willows**.
- Real park = **`鱼台县全民…`** east-bank park with red-brown monument plinth, winding red/yellow brick path, **5-globe white cluster lamps**, red vertical banners; real red railing banner **`精益求精 铸…`**.
- Real sky = **overcast white haze**; overhead **power cables** everywhere.
- Real dock = **yellow building + long blue colonnade pavilion on concrete piles + grey stone tower + 10–15 colourful boats + construction site**.
- Not confirmed in these frames (do not invent, do not penalise): whitewashed tree trunks, 门前硬化水泥坪 at shopfronts, far aerial right parcel.

**Constraints honored:** repo strictly read-only; `dist/` untouched; port 4188 untouched; no build/browser; writes confined to `/tmp/yutai-real-streetview-gt/` (`shots/gt_shot_07.png`, `shots/gt_shot_15.png`, `meta/slot-05.json`, `meta/target-shot_07.json`, `meta/target-shot_15.json`, `slot-05-crops/*`, `reports/slot-05.md`).
