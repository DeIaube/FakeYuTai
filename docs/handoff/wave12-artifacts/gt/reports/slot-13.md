# QA-13 · Wave 12 Phase-0 — Real Baidu Streetview 1:1 Ground-Truth & Reality-Gap Audit

- **Inspector**: QA-13
- **Slot**: 13 (targets `corridor_03`, `corridor_04`)
- **Generated**: 2026-12-24 (Phase-0, read-only against repo/dist)
- **Write scope honored**: only the 2 GT PNGs (`/tmp/yutai-real-streetview-gt/corridors/gt_corridor_03.png`, `gt_corridor_04.png`), `/tmp/yutai-real-streetview-gt/meta/slot-13.json`, and this report.
- **Integrity**: zero repo edits, `dist/` untouched (read-only), port 4188 untouched, no builds, no browsers launched. No crop/temp files written.

## Shared GT provenance (both targets)

- Fetched via verified `fetch_gt_perspective.py --targets corridor_03,corridor_04 --slot 13` (`2 ok, 0 failed`).
- Both PNGs verified `1280×720` RGB, `freshnessViolation=false` (`epochPolicy=nearest_2021_within_120m`, `epochFallback=false`).
- Same Baidu station for both: `sid=0901630012210706175342616HM`, `captureDate=20210706`, timeline `['202107','201603']`, `zoomLevel=4` (`z4`, 8×4 tiles, pano 4096×2048, `panoSource=repo_cache_z4`), `stationDistM=16.1`, station road = `孝贤大道`, heading 175.75°, device height 2.32 m.
- **Legibility limit (important)**: at z4 / 1280×720 crop, the GT is upscaled ≈1.56× from the pano (~819 px covers 72° FOV). **No Chinese shop/hotel name in either GT frame is legibly resolvable**; Tesseract chi_tra/eng on upscaled sign crops returns only noise. Signage below is therefore reported by exact location, color/format and typing, with text explicitly marked **UNREADABLE at this station zoom** — never guessed.
- Both frames are **overcast/flat** (pale white-grey sky, soft/no hard shadows): GT03 bright/sky-pixel fraction 40.0%, green 12.6%, dark-asphalt 18.4%, mean RGB `[150,158,161]`; GT04 sky 28.5%, green 9.6%, dark-asphalt 27.3%, mean RGB `[125,133,134]`.

---

## TARGET 1 — `corridor_03` · 出生点·孝贤广场 南向

### Metadata header
| Field | Value |
|---|---|
| targetId | `corridor_03` |
| Corridor / road name | 出生点·孝贤广场 南向 · `孝贤大道（湖陵二路）` |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_03.png` |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/01_spawn_first_person.png` (heading 176° south, HUD `湖陵二路 · 向南`) |
| sid | `0901630012210706175342616HM` |
| captureDate | `20210706` |
| zoomLevel | 4 (8×4, 4096×2048 pano) |
| stationDistM | 16.1 |
| yawDeg / pitchDeg / fovDeg | 180.0 / 4.0 / 72.0 |
| world anchor | x −23.927, z −94.614 (nearest audit shot dist 0.0 m) |

### Real Baidu Streetview Inventory (what is actually in the 2021-07 photo)

- **Camera context**: Baidu survey car hood (blue) intrudes at bottom center (`x≈440–720, y≈640–720`); faint `©Baidu` watermark at `x≈780,y≈575`. Station is at the 孝贤大道 junction, looking south down the boulevard.
- **Signage & Chinese text**: **no shop/institution name is legible** at z4 resolution. What is concretely visible:
  - Small **blue rectangular traffic/direction signs** on poles ahead/right-of-centre (`x≈735,y≈380`; more blue plates at `x≈565–600,y≈370–385`) — text unreadable.
  - A cluster of **red signage/banner-like elements** glimpsed through the left tree belt (`x≈140–230, y≈385–420`) — unreadable, likely roadside shopfront/banner boards.
  - No facade signage, no hotel/shop names, no legible storefront letters anywhere on right side (trees/hedges/hoarding hide ground floors). Right side behind hedge has a small **white rectangular notice/sign** (`x≈1210–1250, y≈400–415`) — unreadable.
