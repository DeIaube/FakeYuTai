# Yutai Street-View → 3D Facade Atlas Pipeline

Bakes **real** Baidu street-view panoramas of 鱼台县 (Yutai) onto the compiled
building footprints in `public/data/yutai-ir.json.gz` as orthographic facade
textures, packed into WebP atlases + a JSON manifest for the Three.js scene.

```
tools/streetview-pipeline/
  build_facade_atlases.py      # end-to-end pipeline (stations → tiles → raycast → atlas)
  facade_denylist.json         # W9 Wave-3/4/5/6 wall & station-view denylist (+ W7 reconciliation)
  sv_coords.py                 # BD09MC ↔ BD09 ↔ GCJ02 ↔ WGS84 ↔ local ENU helpers
  audit_corridor_coverage.py   # Wave-1 corridor/freshness audit + pano prefetch (read-only helper)
```

Outputs (current Wave-11 build: 3 atlases used of up to 8, 56 facades, 2.59 MB = 2,718,932 B):

```
public/assets/facades/facade-atlas-0.webp  (2048×2048, WebP, 4 px gutter)
public/assets/facades/facade-atlas-1.webp
public/assets/facades/facade-atlas-2.webp
public/assets/facades/facade-manifest.json
```

Raw data stays in `/tmp/yutai-sv-cache/` (never committed):

```
/tmp/yutai-sv-cache/panos/<sid>.jpg   # 4096×2048 equirect z=4 stitches (~1 MB each; 1,273 cached)
/tmp/yutai-sv-cache/tiles/<sid>/      # temporary 32-tile download dirs (removed after stitch)
/tmp/yutai-sv-cache/stations-extra.json
/tmp/yutai-sv-cache/stations-latest-sdata.json
/tmp/yutai-sv-cache/alignment-report.json  # station ↔ road-centerline residual stats
/tmp/yutai-sv-cache/build-report.json      # run summary
/tmp/yutai-sv-cache/facade-preview.jpg     # labelled contact sheet of all baked facades
```

## Usage

```bash
.venv/bin/python tools/streetview-pipeline/build_facade_atlases.py
# useful flags
#   --workers 32        tile download threads
#   --spacing 15        corridor station spacing (m)
#   --no-download       reuse cached /tmp/yutai-sv-cache/panos only
#   --no-gaps           skip live qsdata gap-fill probes (offline fallback loader)
#   --limit-stations N  debug: only first N selected stations
#   --min-score X       override MIN_SCORE (default 0.58)
#   --max-atlases N     override MAX_ATLASES (default 8)
```

Input stations come from the citywide freshness audit
`/tmp/yutai-sv-freshness/latest_yutai_stations.json` (2,638 latest-per-spot
stations) with `/tmp/yutai-sv-probe/sdata_all.json` as fallback.
Typical warm run (`--no-download`): ~409 s for 508 selected stations / 1,272
candidate stations (all 1,272 candidate panos cached — 0 tiles to download;
the panos cache holds 1,273 valid 4096×2048 JPEGs); all atlas assets are
**2.59 MB** (2,718,932 B; 3 × 2048² WebP at quality 92, method=6, fallbacks 92/90/88; budget ≤ 2,726,297 B).

## Pipeline

