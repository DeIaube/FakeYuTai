# Wave 12 Recon — Div5 Slot 16 — 观鱼大街 & 孝贤大道 2021-07 百度街景交通设施与护栏实测

**Read-only recon report.** No repo files modified. All coordinates are **local ENU `(worldX, worldZ)` metres** of `public/data/yutai-ir.json.gz` (`+X = East`, `+Z = South`, origin = 孝贤广场中心). "north" = `−Z`, "south" = `+Z`.

## 0. Sources & method

- Station list / local coords: `/tmp/yutai-sv-freshness/latest_yutai_stations.json` (2,638 latest-per-spot stations; 2021-07 = `202107`).
- `qt=sdata` `TimeLine` verified for every sampled station: **max(TimeLine) = 202107** (current sid = 2021-07-05/06; older 201603/201604 entries are `IsCurrent:0`). 0 timeline violations.
- Imagery: `qt=pdata` z=3 (2048×1024, 8 tiles) downloaded for 14 stations to `/tmp/w12-sv-slot16/` (4 views each in `views/`), plus **z=4 (4096×2048) cached panos** from `/tmp/yutai-sv-cache/panos/<sid>.jpg` used for sign/guardrail zooms.
- Azimuth convention in `/tmp/w12-sv-slot16/zoom16.py`: pano image `u=0` faces `heading+90°`; `bearing = heading + 90 + yaw`; positive pitch looks down (use negative pitch to look up). `b270`/fwd = heading, `b0` = heading+90 (right), `b180` = heading−90 (left), `b90` = heading+180 (back).
- 14 sampled stations (all 2021-07): `0901630012210705175659308HM`, `0901630012210705130620869HM`, `0901630012210705180448955HM`, `0901630012210705130710050HM`, `0901630012210705130728843HM`, `0901630012210705130751405HM`, `0901630012210706175419525HM`, `0901630012210706175314460HM`, `0901630012210706175508353HM`, `0901630012210706175337991HM`, `0901630012210706175627603HM`, `0901630012210706175157822HM`, `0901630012210706175649928HM`, `0901630012210706175131095HM`. Additional z4-cached stations used for guardrail/sign triangulation (see JSON below).

## 1. TL;DR for Slot 10 (`src/props/propAssembler.ts`)

1. **Existing IR `railing / jing_guardrail` rows are wrong** for these corridors: they sit at the **kerb edges** (`halfWidth+0.15 = 7.65 m` from `rd_0001`/`rd_0003`/`rd_0005` centerlines, both sides, continuous). In 2021-07 imagery the real fences are:
   - **观鱼大街 central median guardrail** — dark charcoal/black "弧形京式" wave-panel steel fence, 2 m modules, ~1.1 m tall, posts with orange reflectors, occasional flower-planter boxes / banner hoops; on a yellow double-line median. Continuous segments in §3A.
   - **孝贤大道 central median guardrail** — brown/bronze "京式回纹格栅" lattice fence, 2 m modules, ~1.0–1.1 m; square posts on base plates; on yellow double line. Runs **only from z≈−682 to z≈+108** (south of 观鱼大街). **No median guardrail north of 观鱼大街** (县政府/市民中心 stretch, z ≤ −720). See §3B.
   - **NO continuous kerb-side guardrails** on either road; kerbs are hedge + sidewalk (or green belt) except the short corner & bike-lane segments in §3C/§3D.
   - **No white 京式 median guardrails** exist in 2021-07 (white elements are only a stone balustrade at the NW corner building frontage and the white bridge arch/railings).
2. **The observed road median is offset from the IR centerlines** (this is the single biggest placement correction):
   - 观鱼大街: observed median is **+4.6 … +13.7 m (mean +9.3 m) south** of `rd_0001` centerline; in the east (x ≥ 476) it sits **between** `rd_0001` and `rd_0005`: `rd_0001` is **6–11 m north** of median (WB/north carriageway line), `rd_0005` is **1.5–9.9 m south** (EB/south carriageway line, mean −7.9).
   - 孝贤大道: observed median is **+8.7 … +14.4 m (mean +12.4 m) east** of `rd_0003` centerline (almost constant ≈ +12–14 m; `rd_0003` runs along the SB/west side).
   → Use the observed median polylines below for fence placement instead of IR centerline ± halfWidth.
3. **5 blue cantilever / pole municipal direction signs** exist on the corridors (plus 5 more post/pole signs = **10 total**, §4); all are ~105–125 m in advance of the intersection they describe. Exact text & positions are in the JSON block.

## 2. Observed road geometry (2021-07 station-row medians)

Computed as the midpoint between opposing-direction station rows (EB `hd≈85–92` ↔ WB `hd≈265–271`; NB `hd≈355` ↔ SB `hd≈175`), row separation 8–13 m.

### 2.1 观鱼大街 observed median polyline (`(x, z)`)