- **Buildings / stories / facades / roofs / setbacks**:
  - Right (west) side: **no near/mid-ground shop row is visible** — continuous trimmed hedge + dense tree belt + dark-green backdrop (hoarding/foliage); a **white car is parked behind the hedge** (`x≈955–1045, y≈420–452`); mid-distance is green belt, not facades.
  - Left (east) side: continuous hedge + dense trees; only vague low shapes and red accents behind the canopy — **no identifiable traditional-roof pavilion/landmark silhouette** in this crop.
  - Far horizon: **nothing of the skyline is visible in the 1280×720 crop** because the tree canopy closes the corridor; the station's 360° pano shows a tall beige residential tower (~25–30 F), a blue-glass tower and beige slab towers off-axis in the distance.
- **Landmark / bridge / civic silhouette**: no bridge, no civic building, no plaza sculpture identifiable in this frame (tree belt and hedge occlude both sides).
- **Road cross-section**:
  - **Dual carriageway with a central ornamental median guardrail**: red-brown steel lattice/Chinese-fretwork railing (回纹/几何格栅) on a low concrete base, running from bottom-left foreground to the vanishing point; yellow line(s) painted along the median base (yellow visible on the camera side and in the pano on both sides). This is the single strongest real-world street signature in the frame.
  - Opposing direction (left of rail): **≥2 motor lanes**, 3+ oncoming cars (white SUV near-left, white sedan mid, dark cars behind).
  - Our direction (right of rail): **2 clearly visible motor lanes** (camera car in the lane beside the median; dashed white lane divider; silver sedan ahead right, red sedan ahead left, more cars queued to vanishing point) **plus a wide right-edge strip beyond a solid white line** (asphalt; reads as non-motor/edge lane). **No painted bike-lane icons or colored bike lane visible** at this station resolution.
  - **机非隔离护栏**: no separate motor/non-motor *guardrail* on the right edge; separation is achieved by the **continuous trimmed hedge belt** (~0.8–1.0 m tall) directly abutting the asphalt edge.
  - **门前硬化水泥坪**: not visible on either side (occluded by hedge/trees; no shopfront aprons visible on this stretch).
  - No painted turn arrows/bike symbols readable; road surface plain grey asphalt with mild wear.
- **Street trees & hedges**: dense mature broadleaf street-tree rows both sides forming a near-continuous canopy tunnel; **trunks whitewashed ~1.0–1.2 m high** (clearly visible on the right-side trunk at `x≈1125–1140, y≈415–465`, more along both rows); trimmed continuous hedges at both road edges; spacing ~6–8 m; species not confirmable at z4 (broadleaf, 槐/白蜡/法桐 class).
- **Streetlights / poles / vehicles / props**:
  - **Ornamental multi-globe 中华灯** streetlights: tall brown/ochre pole with a cluster of **5–6 white globe lamps** at top (clear at `x≈385,y≈235` and `x≈780,y≈240`, repeating down the avenue; pano shows the same 5-globe cluster on both arms).
  - Vehicles in-frame: white SUV, white sedan, silver sedan, red sedan, several dark/white cars ahead; wider station pano also shows a **blue/orange Yutai taxi** crossing the junction and **e-bikes/scooters** on the left arm.
  - No enclosed `电瓶三轮篷车` clearly identifiable in this crop; no bus visible in this frame; no utility poles overhead in this view (clean lamp-lined boulevard).