1. **Stations** — loads the 2,638 latest-per-spot stations from the freshness
   audit (`sid`, local ENU, latest capture date, `road_name`, `heading`),
   enriching stations' camera height / pitch from
   `/tmp/yutai-sv-freshness/sdata/`. If the audit file is missing, falls back
   to `/tmp/yutai-sv-probe/sdata_all.json` with newest-`TimeLine` upgrades.
   Every `sdata.TimeLine` is inspected (`newest_timeline_target` compares
   `(YYYYMM, ID)` including the capture's own `Time`/`Date`); `make_station`
   and `enrich_station_from_sdata` flag any record whose own date is older
   than its max `TimeLine` capture, and `latest_spot_to_station` verifies
   `all_timeline_dates`. Stale extra station
   `09016300011603291235291625H` (20160329 where 20160412 exists at the same
   spot) is excluded via `EXCLUDED_STATION_SIDS`.
   Current build: `timeline_violations = 0`.
2. **Local ENU** — positions are already in the AEQD local frame produced by
   `sv_coords.py` (BD09MC → BD09 → GCJ02 → WGS84 → local metres `x=east,
   z=south`), the same projection as the IR.
3. **Corridor selection + candidate pool** — **508 stations** spaced **15 m**
   (`CORRIDOR_TOL = 18.0`, `CORRIDOR_MIN_SEP = 8.5`, `CACHE_SELECT_BONUS_M =
   12.0`):
   * **Priority 1 (2021-07 imagery only)** — 334 stations
     - 孝贤大道 + 湖陵二路北段 (`z ∈ [-1168, +110]`, `x ∈ [-125, +45]`) — 74
     - 建设路 (`x ∈ [-990, +430]`, `z ∈ [-345, -220]`) — 84
     - 建设路东延 (`x ∈ [920, 1000]`, `z ∈ [-355, -325]`) — 4
     - 观鱼大街 (`x ∈ [-990, +999]`, `z ∈ [-785, -615]`) — 124
     - 湖凌三路 (`z ∈ [-1160, +45]`, `x ∈ [-600, -495]`) — 48
   * **Priority 2 (2016-03/04 only, no newer Baidu coverage)** — 174 stations
     - 湖陵二路南段 / 西支河桥南 (`z ∈ [+115, +1150]`, `x ∈ [-20, +95]`) — 70
     - 鱼新一路 (`x ∈ [-650, +980]`, `z ∈ [540, 720]`) — 104
   Selected stations: 508/508 already cached. The **candidate station pool** is
   extended to **1,272 stations** (all 1,273 cached panos minus one legacy
   station that sits inside a 2021-only corridor box):
   * 572 latest-per-spot 2021-07 stations (334 selected + 238 extra);
   * 423 cached latest-per-spot legacy stations (174 selected + 249 extra,
     incl. every W1-prefetched 鱼新一路 / 湖陵二路南段 station);
   * 277 cached 2021-07 freshness-sdata captures (incl. 47 cached-only
     captures outside the building-adjacency radius).
   Result: **849 fresh 2021-07 + 423 legacy candidate stations**.
   **Canonical corridor tagging (Ord-4):** extra cached stations from
   `latest_yutai_stations.json` / sdata are matched against `CORRIDOR_SPECS`
   boxes first (`corridor_tag_for_position(x, z, is_new_capture)`), so
   stations physically on 鱼新一路 / 湖陵二路南段 / 观鱼大街 get their true
   corridor key (`guanyu_2021`, `jianshe_2021`, `jianshe_east_2021`,
   `spine_2021`, `huling3_2021`, `huling2_south_2016`, `yuxin1_2016`) instead
   of generic `extra_cached_2016` / `fresh_pool_2021` tags (remaining generic
   packed tiles: `extra_cached_2016` 1, `fresh_pool_2021` 0).
   **`corridor` vs `road` (QA-8 P2-6b):** `corridor` is the **station capture
   bucket** — which corridor pool the chosen station was selected from —
   whereas `road` is the **IR street name** associated with the wall/station.
   They can legitimately differ (e.g. a wall on 湖陵三路 / 古亭老街 captured by
   a station assigned to `yuxin1_2016` or `huling2_south_2016`); never treat
   `corridor` as an IR street name or overwrite `road` from it.
4. **Panos** — `z=4` tiles: 4 rows × 8 cols of 512² (`?qt=pdata&sid=…&pos=r_c&z=4`)
   stitched to 4096×2048 equirect JPEGs, thread pool download (`--workers 32`),
   cached; 0 new panos this build (`stations_new_downloads = 0`).
5. **Candidate walls** — every building edge ≥ 4.5 m (and ≤ 90 m), skipping
   `landmark_override_id` buildings and denylisted walls: **8,241 edges**
   counted, **282 denylisted wall edges skipped**. Edge is a candidate when a
   station is within ≤ 75 m, `dot(outwardNormal, dirToStation) > 0.30`, the
   wall mid-point ray is not blocked by another building footprint (shapely
   STRtree) and ≥ 2/5 sample points along the edge are visible.
   Current build: **537 visible candidate walls** (198 street-front) across
   **291 buildings** across 1,272 candidate stations (849 fresh 2021-07 + 423
   legacy); tiers: **default 327, eye_level 26, hero 28, street_front 156**;
   **520 walls rejected cleanly by the dims/ppm precheck** (`min_px < 96`,
   `aspect_error > 0.10`, or below the px/m floors — 0 clamped strips). Up to
   20 candidates are kept per wall, sorted **strictly newest-capture-first**:
   `capture_sort_key = (is_new_capture, YYYYMMDD)` desc, then score desc
   (W1-verified pinned stations sort first *within their own capture-date
   group only*).
   **Denylist + freshness rules (`collect_candidate_walls`):**
   * `facade_denylist.json` (Wave-6 W9 + Manager reconciliation): skip all **282 `banned_walls`** and **39 `banned_wall_stations`** views. The
     Wave-6 merge adds **81** banned walls — **56** of W9's 57
     `wave6_p1m_purge.json → add_banned_walls` entries (**all except
     `bld_01605:0`**, rescued via W1's spotless same-epoch `20160412` swap
     `09016300011604121220329965H`, `0%` tree, crisp Xtep poster wall,
     `score 0.943`, `39.39 px/m`) plus **25 Manager Visual-Audit wall bans**
     (eliminating remaining mild/medium tree, winter-branch, utility-pole,
     parked-vehicle and `< 0.88` clutter tiles across Atlas 0–5:
     `bld_01550 e0`, `bld_01640 e4`, `bld_01594 e3`, `bld_01629 e1`,
     `bld_01322 e3`, `bld_01662 e0/e4`, `bld_02009 e0`, `bld_01669 e2`,
     `bld_01689 e2/e4`, `bld_01714 e3`, `bld_01666 e13`, `bld_00713 e17`,
     `bld_01096 e0`, `bld_01481 e0`, `bld_01397 e4`, `bld_01505 e1`,
     `bld_01608 e2`, `bld_01607 e0`, `bld_01856 e2`, `bld_01141 e2`,
     `bld_01584 e2`, `bld_01965 e6/e9`). Confirmed banned walls include
     `bld_01640 e5`, `bld_01550 e2`, `bld_01606 e2`, `bld_01625 e2`,
     `bld_01509 e2`, `bld_01655 e5`, `bld_01655 e3`; `bld_01645 e3` is banned
     while `bld_01645 e0` stays protected. It also adds **12 banned station
     views** (9 W9 clean swaps + 3 W1 hero swaps) and **26 active pinned
     wall-stations** (16 active protected hero walls + 10 non-hero clean
     station pins).
     The earlier Wave-5 merge adds **125** banned walls from `wave5_weak_purge.json` — 92 packed weak / occluder / non-facade walls,
     31 `unpacked_accepted` backfill-guard walls, and 2 Wave-4 decoded-QA reject guards (`bld_01208 e2` blank-truck hoarding, `bld_01666 e16` tarp canopy) — plus 2 banned station views and pinned clean swaps
     (`bld_01249 e2`, `bld_01607 e0`). The Wave-4 W1+W9 merge (76 walls / 25
     station views, e.g. `bld_01616 e3`, `bld_01587 e0`, `bld_01591 e2`,
     `bld_01611 e2`, `bld_01617 e5`, `bld_00515 e5`) is preserved.
   * if a wall has **any** `2021-07+` candidate, every older (`< 202107`)
     candidate is pruned (22 pruned this build);
   * otherwise the wall is cross-checked against the **full citywide 572-station
     2021-07 pool**: any `202107` station within ≤ 75 m, `dot > 0.30` with
     unobstructed midpoint LOS forbids legacy 2016 assignment (0 added / 0
     forbidden this build);
   * `huling2_south_2016` stations start at `z ≥ 115`; the one non-selected
     cached legacy station inside a 2021-only corridor box is excluded from the
     candidate pool.
   **Wave-6 protected hero / shot station pins** (`PINNED_STATION_OVERRIDES`,
   **26 wired**, 26 present on dims-valid walls, **26 used** in the packed
   manifest): all **16 remaining protected crisp hero walls** are intact and
   pinned — `bld_01591 e3 → 09016300011604121221026315H` (43.98 px/m),
   `bld_01610 e0 → 09016300011604121220271765H` (43.98 px/m),
   `bld_01587 e1 → 09016300011604121221026315H`,
   `bld_01585 e2 → 09016300011604121221082125H` (44.00 px/m),
   `bld_01557 e1 → 09016300011604121221135585H` (W1 crisper 晨光文具 swap,
   1.5% vehicle), `bld_01557 e5 → 09016300011604121221148495H`,
   `bld_01397 e3/e5`, `bld_01605 e0 → 09016300011604121220329965H` (W1 crisp
   Xtep swap, 0% tree), `bld_01647 e1 → 09016300011604121220300205H` (W1
   crisp 蒸香鸭+金谷 swap, 0% tree), `bld_01645 e0 →
   09016300011604121220315145H` (protected; `bld_01645 e3` banned),
   `bld_01550 e1`, `bld_01521 e3`, `bld_01586 e0/e2/e4` — plus **10 non-hero
   clean same-epoch station pins**: `bld_01249 e2 →
   09016300011604121256335415H`, `bld_01323 e3 →
   09016300011604121256291735H`, `bld_01323 e4 →
   09016300011603291300232625H`, `bld_01516 e2 →
   09016300011604051607561405H`, `bld_01485 e0 →
   09016300011604051607531585H`, `bld_01570 e3 →
   09016300011604051607517235H`, `bld_01901 e2 →
   09016300011603291120354365H`, `bld_01901 e12 →
   09016300011603291120340015H`, `bld_01901 e10 →
   09016300011603291120326285H`, `bld_01096 e3 →
   09016300011603291300342915H`. Retired Wave-5 pins for now-banned walls
   (`bld_01640 e5`, `bld_01550 e2`, `bld_01607 e0`, `bld_01608 e2`,
   `bld_01509 e2`, `bld_01096 e1`, `bld_01901 e3`) are removed.
   `HERO_WALL_KEYS` (51 shot-visible walls) keeps its shot-visible membership;
   banned walls are skipped with strict precedence before tier/pin selection.
6. **Projection** — for every output pixel `(col,row)` → wall `(s ∈ [0,L], y ∈ [0,H])`
   → world `W` → `theta = atan2(dx, -dz)`, `phi = atan2(dy, hypot(dx,dz))` →
   `image_yaw = theta - (Heading - 90°)` → equirect `u = (0.5 + yaw/360) W`,
   `v = (0.5 - phi/180) H` → **Catmull-Rom bicubic** sample (numpy, u wraps,
   clipped 0..255). Bottom rays below `phi < -22°` in the lowest 0.5 m are
   clamped to `y = 0.5 m` so the pano nadir (camera car / watermark) never
   bakes in. The 3 horizontal-yaw lines are a **coupled double-flip contract**
   with `src/world/buildingBuilder.ts::appendRealFacadeWall` (`u0 ↔ u1` swap) —
   verify: `theta = np.degrees(np.arctan2(dx, -dz))`,
   `image_yaw = theta - (st.heading - 90.0)`,
   `u = (0.5 + image_yaw / 360.0) * w_img`; do not change the sign on one side
   alone. No `[:, ::-1]` / `np.fliplr` is applied to atlas tiles.
   **Best-of-top-K selection:** candidates are grouped strictly by
   `capture_sort_key` descending; within the newest capture-date group up to
   **K = 6** cached candidates are evaluated through all Wave-6 gates, and the
   passing candidate with the highest post-harmonise composite quality
   `score + 0.004·min(nsharp,55) − 0.35·post_foliage − 0.35·post_dark −
   0.25·post_sky` wins (a W1 pinned station takes precedence within its group
   when it passes); only if none pass does the wall move to an older
   capture-date group.
   Current build: **56 facades accepted** by projection from 537 walls in 13 rounds (**1,934 rejects logged**); the post-encode decoded-WebP QA repair loop dropped **0** tiles (no Wave-4/Wave-5/Wave-6 detector escapees), leaving **56 facades** (tiers: hero 15, eye_level 4, street_front 28, default 9), of which **44 street-front**, **8 fresh 2021-07**, **15 hero-key**. `strict_freshness_violations = 0`;
   `legacy_fallbacks_after_2021_reject = 0`.
   Reject reasons (1,934 logged): `blank_truck_hoarding 10, foliage 10,
   foreground_utility_pole 2, ns_dark 5, ns_dims 60, ns_nsharp 1, ns_sky 2,
   nsharp 11, parked_vehicle_base 1, partial_tarp_canopy 4,
   partial_vehicle_occlusion 2, raw_dark 90, raw_dark36 32, raw_foliage 580,
   raw_lum 73, raw_score 118, raw_sharp 216, raw_sky 147, raw_view 229,
   rubble_debris 1, score 288, sky 6, tarp_canopy 3, w6_street_score 43`.
7. **Quality gates** — pre-harmonise raw crop: reject sky > 32 %, foliage >
   42 %, green > 49 %, contrast < 10, grazing angle < 25°, score < 0.58,
   dark crop (`lum_mean < 0.16`, `dark(gray<55) > 0.58`, `dark36(gray<36) >
   0.36`), or **density-scaled raw sharpness**:
   `min_raw_sharp = max(5.2, 10.5 · (20.0 / max(ppm, 20.0)))`. **Wave-6 raw
   foliage upgrade:** `analyze_facade` is upgraded to W9's `foliage_v2`
   formula (`shade | (sunlit & canopy_tex) | (green & canopy_tex_hi)` with
   5×5 local std / Laplacian canopy texture) and exposes both `foliage`
   (`foliage_v2`) and `foliage_legacy`; the raw gate applies
   `MAX_FOLIAGE_FRAC = 0.20` to the pre-harmonise shade mask
   (`foliage_legacy`), while `foliage_v2` is strictly capped at `0.20` on the
   harmonised and decoded crops (and `< 0.17` across all 56 kept tiles).
   **Backlit-storefront relax:** crisp frontal architectural crops (`sharp ≥
   18`, `sky ≤ 0.25`, `foliage ≤ 0.25`, `cos_inc ≥ 0.80`) may have
   `lum_mean ≥ 0.14`, `dark ≤ 0.78`, `dark36 ≤ 0.58`. **Texel-density
   floors:** `ppm ≥ 16.0` on every wall and `ppm ≥ 20.0` on every
   non-street-front wall (`passes_ppm_gate`, enforced in the dims precheck,
   projection, and decoded verification). A rejected candidate falls through
   to the next candidate in order.
8. **Harmonise** — gain adjustment, shadow-lift gamma (0.80–0.92), mild
   mean-centred contrast lift for flat overcast 2016 crops, subtle highlight
   roll-off above 0.85, warm afternoon tint `[1.045, 1.005, 0.94]`, saturation
   ×1.06, then a **halo-free luminance unsharp mask** (σ 1.05, amount 0.62,
   detail clamped ±0.14), then an **adaptive shadow-toe lift**
   `x = toe + (1 − toe)·x^gamma` (triggered when `dark(gray<55) > 0.28`;
   minimal solved `toe ∈ [0, 0.19]`, `gamma ∈ [0.72, 0.90]`, target handled
   `dark ≤ 0.30`). **Strict post-harmonise gates (Wave-6):**
   `nsharp ≥ 21.0`, `sky ≤ 0.30`, `foliage ≤ 0.20` (`POST_MAX_FOLIAGE`),
   `dark ≤ 0.33`, `black_border_frac ≤ 0.04`, `min_px ≥ 96`,
   `aspect_error ≤ 0.10`, `score ≥ 0.78` (`POST_MIN_SCORE` globally and
   `NS_POST_MIN_SCORE = 0.78`), `bottom_vehicle_asphalt_score ≤ 0.65`, plus
   **`W6_STREET_FRONT_MIN_SCORE = 0.88`** for unpinned legacy-2016
   street-front walls (walls whose station is the pinned
   `PINNED_STATION_OVERRIDES` station, protected hero walls, or `2021_core`
   captures only need `≥ 0.78` — kept tiles `bld_01586 e0` 0.807,
   `bld_01647 e1` 0.822, `bld_01587 e1` 0.810 are protected/pinned).
   **Wave-4/5/6 decoded-pixel defect detectors all false:** Wave-4
   `tarp_canopy`, `blank_truck_hoarding`, `rubble_debris`; Wave-5
   `partial_tarp_canopy`, `partial_vehicle_occlusion`,
   `plaza_monument_open_scene`; **Wave-6** `sunlit_foliage_canopy`
   (`foliage_v2 ≥ 0.25`), `foreground_utility_pole` (white/dark pole-band
   rules on 3.5–14 % width bands), `parked_vehicle_base`
   (`vehicle_bottom_row_edge_mean ≥ 0.30`, `row_edge_max ≥ 0.60`,
   `bottom_white ≥ 0.22`, `0.22 ≤ bottom_dark ≤ 0.42`,
   `smooth_white ≥ 0.07`, `vert_edge_density ≥ 0.12`, `neutral ≤ 0.72`).
   **Wave-6 surgical `tarp_canopy` calibration** (preserving 100 % recall on
   the Wave-4/Wave-5 tarp/tent/umbrella and partial-tarp positive controls,
   while clearing the 3 clean hero signboards):
   `T3_tarp_umbrella` adds `and structure_score <= 1.20`;
   `T5_stall_shack` adds `and structure_score <= 1.10`;
   `T6_white_canopy` adds `and structure_score <= 1.10`. Exact calibrated
   rule expressions are recorded in
   `/tmp/yutai-sv-cache/wave6_rebake_summary.json` for W10 to mirror verbatim
   in `verify_wave1_division.py`. **Non-street-front strict bar:** `score ≥
   0.78`, `nsharp ≥ 23.0`, `sky ≤ 0.20`, `foliage ≤ 0.20`, `dark ≤ 0.28`,
   `width ≥ 7.0 m`, `height ≥ 5.5 m`. A tile failing any gate is rejected and
   the wall falls through to the next candidate.
   Current build: **`packed_max_dark_after_harmonize = 0.2890`**, **`packed_min_nsharp_after_harmonize = 36.85`**; on the decoded WebP tiles: min nsharp **36.66**, max dark **0.3025**, max sky **0.2377**, max foliage **0.1116**, max `black_border_frac` **0.0243**, max `bottom_vehicle_asphalt_score` **0.5482**, **0 tarp/blank-truck/rubble/
   partial-tarp/partial-vehicle/plaza detector flags**, min px **134** (min width 134 / min height 165), max aspect error **0.0043**, min score **0.799**, min px/m **20.19** all / **21.95** non-street-front (and 0 sunlit-foliage/pole/parked-vehicle Wave-6 detector flags).
9. **Tiered resolution (balanced 4-tier, Wave-6)** — `facade_dims(length_m,
   height_m, tier)` preserves the wall aspect ratio (never stretches; rejects
   the wall if `min_px < 96` — `FACADE_MIN_PX = 96`, nominal `FACADE_MIN_DIM =
   112` — `aspect_error > 0.10`, or below the px/m floors ≥ 16 all / ≥ 20
   non-street-front):
   * **Tier 1A — Shot-visible hero keys** (`HERO_WALL_KEYS`, 51 walls; 15
     accepted hero-key walls): `PPM_HERO = 44.0`, max `864 × 720`.
     `bld_01591 e3` 698×260 px = **43.98 px/m**, `bld_01610 e0` 837×260 px =
     **43.98 px/m**, `bld_01605 e0` 236×720 px = 39.39 px/m, `bld_01585 e2`
     512×268 px = **44.00 px/m**.
   * **Tier 1B — Close-up eye-level storefronts:** `is_street_front` on
     鱼新一路 / 湖陵二路 (or wall midpoint inside the `yuxin1_2016` /
     `huling2_south_2016` corridor boxes), `height ≤ 11.5 m`, `length ≤ 22 m`:
     `PPM_EYE_LEVEL = 40.0`, max `736 × 460`.
   * **Tier 2 — Standard street-front corridors:** `PPM_STREET_FRONT = 28.0`,
     max `864 × 720`.
   * **Tier 3 — Clean secondary non-street-front walls:** `PPM_DEFAULT = 22.0`,
     max `576 × 448` (strict non-street-front bar above and ≥ 20 px/m floor).
   Candidate wall tiers: hero 28, eye_level 26, street_front 156, default 327;
   accepted tiers (56): hero 15, eye_level 4, street_front 28, default 9.
10. **Atlas** — height-sorted shelf packing with **best-fit row reuse**, 4 px
    edge-bleed gutter per side, 2048² WebP `quality=92` with fallbacks
    `(92, 90, 88)`, `method=6`, **≤ 8 atlases** (`facade-atlas-0.webp` ..
    `facade-atlas-7.webp`), **≤ 2,726,297 bytes** (`2_726_297` B) total. The
    top-K subset by `packRank = 10.0·fresh2021 + 2.0·isHero +
    0.65·isStreetFront + score` (+ compact preference ≤ 0.30 for lowest-priority
    legacy non-street-front walls) is used when capacity is exceeded; this
    build fits every accepted wall.
    **Decoded-WebP QA repair loop:** after saving, every packed tile is
    decoded from the saved WebP and re-checked against all decoded-WebP gates
    (incl. Wave-4/5/6 detectors and px/m floors); any post-encode failure is
    removed from `accepted` and re-packed (up to 8 outer passes). This build
    rejected **0** tiles post-encode and packed all 56 accepted walls.
    Current build: **56 facades packed into 3 atlases at WebP q92 = 2.59 MB**
    (2,718,932 B; `unpacked_accepted = 0` accepted legacy walls left
    procedural by the 2.73 MB byte budget), including **all 15 accepted
    hero-key walls**, **all 8 fresh 2021-07 walls** and **all 44 accepted
    street-front walls** (42 unique building fids, 54 unique stations).
    Atlas tile counts: 22 / 21 / 13; atlas bytes 1,022,486 / 1,197,320 / 499,126.
    **Three-entry `WALL_RAYCAST_WINDOW_OVERRIDES` (Wave-7/8/10 surgical
    raycast bounds, applied to the `(s, y)` grid **above** the 3 verbatim
    coupled-double-flip yaw lines in `raycast_wall`; yaw/UV math untouched):**
    `("bld_01587", 1): (-0.100, 1.093, -1.64, 6.26)`,
    `("bld_01591", 3): (0.117, 1.06, 0.0, 5.90)`,
    `("bld_01645", 0): (0.0, 1.0, 0.0, 9.45)`.
    **Wave-7/10 `bld_01587:1` (Shot 17 洛阳轴承, pinned station
    `09016300011604121221026315H`):** window `(-0.100, 1.093, -1.64, 6.26)`
    recovers the complete vertical sign `洛阳轴承` (full `承` glyph with ~3 px
    bottom margin) and gives the leading `6` of `62785548` a +4.05 px blue
    left margin while staying before neighbour yellow-shop/scooter content
    (`s < -0.10`); crop aspect ratio `0.9212` (−7.88% within the ≤8%
    tolerance; `aspectError` stays `0.000791`). Pipeline raw+post gates pass
    (raw dark `0.5221`, raw dark36 `0.3467`, non-street dark `0.2775 ≤ 0.28`);
    decoded baked tile: nsharp `42.642`, dark `0.2786`, sky `0.0322`,
    foliage_v2 `0.0353`, occlusionPct `3.53`, black_border `0.0000`, score
    `0.810`, 0 detector flags, 0 freshness violations (same station, no pin
    change).
    **Wave-8 `bld_01591:3` (hero 一店/看戏机批发 wall, same station):**
    window `(0.117, 1.06, 0.0, 5.90)` trims the baked concrete pole
    (`s≈0.071..0.107`), hanging `电` box and pale sycamore trunk sliver
    entirely at the inside of the blue aluminium jamb (`s≈0.107..0.122`)
    while keeping the right red lantern (`s≈0.147..0.167`),
    `电话:13562745845`, `批发`, `康`, `一店` (y≈5.41..5.73) and all other text
    100% unclipped. Crop aspect `0.943` (−5.7%), `out_w/out_h=698×260`,
    `aspectError=0.001954`; frontal-crisp raw+post gates pass (raw dark
    `0.7606 ≤ 0.78`, raw dark36 `0.5778 ≤ 0.58`, post dark `0.2850 ≤ 0.30`);
    decoded baked tile: nsharp `52.742`, dark `0.2864`, sky `0.0156`,
    foliage_v2 `0.1445`, occlusionPct `14.45`, black_border `0.0000`, score
    `0.905`, 0 detector flags, 0 freshness violations.
    **Wave-10 `bld_01645:0` (tile 24, 27.5 × 12.1 m hero wall):** top-only
    window `(0.0, 1.0, 0.0, 9.45)` trims the 2.65 m canopy-heavy upper band
    on the plain tiled band between window rows, 1.31 m above the highest
    storefront-signage pixel, keeping all 10 signage boxes 100% unclipped;
    decoded foliage_v2 drops `0.1683 → 0.1346`, occlusionPct `13.46`, score
    `0.891 → 0.904`, nsharp `56.746`, dark `0.2435`, sky `0.0249`,
    black_border `0.0000`, 0 detector flags. `out_w/out_h` stay `864×380`
    (`aspectError 0.000451`; crop isotropy 1.2804, +28% vertical zoom
    trade-off required to reach ≤0.14 without clipping signage or shifting
    below y=0).
    **Wave-10 explicit `qaStats` telemetry:** every entry adds
    `"foliage_v2"` (4 dp, exact match with decoded `qaStats["foliage"]`) and
    `"occlusionPct"` (`round(100 × foliage_v2, 2)`), and the manifest appends
    top-level `"qaStats"` (`schema "wave10_qaStats_v2"`, `source
    "decoded_webp_atlas_tiles"`, `tileCount 56`, `aggregationMethod
    "exact_decoded_webp_tile_foliage_v2_union_mask"`, `foliage_v2` and
    `occlusionPct` min/mean/median/p90/max + maxTile/minTile + thresholds
    0.2 / 20.0 with `tilesAtOrAboveThreshold 0`, plus `maxFoliageV2 0.1445`,
    `meanFoliageV2 0.0515`, `maxOcclusionPct 14.45`, `meanOcclusionPct 5.15`,
    `tilesGte20PctOcclusion 0`).
    Stale `facade-atlas-<N>.webp` files with `N ≥ atlas_count` are
    automatically unlinked (currently 3 files: `facade-atlas-0.webp` .. `facade-atlas-2.webp`, 0 orphan `.webp` files; manifest `atlases`
    matches disk 1-to-1), and each atlas is swapped in via temp file +
    `os.replace`.
11. **Manifest + preview + verification** — `facade-manifest.json` is written
    atomically; each entry preserves the schema (`fid`, `edgeIndex`,
    `atlasIndex`, `u0/v0/u1/v1`, `widthM`, `heightM`, `stationId`,
    `stationSid`, `captureDate`, `capture_date`, `score`, `facingDeg`,
    `distanceM`, `road`, `corridor`, `isStreetFront`, `pixels`) and adds
    **`pxPerM`**, **`freshnessZone`** (`"2021_core"` vs `"2016_south_only"`),
    **`qaStats`** (`sharp`, `dark`, `sky`, `foliage`, `aspectError`) —
    **decode-parity**: `qaStats` is computed on the decoded saved WebP crop
    so it matches independent decoded measurements 1:1. **Wave-10 explicit
    telemetry (additive):** each entry `qaStats` also carries `foliage_v2`
    (4 dp, equal to `foliage`, the decoded `_foliage_v2_masks` union-mask
    mean) and `occlusionPct` (`100 * foliage_v2`, 2 dp); the manifest appends
    a top-level `qaStats` block (`schema "wave10_qaStats_v2"`, `source
    "decoded_webp_atlas_tiles"`, `tileCount`, `aggregationMethod
    "exact_decoded_webp_tile_foliage_v2_union_mask"`, `foliage_v2` /
    `occlusionPct` min/mean/median/p90/max + `maxTile` / `minTile` +
    thresholds `0.2` / `20.0` + `tilesAtOrAboveThreshold`, and convenience
    scalars `maxFoliageV2` / `meanFoliageV2` / `maxOcclusionPct` /
    `meanOcclusionPct` / `tilesGte20PctOcclusion`). **Road
    disambiguation:** `road == "湖陵二路"` is emitted as **`湖陵二路(北段)`**
    for 2021-07 captures and **`湖陵二路(南段)`** for 2016-03/04 captures;
    `corridor` remains the station capture bucket and is documented separately
    from `road` (QA-8 P2-6b). `verify_outputs` checks: UV rects, pixel rects,
    no overlaps (incl. gutter), atlases decode 2048² WebP, **decoded-WebP W9 + Wave-4 + Wave-5 + Wave-6 gates** (nsharp ≥ 20.5, dark ≤ 0.345, sky ≤ 0.32, foliage ≤ 0.20, black_border ≤ 0.05, vehicle ≤ 0.68, no tarp/blank-truck/rubble/partial-tarp/partial-vehicle/plaza detector flags, min_px ≥ 96, aspect_error ≤ 0.10, score ≥ 0.78, px/m ≥ 16 all / ≥ 20 non-street-front, no sunlit-foliage/pole/parked-vehicle detector flags, non-street strict bar with encode margins, `W6_STREET_FRONT_MIN_SCORE = 0.88` for unpinned legacy street-front walls), **`qaStats` decoded parity** (sharp ±0.02, dark/sky/foliage ±2e-4, aspectError ±5e-4),
    `strict_freshness_violations == 0`,
    `legacy_fallbacks_after_2021_reject == 0`, no denylisted wall / station
    view present (all 282 walls + 39 station views absent), `bld_01578 e0` /
    `bld_01571 e1` absent, all **16/16 protected hero walls present and pinned**,
    the 10 clean station-swap walls present with pinned stations,
    `bld_01591 e3` present from pinned station `…1026315H` at ~44 px/m, and
    zero hero / 2021-07 street-front walls dropped by packing. Current build:
    `verify_problems = []`; Wave-6 self-test assertions additionally require
    56 entries, 8 `2021_core` + 48 `2016_south_only`, 26/26 pins, 0 decoded
    detector flags, min px/m ≥ 20.1, max decoded foliage ≤ 0.17 and max
    decoded sky ≤ 0.26.
    **Visual inspection (Wave-6):** rendered decoded contact sheets of all 3
    generated `facade-atlas-*.webp` pages and un-mirrored human-inspection
    crops of all 56 tiles into `/tmp/yutai-sv-cache/wave6_rebaked_sheets/`
    (`atlas_0_decoded_page.jpg` 22 tiles, `atlas_1_decoded_page.jpg` 21 tiles,
    `atlas_2_decoded_page.jpg` 13 tiles, `all_56_tiles_unmirrored_sheet.jpg`,
    `swapped_12_unmirrored_sheet.jpg` + 56 individual `tiles_unmirrored/`
    PNGs), and inspected every sheet: all 56 tiles are crisp commercial
    storefronts / architecture with **0 tiles having ≥ 20 % tree / pole /
    vehicle / tarp occlusion**; all 12 swapped station tiles read upright and
    crisp when un-mirrored. Positive-control recall re-validated: Wave-3/4
    tarp/tent/umbrella controls (6 legacy tarp tiles including T3/T5/T6)
    detected 6/6 (100 %), Wave-5 9-tile positive controls detected 9/9, Wave-6
    detector controls 2/2 per class (`sunlit_foliage_canopy`,
    `foreground_utility_pole`, `parked_vehicle_base`), with **0 detector flags across all 56 packed & decoded WebP tiles** and 0 flags on the regenerated
    56-tile contact sheet (`/tmp/yutai-sv-cache/facade-preview.jpg`).

## Wave 11 — crispness rebuild, qaStats v2 telemetry, loader relief & W9 diagnosis

### Baked Wave-11 bundle (WebP `quality=92`, `method=6`, budget `2,726,297 B` = 2.6 MiB)

| asset | bytes | SHA-256 |
|---|---:|---|
| `facade-atlas-0.webp` (22 tiles) | 1,022,486 | `4fbc1a0e2ae1a5190a7ad1049a3eda94c2b1bf402638839697ad112d9201a0cf` |
| `facade-atlas-1.webp` (21 tiles) | 1,197,320 | `0a848c4a22c64ca3ee426eccd5ad64cc0d2027e740a4344ed55d88ed300557ac` |
| `facade-atlas-2.webp` (13 tiles) | 499,126 | `fc3b627b5ae5fd2550303a378c1e97f5e5443a1b34bd553770e69de8486f527a` |
| `facade-manifest.json` | 45,567 | `dc0ba1ae6f9e57b63802d58544bd4d69d631aaba583298c74ed958252866596d` |

- Total 3-atlas WebP: **2,718,932 B** (`2.593 MiB ≤ 2.6 MiB`; headroom **7,365 B**).
- `MAX_TOTAL_BYTES = 2_726_297`, `WEBP_QUALITY = 92`, `WEBP_QUALITY_FALLBACKS = (92, 90, 88)`, all pages saved with `method=6`.
- 56/56 entries, 42 unique fids, 54 unique stations, 26/26 hero pins, `min_px = 134 px`, 8 `2021_core` + 48 `2016_south_only`, 0 freshness/TimeLine violations, 0 orphan `.webp` files, 0 decoded detector flags.

### Wave-11 tile pipeline (source-checked order in `_evaluate_candidate`)

`harmonize_facade(rgb)` → `inpaint_bld01587_pole_stub(img)` → `enhance_facade_tile_wave11(img)` → `wave11_clean_plinth_foliage(img, wall.fid, wall.edge_index)` → `post_pixel_metrics(img)`.
The coupled horizontal double-flip yaw contract in `raycast_wall` remains untouched (3 verbatim yaw lines + AST checks 4/4; `WALL_RAYCAST_WINDOW_OVERRIDES` is applied only to the `(s, y)` grid prelude above those lines).

- **`inpaint_bld01587_pole_stub`** (W11): removes the baked brown pole sliver from upright rows 0–63 of the `bld_01587:1` upper blue fascia band while masking the glyph boxes `phone_62785548`, `phone_6212739`, `luoyang_bearing` (`prot_mod` / `prot_skip`) — 98.73 % decoded pole-stub reduction, 0 glyph writes, 0 clipping, 0 halo.
- **`enhance_facade_tile_wave11`** (W13): luminance-only 2-pass bilateral 8×8 de-ringing + multi-scale micro-contrast/adaptive USM with soft coring, per-pixel caps, local activity gate, sky/highlight/shadow guards and 5×5 local-extrema halo clamp; chroma ratios preserved.
- **`wave11_clean_plinth_foliage`** (W12): re-tones only exact `_foliage_v2_masks` foliage pixels inside `WAVE11_PLINTH_CLEAN_SPECS` clean rects (`bld_01591:3`, `bld_01645:0`, `bld_00534:2`, `bld_01323:3`, …) to warm neutral stone grey at identical luminance; protected signage rows stay bit-identical.

### Decoded `qaStats` before → after (Wave 10 → Wave 11)

| metric | Wave 10 | Wave 11 |
|---|---:|---:|
| `sharp` min / mean / median / max | 27.544 / 54.7733 / 52.781 / 89.046 | **36.656 / 65.1502 / 61.540 / 103.606** |
| `foliage_v2` min / mean / median / max | 0.0038 / 0.0515 / 0.0402 / 0.1445 | **0.0040 / 0.0418 / 0.0353 / 0.1116** |
| decoded max dark / max sky | 0.2999 / 0.2445 | 0.3025 / 0.2377 |
| 3-atlas WebP total bytes | 2,039,374 | 2,718,932 |

- `sharp` mean +18.94 % (`54.7733 → 65.1502`, gate ≥ 64.0); global max decoded `foliage_v2 = 0.1116` (`<= 0.130` gate, down from `0.1445`); global max `occlusionPct = 11.16`.
- `bld_01587:1`: `sharp = 54.355` (up from `42.642`), `foliage_v2 = 0.0360`, `occlusionPct = 3.60`, `dark = 0.2744`, `sky = 0.0339`, score `0.810`, 0 flags.
- `bld_01591:3`: `sharp = 63.479` (up from `52.742`), `foliage_v2 = 0.0151` (down from `0.1445`; `<= 0.05` gate), `occlusionPct = 1.51`, `dark = 0.2766`, `sky = 0.0141`, score `0.905`, 0 flags.
- `bld_01645:0`: `sharp = 66.034`, `foliage_v2 = 0.0791`, `occlusionPct = 7.91`, `dark = 0.2362`, `sky = 0.0252`, score `0.904`, 0 flags.
- `occlusionPct == round(foliage_v2 * 100, 2)` on 56/56 entries (0 violations); 0 decoded tile QA gate failures; 0 detector flags; all 56 entries carry explicit `qaStats.foliage_v2` (== `qaStats.foliage`, matches decoded recompute within 1e-3) and `qaStats.occlusionPct` alongside the 5 legacy keys.

### `src/materials/facadeAtlasLoader.ts` Wave-11 tactile relief & anisotropy

- As each atlas WebP finishes decoding, `synthesizeAtlasRelief` → `buildAtlasReliefMaps` creates per-atlas linear **`bumpMap`** (`1024²` `THREE.DataTexture`: Rec.709 luminance + 3×3 Sobel gradient + high-pass detail, `bumpScale = ATLAS_BUMP_SCALE = 0.35`) and **`roughnessMap`** (`512²` `THREE.DataTexture`: physically-motivated material mask, glass/signboards `0.22–0.42`, masonry/plaster `0.78–0.94`, scalar `material.roughness = 1`), attached via `material.bumpMap` / `material.roughnessMap`.
- `MAX_ATLAS_ANISOTROPY = 16`; `resolveAnisotropy(renderer)` requests `min(16, renderer max)` and applies `texture.anisotropy = anisotropy` to color, bump and roughness textures.
- Preserves `flipY = false` parity: `texture.flipY = false` on color/placeholder textures, `texture.flipY = flipY` on relief `DataTexture`s (linear `NoColorSpace`), matching manifest top-down V rects; the 1×1 `#c8c4bc` placeholder (`PLACEHOLDER_ATLAS_COLOR`, `createPlaceholderAtlasTexture`) is only the pre-decode fallback and `texturesReady` resolves after every atlas WebP is decoded and its relief maps are built; exported interfaces (`RealFacadeEntry`, `RealFacadeAtlas`, `LoadRealFacadeAtlasOptions`, `realFacadeKey`, `loadRealFacadeAtlas`, `loadRealFacadeManifestFast`) are preserved.

### W9 `audit_ir_streetfront.py` diagnosis — `26/29 PASS` transparent upstream-blocked note

- `audit_ir_streetfront.py` reports **`26/29 PASS`** (`checks_total = 29`, `checks_passed = 26`, `checks_failed = 3`, `overall_pass = false`) with 3 **`UPSTREAM-BLOCKED`** failures:
  - `compiled_ir_reflects_overrides` — stale pre-override `public/data/yutai-ir.json.gz`: compiled IR predates `data/patches/overrides.geojson` (29/29 targets, 72/145 attribute mismatches; patch layer not yet baked into the compiled IR).
  - `building_height_samples_ir_consistency` — 5/75 height-sample roof hints reflect overrides not yet baked into compiled IR.
  - `building_height_samples_shopfront_vs_street_front_edges` — 2/75 samples (`bhs_0037` / `bld_00829` min edge-midpoint setback 14.51 m; `bhs_0041` / `bld_00238` 15.98 m) exceed compiler `STREET_FRONT_MAX_SETBACK_M = 14.0 m`.
- `checks_failed_upstream_blocked = 3`, **`audit_script_bug_or_stale_threshold = 0`**, `all_non_upstream_checks_pass = true`, and **`all_hard_invariants_pass = true`**; no check was weakened or faked.
- The W9 fix is strictly read-only for this QA scope: road coordinates & **`maxBridgeY = 1.5 m`** remain untouched (no compiler/IR re-bake performed outside the lock).

## Manifest conventions

```jsonc
{
  "version": 1,
  "atlasSize": 2048,
  "atlases": ["./assets/facades/facade-atlas-0.webp", ...],
  "entries": [{
    "fid": "bld_01591", "edgeIndex": 3,      // footprint[edgeIndex] -> [(edgeIndex+1) % n]
    "atlasIndex": 2,
    "u0": 0.562988, "v0": 0.143555, "u1": 0.903809, "v1": 0.270508, // v0 = TOP, v1 = BOTTOM
    "widthM": 15.87, "heightM": 5.9,         // wall size in metres (s along A->B, y 0..H)
    "stationId": "09016300011604121221026315H",
    "stationSid": "09016300011604121221026315H",       // alias of stationId
    "captureDate": "20160412", "capture_date": "20160412", // aliases, YYYYMMDD
    "score": 0.905,
    "facingDeg": 177.1, "distanceM": 17.0, "road": "鱼新一路",
    "corridor": "yuxin1_2016",
    "isStreetFront": true,
    "pxPerM": 43.98,                          // tiered pixels per metre
    "freshnessZone": "2016_south_only",       // "2021_core" vs "2016_south_only"
    "qaStats": {"sharp": 63.479, "dark": 0.2766, "sky": 0.0141, "foliage": 0.0151, "aspectError": 0.0019},
    "pixels": [1153, 294, 1851, 554]          // inner pixel rect in atlas
  }]
}
```

* `u` increases from edge endpoint `A = footprint[edgeIndex]` to
  `B = footprint[(edgeIndex+1) % footprint.length]`; `v` increases downward
  from the top of the wall (`y = heightM`) to the ground (`y = 0`). Mapping the
  quad `A→B` with `u0→u1` therefore reproduces the wall with correct geometry
  (do not mirror `u`).
* `v0/v1` are measured from the **top** of the atlas image. For WebGL
  textures with `flipY = true`, use `1 - v1 .. 1 - v0`
  (`src/materials/facadeAtlasLoader.ts` loads with `flipY = false` and uses
  the rects directly).
* **Double-flip yaw contract**: atlas tiles are intentionally stored
  viewer-mirrored; `src/world/buildingBuilder.ts::appendRealFacadeWall` swaps
  `u0 ↔ u1` on ring reversal to restore true left→right reading order. Do not
  change the `raycast_wall` horizontal yaw sign or the builder UV swap alone.
* Atlas lookup rect = inner rect; the surrounding 4 px edge-bleed gutter is
  outside the UV rect so mipmaps never bleed between facades.
* `widthM`/`heightM` are the IR wall dimensions the texture was projected
  for. Entries cover a wall edge from the ground (`y=0`) to `heightM`.
* `road` for 湖陵二路 is disambiguated: `湖陵二路(北段)` (2021-07) vs
  `湖陵二路(南段)` (2016-03/04); `freshnessZone` gives the same epoch split.
  `corridor` is the **station capture bucket**, NOT the IR street name (it may
  differ from `road`; QA-8 P2-6b).

## Coordinate / orientation calibration

* `bearing = Heading - 90° + image_yaw` with `image_yaw = 0` at the equirect
  centre and `+yaw` to the right.
* Camera height: `DeviceHeight` (2.32 m).

### Residual alignment check vs compiled road centerlines

From `alignment-report.json` (local metres, `+x=East, +z=South`; expanded
alignment windows: `湖陵二路` family `z ∈ [-1168, 1150]`, `鱼新一路`
`x ∈ [-650, 980]`):

| road | stations | median residual (dx, dz) | median distance | p90 |
|---|---|---|---|---|
| 鱼新一路 | 121 | (−0.06, −0.65) m | 1.34 m | 2.43 m |
| 湖陵二路 (corridor) | 317 | (+8.82, −0.67) m | 9.45 m | 18.55 m |

湖陵二路 by capture year: 2016 (n=176) median dx = +6.14 m; 2021 (n=141)
median dx = +10.04 m. The corridor residual is **not** a GCJ/BD datum error:
鱼新一路 (same transform, same corridor) matches the compiled centerline to
~1 m, while the 湖陵二路 / 孝贤大道 stations sit consistently east of the
compiled OSM centerline. An A/B test (shift station by −12 m and re-project
the same walls) showed the unshifted station fills the shop row 1:1 with the
real building, while the shifted one slides/zooms off it — so **no offset
correction is applied**; the residual is logged only.

### Capture freshness (newest capture always wins)

* Stations come from the citywide freshness audit's latest-per-spot list
  (`/tmp/yutai-sv-freshness/latest_yutai_stations.json`) plus cached 2021-07
  sdata-cache captures; every spot is already its newest capture
  (2021-07-05/06, 2019-08, or 2016-03/04). `newest_timeline_target` resolves
  the maximum `sdata.TimeLine` capture (`(YYYYMM, ID)`), and the build reports
  `timeline_violations = 0`.
* Priority 1 corridor pools (孝贤大道 + 湖陵二路北段, 建设路, 建设路东延,
  观鱼大街, 湖凌三路) are restricted to **2021-07 captures only** (334 of 508
  selected stations; the candidate pool holds 849 fresh 2021-07 + 423 legacy
  stations).
* For every wall, candidates are grouped strictly fresh-first (`202107+`
  before any older epoch, then date desc). Any wall with a `2021-07+`
  candidate has all older (`< 202107`) candidates pruned (22 pruned); walls
  without one are cross-checked against the full citywide 572-station 2021-07
  pool (≤ 75 m, `dot > 0.30`, clear midpoint LOS) and legacy 2016 assignment
  is forbidden when a fresh station is visible. The build verifies
  `strict_freshness_violations = 0` **and**
  `legacy_fallbacks_after_2021_reject = 0` in `verify_outputs`.
* Capture-date distribution of **baked facades (current build, 56 packed /
  56 accepted after decoded-QA repair)**:

| capture epoch | packed facades | accepted facades |
|---|---|---|
| 2021-07 (8) | 20210705: 7 · 20210706: 1 | 20210705: 7 · 20210706: 1 |
| 2016-04 (20) | 20160405: 3 · 20160412: 17 | 20160405: 3 · 20160412: 17 |
| 2016-03 (28) | 20160329: 28 | 20160329: 28 |

* Packed by corridor: `guanyu_2021` 1, `jianshe_2021` 3, `huling3_2021` 1,
  `spine_2021` 3, `fresh_pool_2021` 0 (subtotal **8 fresh 2021-07**),
  `huling2_south_2016` 31, `yuxin1_2016` 16, `extra_cached_2016` 1
  (subtotal **48 legacy 2016**) — covering 观鱼大街, 建设路, 孝贤大道 +
  湖陵二路北段, 湖凌三路, 湖陵二路南段 and 鱼新一路. 44 of the 56 packed
  facades are flagged `isStreetFront`; 15 are W1 hero-key walls. The manifest
  covers 42 unique building fids and 54 unique stations; `freshnessZone`
  splits **8 `2021_core` / 48 `2016_south_only`**; unique roads include
  鱼新一路 8, 湖陵二路(南段) 23, 湖陵二路(北段) 3, 湖陵三路 1, 古亭老街 4,
  湖陵一路 3, 文昌路 1, 鱼新二路 0, 西支河南路 0, 西支河左路 0, 观鱼大道 0,
  宓子贱路 0 (13 walls have no road name). Here `road` is the IR street name
  while `corridor` is the station capture bucket (QA-8 P2-6b).
* Note on fresh 2021-07 count (8): all 8 accepted fresh 2021-07 facades are packed (0 dropped by packing), and no legacy 2016 wall is ever substituted
  while a 2021-07 candidate exists (`strict_freshness_violations = 0`,
  `legacy_fallbacks_after_2021_reject = 0`). The Wave-6 W9 + Manager audit
  removed 81 packed weak/occluder/non-facade walls from the 137-tile Wave-5
  set (56 of W9's 57 bans excluding rescued `bld_01605:0` + 25 Manager
  visual-audit wall bans) and banned 12 station views with 26 active pins,
  leaving 56 spotless packed walls (44 street-front, 12 secondary) across 3
  atlas pages; the calibrated Wave-6 detectors add `foreground_utility_pole`
  2 and `parked_vehicle_base` 1 candidate rejections plus `w6_street_score`
  43, alongside the strict gates (`raw_foliage` 580, `raw_sharp` 216,
  `raw_view` 229, `raw_sky` 147, `raw_dark` 90, `score` 288, `raw_score`
  118, `raw_lum` 73, `ns_dims` 56, `nsharp` 16, `foliage` 10,
  `blank_truck_hoarding` 10, `tarp_canopy` 3, `partial_tarp_canopy` 4,
  `partial_vehicle_occlusion` 2, `rubble_debris` 1, etc.), the
  `MAX_FOLIAGE_FRAC` / `POST_MAX_FOLIAGE` / `DEC_MAX_FOLIAGE = 0.20` ceilings
  (`< 0.130` max decoded across all 56 kept tiles), the score gates
  (0.78 global / 0.88 unrouted legacy street-front), and the unchanged nsharp
  floors (post 21.0 / decoded 20.5).
* 2021-07 is the newest Baidu Panorama imagery anywhere in Yutai; 鱼新一路 and
  湖陵二路南段 / 西支河桥南 only have 2016-03/2016-04 imagery.