```
(-750,-665.0) (-700,-668.3) (-650,-671.4) (-600,-673.9) (-550,-675.3) (-500,-678.3)
(-450,-681.5) (-400,-686.3) (-350,-689.9) (-300,-693.1) (-250,-696.1) (-200,-699.1)
(-150,-702.7) (-100,-705.3)  (-50,-708.6)    (0,-712.0)   (50,-715.3)  (100,-718.6)
(150,-722.0)  (200,-725.6)   (250,-729.7)   (300,-734.5) (350,-739.4) (400,-743.4)
(450,-745.7)  (500,-749.2)   (550,-752.4)   (600,-755.1) (650,-758.0) (700,-760.6)
(750,-762.9)  (800,-765.9)   (850,-768.9)   (900,-769.8) (950,-769.1) (~989,-768.3)
```
West of x≈−750 extrapolate linearly (slope ≈ +0.06 m z / m x): x=−985 → z≈−648.8; x=−960 → −650.5. East of x≈999 (2021 imagery ends at x=999) extrapolate visually: continues east to x=1201 (`rd_0005` turns; median ≈ −766…−757).
- 2021-07 capture range: x ∈ [−985.5, 998.8]. IR road network core ends at x=−807 (west of that is 北环路×湖陵四路 only, no IR road geometry).
- IR road names in data: `rd_0001 北环路` (full length, west/east), `rd_0004 西支河桥` (x 344.6–476.2), `rd_0005 观鱼大道` (x 476.2–1201.1 only). Baidu calls the whole corridor **观鱼大街**; signs call the east part **观鱼大道**.

### 2.2 孝贤大道 observed median polyline (`(z, x)`)

```
(-1150,-86.4) (-1100,-83.2) (-1050,-80.4) (-1000,-75.9) (-950,-72.3) (-900,-68.5)
(-850,-65.0)  (-800,-60.6)  (-750,-56.3)  (-700,-52.6)  (-650,-47.9) (-600,-44.5)
(-550,-40.1)  (-500,-37.1)  (-450,-33.6)  (-400,-29.9)  (-350,-27.6) (-300,-22.6)
(-250,-18.6)  (-200,-12.8)  (-150,-9.5)   (-100,-5.7)   (-50,-2.0)   (0,+1.9)
(50,+5.6)     (100,+9.9)     (128,+11.5)
```
- 2021-07 capture range: z ∈ [−1167.1, +102.2]. Same physical road as IR `rd_0003 湖陵二路`; Baidu `road_name`: z < −720 = `湖陵二路/湖凌二路`, z ≥ −700 = `孝贤大道`.
- Road width 15 m (4-lane arterial; two carriageways ~7.5 m each; +~4 m bike lane each side), 2×2 lanes + bike lanes.

### 2.3 Major intersections — observed crossing vs IR

| Intersection | Observed crossing `(x, z)` | IR intersection | Δ (obs − IR) |
|---|---|---|---|
| 观鱼大街 × 湖陵四路 (west end; OSM 北环路×湖陵四路) | ≈ **(−990, −650)** (extrap.; outside IR road net) | — (no IR int; OSM nodes −992/−993, −643/−662) | — |
| 观鱼大街 × 湖陵三路 | **(−556.5, −675.1)** | `int_0028` (−557.2, −683.7) | (+0.7, +8.6) |
| 观鱼大街 × 宓子贱路 | **(−320.0, −692.5)** (观鱼 median at x=−320; 宓子贱路 not sampled) | `int_0027` (−319.9, −700.8) | (0.0, +8.3) |
| 观鱼大街 × 孝贤大道/湖陵二路 | **(−53.5, −708.8)** | `int_0026` (−68.2, −720.0) | (+14.7, +11.2) |
| 观鱼大街 × 文昌路/观鱼大道 (east end) | **(989.1, −768.3)** (median at x≈989; 文昌路 not sampled) | `int_0012` (990.1, −773.8) | (−1.0, +5.5) |
| 孝贤大道 × 建设路 | **(−21.8, −291.5)** (建设路 obs median z=−291.5: EB row −287.2 / WB row −295.9) | rd_0028×rd_0003 crossing (−32.1, −288.1) | (+10.3, −3.4) |
| 孝贤大道 × 双拥路 (T from east) | **(−10.6, −164.7)** | `int_0060` (−23.4, −164.7) | (+12.8, 0) |
| 孝贤大道 × 西支河北路 | **(+11.5, 128.3)** (extrap.; 2021 imagery ends z=+102) | `int_0089` (5.3, 128.3) | (+6.2, 0) |
| 孝贤大道 × 三贤路 (north end) | ≈ **(−90, −1252)** (OSM way 346409382: z −1253 at x −105 / −1254 at x −82; outside 2021 imagery; sign S3 names 三贤路) | — (IR 三贤路 split into rd_0011/rd_0012, gap in middle) | — |
| 湖陵二路 × 西支河主桥 (south) | bridge landmark (14.6, 197.5), z≈183–212 | landmark `huling2_xizhi_bridge` | — |