### Brutal 3D vs Real-Photo Reality Gaps
1. **Missing the signature median**: 3D (`01_spawn_first_person.png`) has only a painted **double-yellow line** — no red-brown ornamental Chinese-fretwork **median guardrail** at all, and no yellow edge lines/base. Real is defined by that railing.
2. **Wrong road cross-section / edge treatment**: 3D shows 2+2 motor lanes on dark fresh asphalt + **wide grey herringbone-brick plaza** on the right with a yellow tactile strip and a **white picket-style metal fence on the left road edge**. Real has hedge-belt separation on both sides (no white picket fence, no ornamental yellow tactile strip), no brick plaza at the road edge, and a right-edge non-motor strip bounded by a solid white line.
3. **Street furniture mismatch**: real = **multi-globe 中华灯** (5–6 white globes) both sides; 3D = plain modern grey single/twin-arm poles (e.g. `x≈815`, `x≈455`) — completely different silhouette and spacing. No blue direction signs / traffic signs in 3D near spawn.
4. **Trees & whitewash**: 3D trees are sparse low-poly with **oversized bare brown trunks, no whitewash**, uniform bright green; real is dense mature broadleaf rows with **whitewashed 1.0–1.2 m trunk bases** and continuous trimmed hedge belts. 3D green coverage 8.0% vs real 12.6% despite the real frame being flatter/overcast; real canopy closes the corridor, 3D opens to sky/buildings.
5. **Fake green lawns & missing hedges**: 3D shows **bright green lawn mounds/planters** around tree pits on the right (`x≈1080–1160, y≈290–370`) and sparse shrubs; real has trimmed **hedge belts** along both curbs and no lawn mounds — ground is hardscape/soil under canopy.
6. **Building wall false reality**: 3D right side is a row of **generic beige/red-brown 5–6 storey boxy apartment slabs** with repeated window grids and tiny generic ground-floor shop strips; real right side at this stretch is a **green belt/hoarding with parked cars behind a hedge**, no near shop row; 3D also invents a prominent **red-column traditional pavilion/plaza on the left** that is **not identifiable in the real south-facing frame** (trees/hedge hide that side; the plaza is elsewhere/off-axis).
7. **Empty street vs moving traffic**: 3D road is essentially empty (only a distant red box far right) — no white SUV/sedan/silver/red cars, no taxi, no e-bikes. Real has continuous traffic both directions plus parked cars behind the hedge.
8. **Lighting/atmosphere**: real = flat overcast pale sky, soft shadows, washed grey asphalt; 3D = saturated blue sky with cumulus, crisp directional shadows, much darker asphalt (dark-asphalt pixel share 43.4% vs real 18.4%; sky share 25.1% vs 40.0%). Overall 3D reads as a clean generic game boulevard, not 2021-07 Yutai.

### 1:1 Real-Streetview Fidelity Score
**3.5 / 10** — Correct broad grammar (south-running divided boulevard, double-yellow, trees both sides, something traditional to the left) but wrong road furniture (no median rail, no 中华灯, white fence + brick plaza), wrong vegetation treatment (no whitewashed trunks/hedge belts, fake lawn), wrong right-side building wall (boxy fake shopfront slabs vs green belt/hoarding), zero traffic, wrong sky/lighting, no legible/real signage.

### Top 3 Actionable Wave 12 Fixes
1. **Div-2**: Add the red-brown Chinese-fretwork **central median guardrail** along 湖陵二路/孝贤大道 (with painted yellow median edge lines), correct the section to **2 motor lanes + right-edge non-motor strip beyond a solid white line** (paint bike-lane icons where confirmed), remove the white picket fence and brick plaza at the curb, replace with **continuous low hedge + stone curb + sidewalk setback**.
2. **Div-4**: Replace low-poly brown-trunk trees with **dense broadleaf canopy rows** (6–8 m spacing) with **whitewashed 1.0–1.2 m trunk bases**, add continuous trimmed hedge belts, swap modern grey poles for **5–6-globe 中华灯**; populate the 2021 street with cars (white SUV/sedan, silver/red sedans, blue/orange taxi, e-bikes) instead of empty lanes.
3. **Div-3 + Div-1 + Div-5**: Replace right-side beige boxy apartment/shop slabs with the real **green belt/construction hoarding + parked cars behind hedge** and push real distant towers/skyline to the horizon; remove fake bright-green lawn mounds; move lighting to **overcast diffuse 2021-07** (paler sky, softer shadows, lighter asphalt) and delete non-existent plaza structures from the south-facing sightline.