- **西支河桥 (观鱼大街)**: crossing x=344.6–476.2; deck has **no metal median fence** — only double yellow line, with **yellow/black diagonal-striped concrete barriers** on both outer deck edges (top: blue steel frame + grey vertical-bar railing), white cable-stayed arch. 2021 stations on deck: EB row z≈−735.7…−742.7, WB row z≈−745.0…−753.0.
- Observed intersection footprints are consistently **~8–15 m SE/E/S of IR intersections** because the IR centerlines are offset to the south/west edge of the real road (see §1.2). Use the observed coordinates for placing intersection props.

## 3. Guardrails & fences (2021-07 observed, world coords)

### 3A. 观鱼大街 — central median guardrail ("dark 弧形京式")

- **Style**: dark charcoal/black painted steel; 2 m module; ~1.1 m tall; double horizontal rails + wave/arc（弧形）panel; square posts on base plates with orange reflectors; occasionally 1.2 m white planter box (pink/red flowers) or blue/white banner hoop mounted on the fence; yellow double line underneath. The same wavy module style is also used for the corner fences (§3C) — colour: charcoal/black (some modules near x≈250 look sun-faded grey-blue).
- **Lateral offset**: centred on the **observed median line** (§2.1). Relative to IR: **mean +9.3 m south of `rd_0001`**; for x ≥ 476 it is **6–11 m north of `rd_0001` and 1.5–9.9 m south of `rd_0005`**.
- **Segments (x start → x end, with observed median z at ends)**:
  1. `x −960 → −860`, z `−650.5 → −657.4` (starts at median nose `(−961,−650)` just east of 湖陵四路 crosswalk; red-white end marker + blue circular "靠右行驶" sign).
  2. `x −842 → −574`, z `−658.7 → −674.4` (resumes at mid-block crossing east nose `(−843,−659)`; runs through 湖陵三路 west edge).
  3. `x −539 → −334`, z `−675.9 → −690.9` (east of 湖陵三路 → west of 宓子贱路).
  4. `x −306 → −74`, z `−692.7 → −707.7` (east of 宓子贱路 → west of 孝贤大道).
  5. `x −33 → 272`, z `−709.3 → −731.9` (east of 孝贤大道 → before rd_0041 junction/bridge approach at int_0019; ends with nose, no fence x 272–345).
  6. **西支河桥 deck x 345 → 476 — NO median fence** (double yellow only; yellow/black striped edge barriers at outer deck edges only).
  7. `x 490 → 962`, z `−748.3 → −768.8` (resumes at nose `(490,−748)` east of bridge crosswalk (blue sign + red/white stripe) → west edge of 文昌路/观鱼大道 intersection).
  8. `x 1004 → 1201+`, z `−768.0 → ~−760` (resumes east of 文昌路 crosswalk with a flower planter box; observed to x=999, continues beyond coverage).
- **Gaps (verified)**: x ∈ [−860, −842] **mid-block signalized crossing + U-turn opening** (yellow grid box + zebra; red-white nose + blue circular signs both sides: "靠右行驶/掉头"); [−574,−539] 湖陵三路; [−334,−306] 宓子贱路; [−74,−33] 孝贤大道; [272,345] bridge approach; [962,1004] 文昌路/观鱼大道. **No break observed at minor junctions x≈38 (int_0025), x≈183, x≈583 (rd_0046, int_0013/0017) — fence continuous there.**
- Median noses at breaks carry **red-white diagonal striped drum/board + blue circular sign** (keep-right / U-turn) — good landmark prop at each segment start.

### 3B. 孝贤大道 — central median guardrail ("brown 京式回纹格栅")

- **Style**: brown/bronze painted steel (weathered reddish-brown); 2 m module; ~1.0–1.1 m tall; rectangular lattice with 回纹/工字 pattern; square posts on base plates; occasional white/pink flower planter box; yellow double line underneath. **Not white.**
- **Lateral offset**: centred on observed median line (§2.2) = **+8.7 … +14.4 m east of `rd_0003`** (≈ +12–14 m at z −1150…−650, +10…+11 at z −400…−550, +13–14 at z −200…+100).
- **Extent: z ∈ [−682, +108] ONLY** (from 25–30 m south of the 观鱼大街 intersection to the nose before 西支河北路; 2021 south end z=+102.2).
- **Segments**:
  1. `z −682 → −309`: `(−50.8, −682) → (−23.5, −309)` (north end has red-white striped end board + blue keep-right nose at `(−51,−682)` ≈25 m south of 孝贤大道×观鱼大街 south crosswalk).
  2. `z −274 → −6`: `(−20.5, −274) → (+1.5, −6)` (resumes immediately south of 建设路 intersection with red-white nose; 建设路 gap z −309…−274, centre −291.5).
  3. `z +2 → +108`: `(+1.9, +2) → (+10.0, +108)` — starts with red-white marker just south of 孝贤广场 crossing; ends at nose before 西支河北路 with red-white stripe + blue keep-right sign.
- **Gaps (verified)**: 建设路 crossing z [−309, −274]; 孝贤广场 pedestrian crossing z [−6, +2] — median opening blocked by **5 yellow/black bollards** + red-white stripe markers (no fence across, `zoom_rail_xx_plaza.jpg`).
- **双拥路 T-junction (z=−164.7)**: fence **continuous** (no gap) — 双拥路 only joins from the east; brown fence verified at z=−164.
- **North of 观鱼大街 (z −720 … −1168)**: **NO median guardrail at all** — double yellow only; wide green-belt + hedge on both sides (县政府 compound at x≈+28.6, z≈−876 set back behind trees; 市民中心 east side at (30.5,−1155) behind lawn + bus shelter). Do NOT place median fence here.
- **南端**: after z=+108 nose → crosswalk & 西支河北路 T (obs median x≈+11.5, z≈+128); bridge 湖陵二路西支河主桥 z≈183–212 (outside 2021 coverage).

### 3C. Roadside / corner black wavy fence (same charcoal 弧形 module as 3A)

- **NE corner of 观鱼大街 × 孝贤大道** (north edge of 观鱼大街, east of 孝贤大道): `x −33 → +46` at **z ≈ median − 8.2** → `(−33, −717.5) → (+46, −722.9)`; wraps the curved green corner (behind: lawn/trees/plaza; beyond the fence end at x≈+46 e-bikes park on the sidewalk plaza). It also wraps around the corner into 孝贤大道 east side briefly (≤10 m).
- **SW corner of 观鱼大街 × 孝贤大道** (south edge of 观鱼大街, west of 孝贤大道): `x ≈ −135 → −75` at **z ≈ median + 8.2** → `(−135, −695.6) → (−75, −699.4)`; in front of the SW green park corner/brick sidewalk. (Fence gone by x=−155; compound gate + 2 parked cars at x≈−155 south side.)
- **NW corner (north side, west of 孝贤大道)**: no black fence; instead a **white stone balustrade** along the "为人民服务" building frontage (approx `x −118…−70`, `z ≈ −735 ± 3`, behind sidewalk trees) — not a road guardrail; optional prop.
- **SE corner (south side, east of 孝贤大道)**: green corner (孝贤文化主题公园 edge) — no fence observed in b0 view (hedge/lawn).

### 3D. Motor / bike-lane separation guardrails ("机非隔离")

- **Style**: low blue-grey steel fence, ~0.8 m tall, two horizontal rails + vertical X/panel infill, posts with small reflectors — visually clearly distinct from the black median fence. Runs on the **south side (right side for eastbound)** between the eastbound motor lanes and the kerbside bike lane.
- **Segment 1 (观鱼大街 west end)**: `x −962 → −908` at **z ≈ median + 6.7** → `(−962, −643.9) → (−908, −647.4)`; starts right after the 湖陵四路 east crosswalk (x≈−962, latched to kerb corner) and ends at a driveway/bus-bay break before the bus shelter (`32万方城市综合体` red-frame shelter at x≈−905…−890).
- **Segment 2 (观鱼大道 east of 文昌路)**: `x 1004 → 1201+` at **z ≈ median + 7.5** → starts `(1004, −760.5)`, continues east beyond 2021 coverage (observed to x=999 side; visible in fwd view from station 0901630012210705130755935HM); brick sidewalk + trees behind.
- **No other bike-lane guardrails observed** on 观鱼大街 (rest of corridor: wide shoulder / green hedge strip) or on 孝贤大道 (bike lanes separated by **green hedge strips**, not metal fences, along both sides).

### 3E. Other traffic-hardening elements worth replicating

- Median noses: red-white diagonal striped end board/drum (~1.2 m tall) + **blue circular sign** (keep-right white arrow, or U-turn arrow at mid-block opening x≈−851). At 观鱼×湖陵三路, 观鱼×宓子贱路, 观鱼×孝贤大道, 观鱼×文昌路, 孝贤×建设路, 孝贤×观鱼大道 (south side), 孝贤 south end (z≈+108), 孝贤 north end nose (z≈−682).
- **Yellow grid/yellow mesh box** + zebra at the x≈−851 mid-block crossing and at 孝贤广场 crossing; **yellow-black bollards** (5) across the 孝贤广场 median opening.
- 西支河桥: yellow/black striped deck-edge barriers + blue steel bridge railing; white cable-stayed arch.
- Green LED "绿波速度 60km/h" gantry board + red 2-digit speed board on 北环路 eastbound before 湖陵四路 (x≈−955, z≈−645); a second green LED "绿波" guidance board at 孝贤大道 approach westbound near x≈70, z≈−730.

## 4. Blue municipal direction signs (蓝底白字指路牌) — all verified 2021-07

All are classic Chinese blue panels with white text + English subtitle. Text transcribed from z=4 zooms. Positions are the pole/sign-board centre in world `(x, z)` — triangulated from 2 stations (bearing + angular-width ratio) where possible, ±3–5 m. Each is placed ~105–125 m **in advance** of the intersection whose cross road is shown in the bottom ← [name] → hexagon.