---

## TARGET 2 — `corridor_04` · 出生点·孝贤广场 西向

### Metadata header
| Field | Value |
|---|---|
| targetId | `corridor_04` |
| Corridor / road name | 出生点·孝贤广场 西向 · `孝贤大道（湖陵二路）` |
| GT PNG | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_04.png` |
| Paired 3D PNG | `/Users/bytedance/project/bike-around-yutai/dist/audit-shots/01_spawn_first_person.png` (**paired by position only — this shot faces 176° south, NOT west**; no west-facing audit shot exists in the 22-shot set) |
| sid | `0901630012210706175342616HM` |
| captureDate | `20210706` |
| zoomLevel | 4 (8×4, 4096×2048 pano) |
| stationDistM | 16.1 |
| yawDeg / pitchDeg / fovDeg | 90.0 / 4.0 / 72.0 |
| world anchor | x −23.927, z −94.614 (nearest audit shot dist 0.0 m) |

> **Audit coverage warning**: the paired 3D shot is direction-mismatched (176° S vs 270° W). This is itself a Wave-12 acceptance gap — there is no rendered 3D west-facing frame at the spawn checkpoint. Cross-checks used: right-hand (west) portion of shot 01, `14_aerial_core_south.png`, and read-only IR geometry near the anchor (nearest west-side buildings are `bld_00682/00688/00671` 3–4F old-town boxes 42–55 m west; no compound wall/hoarding/modern block at the road edge).

### Real Baidu Streetview Inventory (what is actually in the 2021-07 photo)

- **Camera context**: Baidu survey standing at the 孝贤大道 junction looking west across/into the west-side compound mouth. Foreground is wide grey asphalt with **white dashed lane lines** (two visible dashes at `y≈530–540`, `x≈335–635` and `x≈690–830`; another `x≈338–610` at `y≈640`), no double-yellow/median rail in this crop. Orange traffic cone at the drive mouth (`x≈805, y≈435`).
- **Signage & Chinese text**: **no business/hotel name is legible** at z4 (glyphs are ~10–16 px and blurred; OCR only yields noise). Concrete visible signage:
  - **Yellow ground-floor fascia signboard** with dark glyphs on the grey modern building: bbox `x≈729–815, y≈349–365` (~86×16 px, 4–6 characters; **UNREADABLE**, format reads as a commercial/hotel/lobby fascia).
  - **Blue vertical pole-mounted sign** left-of-centre in front of the hoarding (`x≈470–495, y≈365–405`; white text, **UNREADABLE**).
  - **Small blue notice board/plaque** fixed to the green construction hoarding (`x≈50–85, y≈390–420`; **UNREADABLE**).
  - **Purple/white banner/sign** far right behind the trees (`x≈1175–1240, y≈345–385`; **UNREADABLE**).
  - **Rooftop light box** on the dark sedan at the entrance (`x≈620–680, y≈385–400`) — taxi-style roof sign (unreadable).
- **Buildings / stories / facades / roofs / setbacks**:
  - Centre-right behind the entrance: a **modern 4–5 storey commercial/office-or-hotel block** (`x≈682–838, y≈215–375`): **flat roof**, left ~40% is a **dark-grey vertical louver/slat facade**, right side is **white/light-grey render with glazed window bays**; ground floor is a dark recessed canopy/entrance with the **yellow fascia signboard** above it.
  - In front of / left of the building: a **~2 m tall green corrugated construction hoarding (绿色施工围挡)** running left-to-right behind the hedge (`x≈0–690, y≈360–430`), with the blue notice board pinned on it.
  - **Setback**: building sits well behind the hoarding (roughly 10–20 m from the foreground carriageway), accessed via the paved compound driveway; hoarding sits behind the side hedge/sidewalk (~4–6 m from road edge).
  - Foreground corners left & right: **trimmed dark-green hedges with rounded corners** (~0.8–1.0 m) wrapping the intersection; a low brow/garden mound behind left hedge.
- **Landmark / bridge / civic silhouette**: no bridge/civic landmark visible; the grey modern block + green hoarding + compound entrance is the dominant built silhouette; a **tall grey steel utility/communications pole** (thick shaft, cross brackets, spans the full frame height at `x≈850–900`, `y≈0–460`) stands right-foreground in front of the trees.
- **Road cross-section**:
  - Foreground two-way/approach asphalt with **white dashed lane dividers**; no yellow center line or median rail visible in this crop; no painted bike-lane icons/colored lane visible.
  - **门前硬化水泥坪**: YES — a **light-grey hardened concrete entrance apron** (~10–12 m wide, `x≈540–840` between the hedge cuts) leading from the road into the compound; worn cement with visible joint/wear patches; orange cone at its edge; no tiled pavement inside the entrance.
  - **机非隔离护栏**: none at this spot — separation is by **hedges + curb corner islands** (left `x≈0–280, y≈460–530`; right `x≈840–1280, y≈440–520`). No non-motor lane marking visible.
- **Vehicles / props**:
  - Centre entrance: a **dark blue sedan** (`x≈560–610, y≈405–440`) and a **black sedan with rooftop taxi-style light box** (`x≈620–680, y≈385–440`) entering/parked at the apron; **white cars parked behind right hedge** (`x≈975–1060, y≈405–440`; another at far left `x≈0–25,y≈440–460`); **e-bikes/scooters** clustered behind right hedge (`x≈960–1050, y≈400–435`); a small **cart/tricycle-like object** at left of the entrance (`x≈425–470, y≈405–445`, white/grey canopy, likely vendor/sanitation cart); **green bin/box** right side (`x≈985–1010, y≈435–465`). No enclosed 电瓶三轮篷车 or bus clearly identifiable in this frame.
- **Street trees & hedges**: mature broadleaf street trees both sides + around the corner, **whitewashed lower trunks ~1.0–1.2 m clearly visible** on many trunks (left: `x≈115–145`, `x≈275–300`, `x≈420–445`; right: `x≈825–850`, `x≈905–935`, `x≈1055–1090`, `x≈1140–1165` at `y≈400–480`), spacing ~6–8 m; continuous trimmed boxwood-style hedges on both corner islands; dense canopy filling upper half of frame both sides.
- **Streetlights / poles**: no multi-globe lamp in this crop; the dominant vertical is the **utility/communications pole** right foreground; smaller poles/masts behind trees left; no overhead wire clutter visible.

### Brutal 3D vs Real-Photo Reality Gaps
1. **No west-facing 3D audit frame at all** — paired `01_spawn_first_person.png` faces south (176°), so a 1:1 comparison cannot even be performed from the standard capture set; the closest 3D evidence (right/west edge of shot 01 + `14_aerial_core_south.png` + IR) shows **wrong content** west of spawn.
2. **Compound entrance, hoarding and grey modern block are entirely missing**: 3D west of spawn is an **open bright-green lawn/field with sparse low-poly trees** (aerial shows the big lawn park) with low-rise old-town boxes only ~42–55 m back (`bld_00682` 1F 3.2 m, `bld_00688/00671` 4F 11.7 m). There is **no green corrugated construction hoarding**, no 4–5 storey modern grey/white block with dark vertical louvers/flat roof, no dark canopy, no yellow fascia signboard, no blue notice/plaque.
3. **Hardened concrete apron missing**: real has a wide light-grey **cement compound driveway apron** between hedge cuts with a traffic cone and cars entering; 3D shows tiled plaza/brick paving or flat lawn — no cement apron, no hedge-cut drive mouth, no cone.
4. **Vegetation & whitewash wrong**: real corner has dense broadleaf canopy rows with **whitewashed trunk bases (very conspicuous, 1.0–1.2 m)** and rounded trimmed hedges wrapping both corners; 3D has sparse stylized low-poly trees with bare brown trunks, no whitewash, fake lawn mounds, and no continuous hedge corner islands. 3D green share is 8.0% vs real 9.6% but in completely different form (lawn vs tree/hedge canopy).
5. **Vehicle/prop life missing**: real frame has a **taxi-sign sedan + dark sedan at the entrance**, parked white cars behind hedge, **e-bikes/scooters**, a small cart/tricycle, green bin, orange cone, and a **tall steel utility/communications pole** right-foreground. 3D west proxy shows none of these; the plain grey lamp pole at right of shot 01 is in the wrong place/form and the utility/pole structure is absent.
6. **Misleading white fence / plaza / tactile strip**: 3D's left white picket fence + broad brick plaza + yellow tactile strip (visible in shot 01) have no counterpart on the real west-side corner (real is hedge + curb + hoarding/sidewalk + concrete apron).
7. **Lighting**: real is flat overcast (sky 28.5%, mean `[125,133,134]`); 3D is blue-sky crisp-shadow afternoon — mismatched.

### 1:1 Real-Streetview Fidelity Score
**2.0 / 10** — Darkest target of the two: the paired 3D shot does not match view direction, and the actual west-side content (green hoarding + 4–5 F modern grey-louver building + yellow fascia + concrete apron + whitewashed hedged tree corners + utility pole + cars/e-bikes) is essentially absent from the current 3D world (open lawn + sparse low-poly trees + distant old-town boxes instead).

### Top 3 Actionable Wave 12 Fixes
1. **Div-3 + Div-1**: Author the **west-side compound frontage** at the spawn junction: 2 m **green corrugated construction hoarding** with blue notice, **4–5 F modern grey/white building** (flat roof, dark vertical louver left band, glazed right bays, dark ground-floor canopy) behind it at realistic 10–20 m setback with a **photo-derived facade/entrance atlas** (Div-1), plus the **yellow ground-floor fascia sign** and blue vertical pole sign; remove the open lawn/old-town gap from this frontage.
2. **Div-2**: Build the **hardened light-grey concrete entrance apron** (~10–12 m wide) between rounded **boxwood hedge corner islands**, add white dashed lane geometry on the foreground carriageway and the orange cone; remove the brick/tactile plaza and white picket fence from this junction corner.
3. **Div-4 + Div-5 + (audit pipeline)**: Populate the real prop set — **whitewashed-trunk broadleaf street trees** (~6–8 m spacing, both corners), rounded hedges, **tall grey steel utility/communications pole** right-foreground, **taxi with roof light box + dark sedan** at the apron, parked white cars and **e-bikes/scooters** behind the right hedge, green bin, small cart; match flat overcast lighting. Also **add a west-facing 3D corridor shot at the spawn checkpoint** so this target has a true 1:1 paired frame in future waves.

---

## Slot-13 Summary

| Target | GT PNG | Paired 3D PNG | sid | captureDate | zoom | Fidelity |
|---|---|---|---|---|---|---:|
| corridor_03 | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_03.png` | `dist/audit-shots/01_spawn_first_person.png` (176° S — direction matches) | `0901630012210706175342616HM` | 20210706 | 4 | **3.5 / 10** |
| corridor_04 | `/tmp/yutai-real-streetview-gt/corridors/gt_corridor_04.png` | `dist/audit-shots/01_spawn_first_person.png` (176° S — **direction mismatch, no W-facing shot**) | `0901630012210706175342616HM` | 20210706 | 4 | **2.0 / 10** |

Both PNGs verified `1280×720`, `freshnessViolation=false`, `stationDistM=16.1 m`, `yaw/pitch/fov` as listed. Signage names unreadable at z4/1280 — future GT sign-name verification needs a higher zoom/tile level than the current repo cache z4.