| ID | Pole position (worldX, worldZ) | Mount / side | Faces (read by) | Cross road ahead (bottom hexagon) | Top (↑ straight) | Left (←) | Right (→) | Extra |
|---|---|---|---|---|---|---|---|---|
| **S1** | **(−39.6, −408.2)** | post, right (west) side 8.7 m W of median | faces N → read by **southbound 孝贤大道** | 建设路 | 鱼新一路 (YU XIN YI LU) | 湖润路 (HU RUN LU) | 湖陵三路 (HU LING SAN LU) | ~117 m N of 建设路 cross (−291.5) |
| **S2** | **(−73.0, −820.0)** | **cantilever**, right (west) side 10.5 m W of median | faces N → **southbound 孝贤大道** | 观鱼大道 | 建设路 (JIAN SHE LU) | 湖润路 (HU RUN LU) | 湖陵三路 (HU LING SAN LU) | ~110 m N of 观鱼 cross (−709) |
| **S3** | **(−74.8, −1148.2)** | pole, right (east) side 11.7 m E of median | faces S → **northbound 孝贤大道** | 三贤路 (horizontal bar, both sides; vertical text “孝贤大道”) | 237国道 / 古亭路 | 湖陵四路 / 湖陵三路 (two lines) | 文昌路 / 古亭路 (two lines) | near north end / 市民中心, ~104 m S of 三贤路; lane arrows L/S/R |
| **S4** | **(−434.1, −696.6)** | post, right (north) side 15 m N of median | faces E → **westbound 观鱼大街** | 湖陵三路 | 湖陵四路 (HU LING SI LU) | 建设路 (JIAN SHE LU) | 三贤路 (SAN XIAN LU) | ~123 m E of 湖陵三路 cross (−556.5) |
| **S5** | **(−159.0, −691.0)** | **cantilever**, right (south) side 12 m S of median | faces W → **eastbound 观鱼大街** | 孝贤大道 | 东环路 | 北一环路 | 建设路 (JIAN SHE LU) | bottom small text “观鱼大道”; ~105 m W of 孝贤大道 cross (−53.5) |
| **S6** | **(−3.4, −179.3)** | post, right (east) side 8.5 m E of median | faces S → **northbound 孝贤大道** | 建设路 | 观鱼大道 (GUAN YU DA DAO) | 湖陵三路 (HU LING SAN LU) | 湖润路 (HU RUN LU) | ~112 m S of 建设路 cross (−291.5) |
| **S7** | **(−674.1, −658.9)** | post, right (south) side 10.7 m S of median | faces W → **eastbound 观鱼大街** | 湖陵三路 | 孝贤大道 (XIAO XIAN DA DAO) | 三贤路 (SAN XIAN LU) | 建设路 (JIAN SHE LU) | ~117 m W of 湖陵三路 cross (−556.5) |
| **S8** | **(−881.1, −667.9)** | post, right (north) side 10.7 m N of median | faces E → **westbound 观鱼大街** | 湖陵四路 (HU LING SI LU) | 稻改路 (DAO GAI LU) | 建设路 (JIAN SHE LU) | 三贤路 (SAN XIAN LU) | ~109 m E of 湖陵四路 cross (−990) |
| **S9** | **(−33.6, −592.6)** | post, right (east) side 10.2 m E of median | faces S → **northbound 孝贤大道** | 北一环路 | 济宁 | 清河 | 丰县 (right label partly occluded by street tree) | ~116 m S of 观鱼/北一环路 cross (−709) |
| **S10** | **(51.4, −729.5)** | post, right (north) side 14.2 m N of median | faces E → **westbound 观鱼大街** | 孝贤大道 | 湖陵三路 (HU LING SAN LU) | 建设路 (JIAN SHE LU) | 三贤路 (SAN XIAN LU) | ~105 m E of 孝贤大道 cross (−53.5) |

Notes:
- **Road naming recorded on signs** (authoritative over IR/OSM): cross road at 观鱼×孝贤 is **孝贤大道**; current road east part = **观鱼大道**; west-side ring road = **北一环路** (not "北环路"); **湖润路** (east of 孝贤大道) and **稻改路** (west of 湖陵四路) are real signs names **not present in IR/OSM**; **湖陵四路** exists in OSM/compiler names but not as an IR road record in core.
- No blue direction signs found for: eastbound 观鱼 before 宓子贱路 or before 湖陵四路; westbound 观鱼 before 孝贤大道 (S10) / 宓子贱路 / 建设路; southbound 孝贤 before 双拥路/孝贤广场/西支河; northbound 孝贤 before 湖陵三路. (Blue circular keep-right/U-turn signs exist at all median noses; a blue **company/contractor board** "山东高速/鲁南高速…有限公司" sits on a lamp post at ≈ (270–280, −746), north side — NOT a direction sign; blue "P"/parking signs & shop/bank facades were discarded.)
- **S5 & S10 pair** flank the 孝贤大道 crossing (east-bound & west-bound); **S2/S9** flank the 观鱼大街 crossing; **S4/S7** flank 湖陵三路; **S1/S6** flank 建设路; **S8** is the westbound approach to 湖陵四路; **S3** is the north-end 三贤路/237国道 sign. See saved zooms: `zoom_sign_gy_eb_tight2.jpg` (S5), `zoom_sign_guanyu_wb_s4.jpg` (S4), `zoom_sign_guanyu_wb_west_close.jpg` (S8), `zoom_sign_gy_wb_x51c.jpg` (S10), `zoom_sign_gy_eb_full.jpg` (S7), `zoom_sign_xx_nb_jining.jpg` (S9), `zoom_sign_xx_nb_tight2.jpg` (S6), `zoom_sign_xx_mid_sb_z4.jpg` (S1), `zoom_sign_xx_gov_sb_z4.jpg` (S2), `zoom_sign_xx_civic_front3_tight.jpg` (S3).

## 5. Curbside hardening & parking bays observed in 2021-07 photos

Forward/right/left views in `/tmp/w12-sv-slot16/views/` (prefix names above).

**观鱼大街**
- **North side, x≈−700…−650** (opposite 孝贤大厦; station −677 EB): paved forecourt parking apron at a residential-commercial entrance with **~6 cars + 1 small box truck** parked perpendicular (b0 view). Also at x≈−700…−660, north side: bus shelter with flower boxes on median, parked cars along shop frontage.
- **North side, x≈−880…−820**: shops with a white car parked on the apron + red banner (wb_843 fwd).
- **South side, x≈−850…−840**: white van + cars parked on small apron in front of tall residential towers near the mid-block crossing (eb_867 fwd).
- **South side, x≈−700…−680**: (same forecourt as above), and **x≈−155**: compound gate forecourt with 2–3 parked cars (white stone gate, red banner; eb_155 right view).
- **South side, x≈700…760**: car show/repaire forecourt with **row of ~5–6 white SUVs** parked nose-in (station 716 EB fwd).
- **South side, x≈930…990**: two-storey shop row (永安保险 etc.) with concrete apron; **1 dark-red enclosed electric trike (封闭电动三轮/老头乐)** + 1–2 cars parked in front; green shrub border (far_east EB b0).
- **South side, x≈1000+**: plaza/sidewalk + parked e-bikes/scooters near shops (beyond 文昌路; wb_left view).
- **North side, x≈−570…−555** (湖陵三路 corner): arc-canopy + e-bike/scooter cluster at NE corner; parked cars in front of shops (hing3 wb view).

**孝贤大道**
- **West side, z≈−190…−140** (north of 双拥路; station 双拥路 SB b0): continuous shop row with **~10+ cars (SUVs/sedans/van) + several e-bikes/scooters + auto-rickshaw** parked in a paved apron behind the hedge strip (~x −30…−55).
- **West side, z≈−450…−400** (station −423.7 SB b0): shop row (pharmacy etc.) with **~8–10 cars diagonally parked** on a paved apron behind hedge (~x −30…−55).
- **East side, z≈−450…−400** (station −423.7 SB b180): shop row across road with 4–6 cars parked behind hedge; blue city bus in distance.
- **East side, z≈−195…−160** (NE corner of 双拥路; 双拥路 SB b180): 4-storey commercial building with large LED screen; **~8–10 cars forecourt parking**, 3 green bins, stone corner sign; 双拥路 recedes east.
- **East side, z≈0…+45** (south of 孝贤广场; plaza NB b90): **long row of ~20+ e-bikes/scooters** parked along kerbside bike lane/sidewalk in front of shops + red-framed bus shelter; brick sidewalk.
- **East side, z≈+45…+110** (station z=77.8 NB right view): **large surface parking lot, ~50–60 cars in rows**, blue "P" sign, shared bikes & yellow bikes by the entrance; lot sits behind the hedge directly east of 孝贤大道 (x≈+35…+140, z≈+45…+110) — landmark parking bay south of 孝贤广场.
- **West side, z≈+55…+105** (station z=77.8 NB left view): long dark-green construction hoarding with red/white slogans + 1 black sedan parked in front; 2-storey white building behind.
- **West side, z≈−1146** (station civic SB b0): small curbside bay cut into green belt with **2–3 shared e-bikes (blue-green)** parked; mostly green belt at 县政府/市民中心 stretch.
- **县政府/市民中心 stretch (z −720…−1168)**: both sides continuous green belt + hedge + dense trees; **no kerb parking**; 县政府 compound hidden behind trees, 市民中心 visible east side at z≈−1145 with lawn, bus shelter (ad "32万方城市综合体"), bins, blue smart-terminal pole.
- **No parking bays** on 观鱼大街 bridge or west of x≈−900 (residential towers + parks; only occasional 1–2 cars at shop frontage).

## 6. Compact machine-readable summary (for Slot 10)

```json
{
  "coordinate_system": "local ENU metres: +x East, +z South (same as yutai-ir.json.gz)",
  "capture": {"month": "2021-07", "dates": ["20210705","20210706"], "timeline_max_verified": "202107"},
  "observed_median": {
    "guanyu_dajie": {"polyline_xz": [[-750,-665.0],[-700,-668.3],[-650,-671.4],[-600,-673.9],[-550,-675.3],[-500,-678.3],[-450,-681.5],[-400,-686.3],[-350,-689.9],[-300,-693.1],[-250,-696.1],[-200,-699.1],[-150,-702.7],[-100,-705.3],[-50,-708.6],[0,-712.0],[50,-715.3],[100,-718.6],[150,-722.0],[200,-725.6],[250,-729.7],[300,-734.5],[350,-739.4],[400,-743.4],[450,-745.7],[500,-749.2],[550,-752.4],[600,-755.1],[650,-758.0],[700,-760.6],[750,-762.9],[800,-765.9],[850,-768.9],[900,-769.8],[950,-769.1],[989,-768.3]], "delta_vs_ir": {"rd_0001_north_carriageway": "median is +4.6..+13.7 m south (mean +9.3)", "rd_0005_south_carriageway": "median is -1.5..-9.9 m north (mean -7.9)"}},
    "xiaoxian_dadao": {"polyline_zx": [[-1150,-86.4],[-1100,-83.2],[-1050,-80.4],[-1000,-75.9],[-950,-72.3],[-900,-68.5],[-850,-65.0],[-800,-60.6],[-750,-56.3],[-700,-52.6],[-650,-47.9],[-600,-44.5],[-550,-40.1],[-500,-37.1],[-450,-33.6],[-400,-29.9],[-350,-27.6],[-300,-22.6],[-250,-18.6],[-200,-12.8],[-150,-9.5],[-100,-5.7],[-50,-2.0],[0,1.9],[50,5.6],[100,9.9],[128,11.5]], "delta_vs_ir": {"rd_0003": "median is +8.7..+14.4 m east (mean +12.4)"}}
  },
  "intersections_observed_xz": {
    "guanyu_x_huling4": [-990,-650], "guanyu_x_huling3": [-556.5,-675.1],
    "guanyu_x_mizijian": [-320.0,-692.5], "guanyu_x_xiaoxian": [-53.5,-708.8],
    "guanyu_x_wenchang": [989.1,-768.3], "xiaoxian_x_jianshe": [-21.8,-291.5],
    "xiaoxian_x_shuangyong": [-10.6,-164.7], "xiaoxian_x_xizhihe_north": [11.5,128.3],
    "xiaoxian_x_sanxian": [-90,-1252]
  },
  "guardrail_median_guanyu": {
    "style": "dark charcoal/black wavy 弧形京式 steel, 2m modules, ~1.1m, orange reflectors on posts, occasional flower boxes/banners, yellow double line",
    "lateral": "on observed median; ≈ +9.3 m south of rd_0001 (west); between rd_0001 & rd_0005 (east)",
    "segments_x": [[-960,-860],[-842,-574],[-539,-334],[-306,-74],[-33,272],[490,962],[1004,1201]],
    "bridge_deck_no_median_fence_x": [345,476],
    "gaps_x": [[-860,-842,"midblock signalized crossing+U-turn (yellow grid, zebra, keep-right/U-turn blue circle signs both noses)"],[-574,-539,"湖陵三路"],[-334,-306,"宓子贱路"],[-74,-33,"孝贤大道"], [272,345,"bridge approach"], [962,1004,"文昌路/观鱼大道"]]
  },
  "guardrail_median_xiaoxian": {
    "style": "brown/bronze 京式回纹格栅 lattice, 2m modules, ~1.0-1.1m; NOT white",
    "lateral": "on observed median; +12.4 m mean east of rd_0003",
    "segments_z": [[-682,-309],[-274,-6],[2,108]],
    "gaps_z": [[-309,-274,"建设路"],[ -6,2,"孝贤广场 crossing: 5 yellow/black bollards + red/white markers"]],
    "none_z": [[-1168,-710,"no median fence at all north of 观鱼大街"], [108,130,"nose then 西支河北路"]]
  },
  "guardrail_roadside_corner": {
    "style": "same charcoal wavy module as median",
    "segments_xz": [
      {"name": "NE corner 观鱼×孝贤 (north edge)", "a": [-33,-717.5], "b": [46,-722.9], "lateral": "median - 8.2"},
      {"name": "SW corner 观鱼×孝贤 (south edge)", "a": [-135,-695.6], "b": [-75,-699.4], "lateral": "median + 8.2"}
    ]
  },
  "guardrail_bikelane": {
    "style": "low blue-grey steel fence ~0.8m, 2 rails + panel, small reflectors; south side (eastbound right)",
    "segments": [
      {"name": "观鱼大街 west", "x": [-962,-908], "lateral": "median + 6.7", "a": [-962,-643.9], "b": [-908,-647.4]},
      {"name": "观鱼大道 east of 文昌路", "x": [1004,1201], "lateral": "median + 7.5", "a": [1004,-760.5]}
    ],
    "none_elsewhere": "孝贤大道 uses green hedge strips; rest of 观鱼大街 has none"
  },
  "direction_signs": [
    {"id":"S1","x":-39.6,"z":-408.2,"mount":"post","side":"W","faces":"N→southbound 孝贤大道","cross":"建设路","top":"鱼新一路","left":"湖润路","right":"湖陵三路","advance_m":117},
    {"id":"S2","x":-73.0,"z":-820.0,"mount":"cantilever","side":"W","faces":"N→southbound 孝贤大道","cross":"观鱼大道","top":"建设路","left":"湖润路","right":"湖陵三路","advance_m":110},
    {"id":"S3","x":-74.8,"z":-1148.2,"mount":"pole","side":"E","faces":"S→northbound 孝贤大道","cross":"三贤路","top":"237国道/古亭路","left":"湖陵四路/湖陵三路","right":"文昌路/古亭路","advance_m":104},
    {"id":"S4","x":-434.1,"z":-696.6,"mount":"post","side":"N","faces":"E→westbound 观鱼大街","cross":"湖陵三路","top":"湖陵四路","left":"建设路","right":"三贤路","advance_m":123},
    {"id":"S5","x":-159.0,"z":-691.0,"mount":"cantilever","side":"S","faces":"W→eastbound 观鱼大街","cross":"孝贤大道","top":"东环路","left":"北一环路","right":"建设路","extra":"bottom 小字 观鱼大道","advance_m":105},
    {"id":"S6","x":-3.4,"z":-179.3,"mount":"post","side":"E","faces":"S→northbound 孝贤大道","cross":"建设路","top":"观鱼大道","left":"湖陵三路","right":"湖润路","advance_m":112},
    {"id":"S7","x":-674.1,"z":-658.9,"mount":"post","side":"S","faces":"W→eastbound 观鱼大街","cross":"湖陵三路","top":"孝贤大道","left":"三贤路","right":"建设路","advance_m":117},
    {"id":"S8","x":-881.1,"z":-667.9,"mount":"post","side":"N","faces":"E→westbound 观鱼大街","cross":"湖陵四路","top":"稻改路","left":"建设路","right":"三贤路","advance_m":109},
    {"id":"S9","x":-33.6,"z":-592.6,"mount":"post","side":"E","faces":"S→northbound 孝贤大道","cross":"北一环路","top":"济宁","left":"清河","right":"丰县","advance_m":116},
    {"id":"S10","x":51.4,"z":-729.5,"mount":"post","side":"N","faces":"E→westbound 观鱼大街","cross":"孝贤大道","top":"湖陵三路","left":"建设路","right":"三贤路","advance_m":105}
  ],
  "parking_bays": [
    {"site":"观鱼大街 N side x -700..-650","content":"forecourt parking ~6 cars + box truck + bus shelter"},
    {"site":"观鱼大街 S side x 700..760","content":"~5-6 white SUVs dealership row"},
    {"site":"观鱼大街 S side x 930..990","content":"shop apron: 1 dark-red enclosed electric trike + 1-2 cars, shrubs"},
    {"site":"孝贤大道 W z -190..-140 & z -450..-400","content":"shop forecourts behind hedge: ~8-10 cars + e-bikes/auto-rickshaw each"},
    {"site":"孝贤大道 E z -195..-160 (NE 双拥路)","content":"mall forecourt ~8-10 cars, 3 green bins"},
    {"site":"孝贤大道 E z 0..+45","content":"kerbside row of ~20+ e-bikes/scooters + red bus shelter"},
    {"site":"孝贤大道 E z +45..+110","content":"surface parking lot, ~50-60 cars, blue P sign (+x 35..140)"},
    {"site":"孝贤大道 W z +55..+105","content":"green construction hoarding + 1 black sedan"},
    {"site":"孝贤大道 W z ~-1146","content":"small bay with 2-3 shared e-bikes"},
    {"site":"孝贤大道 z -720..-1168 (县政府/市民中心)","content":"green belt only; no kerb parking"}
  ],
  "sign_name_corrections": {
    "孝贤大道": "= IR rd_0003 湖陵二路 (north of 观鱼大街 also labeled 湖陵二路/湖凌二路 by Baidu)",
    "观鱼大街": "west part = IR rd_0001 北环路; east part = IR rd_0005 观鱼大道 (sign bottom text 观鱼大道)",
    "北一环路": "sign name for west ring continuation (OSM 北环路)",
    "湖润路": "real sign name, not in IR/OSM",
    "稻改路": "real sign name, not in IR/OSM",
    "湖陵四路": "sign name; in compiler name list, no IR road record in core"
  }
}
```

## 7. Artefacts in `/tmp/w12-sv-slot16/`

- `fetch16.py`, `zoom16.py`, `render16.py`, `detect_blue.py`, `detect_blue2.py` — tooling.
- `<sid>_z3.jpg` — stitched z=3 panos (14 stations); `tiles/` raw tiles; `sdata/` raw sdata.
- `views/` — `gy_*`, `xx_*` cardinal views (see §0 naming: `_fwd` = heading, `_back`, `_left`, `_right`; `_b0/b90/b180/b270` for the 14 primary stations).
- `zoom_sign_*.jpg` — all 10 direction-sign zooms + guardrail/corner/bike-fence zooms (`zoom_rail_*`, `zoom_corner_*`, `zoom_bikefence_*`).
- `blue_blobs.json` — blue-blob detection dump (note: v1 had a 180° azimuth offset; corrected formula in `detect_blue2.py`: `bearing = heading + 90 + u*360`).
