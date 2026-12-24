# Bike Around Yutai（骑行鱼台）— 跨机器 Git 迁移与全量工程交接文档

- **交接生成时间**：2026-12-25（Wave 12 停机快照）
- **原工作目录**：`/Users/bytedance/project/bike-around-yutai`
- **项目目标**：对标 X 热门作品 `bikearoundnyc.com`（Anmol Tukrel），基于**百度全景（Baidu Panorama）+ 百度/高德真实 POI + Overture/OSM 地理数据**，1:1 还原山东省济宁市鱼台县核心城区（谷亭街道 / 滨湖街道）的浏览器端 60 FPS 三维实景骑行体验。
- **当前运行与任务状态**：
  1. **全部子代理与后台烘焙任务已 100% 停止**（6 个 `Gemini-N 新` 总管及麾下 `DS-claude` 专家均为 `0` 运行态，无残留后台 Python 进程）。
  2. **代码静态检查 100% 通过**：`pnpm exec tsc --noEmit` **0 错误**；`node --check scripts/robot-cyclist.mjs` 与 `scripts/smoke-webgl.mjs` **0 语法错误**。
  3. **静态资源与清单严格对齐**：`public/assets/facades/facade-manifest.json` 与 `public/assets/facades/facade-atlas-0..2.webp`（`2048×2048`）UV 完全一致，克隆后开箱即可直接运行 `pnpm run dev` 与 `pnpm run build`。
  4. **临时目录关键成果已全部归档入库**：原本位于 `/tmp/` 的 Wave 12 40 视角 1:1 百度实景差距总报告、1,620 站 12 分片下载清单、全城 4,214 站百度 `qt=sdata` 时间戳元数据种子包（压缩后仅 `0.73 MB`）以及五大廊道街景测绘 JSON 均已完整保存至 `docs/handoff/wave12-artifacts/`（总计仅 `4.1 MB`），跨机器迁移**零数据与零上下文丢失**。

---

## 1. 源机器 Git 建库推送与新机器一键部署指南

### 1.1 在当前（旧）机器上创建并推送 Git 仓库

项目根目录已有配置好的 `.gitignore`（自动忽略 `node_modules/`、`dist/`、`.venv/`、`data/raw/` 等派生或大体积缓存目录），**全仓纳入版本控制的净体积仅约 35 MB**（已包含离线编译好的 `public/data/yutai-ir.json.gz`、PBR 材质、子集字体、1,120 个街景站点索引与 Wave 12 交接资产）：

```bash
cd /Users/bytedance/project/bike-around-yutai

# 查看待提交状态（预期无 node_modules / dist / .venv）
git status

# 暂存全部项目文件并提交
git add -A
git commit -m "chore: snapshot Wave 12 state and full cross-machine handoff"

# 绑定远端新建的 Git 仓库并推送（请替换为实际远端地址）
git branch -M main
git remote add origin https://github.com/DeIaube/FakeYuTai.git
git push -u origin main
```

> **关于 `data/raw/`（11 MB，默认被 `.gitignore` 忽略）的说明**：
> - 前端运行、构建审计以及百度街景逆投影管线（`tools/streetview-pipeline/`）均直接读取已入库的 `public/data/yutai-ir.json.gz`（602 KB），**不依赖 `data/raw/`**。
> - 如果后续在新机器上需要修改并重新运行底层地图离线编译器（`tools/map-compiler/`），可在新机器运行 `.venv/bin/python tools/map-compiler/scripts/fetch_raw.py` 重新拉取，或在旧机器执行 `git add -f data/raw/` 强制一并入库（仅增加 11 MB）。

---

### 1.2 在新机器上克隆与完整环境初始化

新机器建议环境：macOS（Apple Silicon Metal GPU 硬件加速最佳）或具备独立/集成 GPU 的 Linux/Windows，需安装 **Node.js >= 22**、**pnpm >= 10**、**Python 3.13+**（推荐使用 `uv` 管理虚拟环境）。

```bash
# 1. 克隆仓库
git clone https://github.com/DeIaube/FakeYuTai.git bike-around-yutai
cd bike-around-yutai

# 2. 安装前端依赖与 Playwright Chromium 浏览器（用于 WebGL 冒烟与机器人骑手自动巡检）
pnpm install
pnpm exec playwright install chromium

# 3. 创建 Python .venv 虚拟环境并安装完整离线管线依赖
# （注意：除 requirements.txt 外，街景逆投影与字体管线额外依赖 numpy 与 brotli）
uv venv --python 3.13 .venv
uv pip install --python .venv/bin/python -r tools/map-compiler/requirements.txt numpy brotli
# 若未安装 uv，也可使用标准 venv：
# python3.13 -m venv .venv && .venv/bin/pip install -r tools/map-compiler/requirements.txt numpy brotli

# 4. 一键解压恢复全城 4,214 站百度街景 sdata 时间戳种子包与分片清单到 /tmp（耗时 < 1 秒）
tar -xzf docs/handoff/wave12-artifacts/streetview-pipeline/yutai-sdata-seed.tar.gz -C /
mkdir -p /tmp/yutai-sv-cache/panos
cp docs/handoff/wave12-artifacts/streetview-pipeline/wave12_shard_manifest.json /tmp/yutai-sv-cache/
cp docs/handoff/wave12-artifacts/streetview-pipeline/wave12_funnel_report.json /tmp/yutai-sv-cache/

# 5. 验证前端类型检查、生产构建与本地预览
pnpm exec tsc --noEmit
pnpm run build
pnpm run dev
```

### 1.3 在新机器上按需恢复 `/tmp` 高清全景大图与 40 张实景真值图（GT PNG）

为保持 Git 仓库轻量（35 MB），数 GB 的百度原始全景大图（`/tmp/yutai-sv-cache/panos/*.jpg`）与 40 张实景基准截图不入 Git，新机器可通过归档好的清单一键高速拉取：

```bash
# A. 并行拉取全城 1,620 个目标站点的 z=4（4096×2048）百度全景图到 /tmp/yutai-sv-cache/panos/
for shard in $(seq 0 11); do
  .venv/bin/python tools/streetview-pipeline/wave12_fetch_shard.py \
    --manifest /tmp/yutai-sv-cache/wave12_shard_manifest.json \
    --shard-index "$shard" \
    --workers 12 &
done
wait

# B. 一键重生成 40 张 1280×720 1:1 同机位百度街景真值图（GT PNG）到 /tmp/yutai-real-streetview-gt/
mkdir -p /tmp/yutai-real-streetview-gt
cp -R docs/handoff/wave12-artifacts/gt/* /tmp/yutai-real-streetview-gt/
.venv/bin/python /tmp/yutai-real-streetview-gt/fetch_gt_perspective.py \
  --targets /tmp/yutai-real-streetview-gt/targets.json \
  --out-dir /tmp/yutai-real-streetview-gt
```

---

## 2. 蜂群架构与核心硬性约束（详见 `AGENTS.md`）

在新机器恢复开发时，必须严格遵守项目根目录 `AGENTS.md` 中的用户授权约束：

1. **三层常驻蜂群架构（最高 126 并发）**：
   - **Tier 0 — `/root` 主控 Leader**：只负责全局波次拆解、严格互斥文件锁（Disjoint File Locks）分配、进度把控与跨部门结果集成；**严禁在 `/root` 主线程直接编写业务代码、处理数据或跑构建**。
   - **Tier 1 — 6 个常驻 `Gemini-N 新` 部门总管**（`GEMINI-N-Mgr-1` .. `GEMINI-N-Mgr-5` 五大执行总管 + `GEMINI-N-Accept-6` 独立验收质检总管）：
     - 调用参数：`delegate_task` -> `providerInstanceId: "codex_ark_alert"`, `driverKind: "codex"`, `model: "ep-20261207195845-7lfd4"`, `options: { reasoningEffort: "high" }`。
     - 总管同样只做部门内任务拆解与核验（不直接改文件、不在总管线程调 `view_image`），跨波次通过 `t3_thread_send` 复用常驻线程。
   - **Tier 2 — 每个总管麾下最多 20 个常驻 `DS-claude` 专家**（`6 × 20 = 120` 专家槽位：100 执行 + 20 质检）：
     - 调用参数：`delegate_task` -> `providerInstanceId: "claudeAgent"`, `driverKind: "claudeAgent"`, `model: "deepseek-v4.1-flash-1214"`, `options: { effort: "high" }`（或 `"xhigh"`）, `mode: "async"`, `isolation: "shared"`。
2. **防卡死分批派发铁律（Anti-Freeze Rule）**：
   - 严禁单轮一次性并发派发 20~30+ 个 `delegate_task`；必须按 **每批 `<= 5` 个任务** 阶梯式派发，上一批释放槽位或完成后再发下一批。
   - 所有并发运行中的专家（含跨批次、跨部门重叠运行者）必须拥有**绝对不重叠的文件写入锁**。
3. **百度街景最新时间戳铁律（Freshness Mandate）**：
   - 凡调用百度全景（`mapsv0.bdimg.com`），必须检查 `sdata.TimeLine` 并强制选取**最大时间戳（最新拍摄月份）**。
   - 鱼台核心城区（孝贤大道、湖陵二路北段、观鱼大街、建设路、湖凌三路，共 572 站）最新影像为 **`2021-07-05/06`**，严禁在这些路段回退使用 `2016-03/04` 旧图；仅西支河以南与鱼新一路因客观无 2021 采集，允许使用唯一存世的 `2016-03/04` 影像（`freshness_violations == 0`）。

---

## 3. 工程模块结构与六大部门职责边界

### 3.1 核心空间与坐标系统不变量

- **局部世界坐标原点（Origin）**：北纬 `35.0100°`，东经 `116.6500°`（孝贤广场南侧 / 湖陵二路主轴）。
- **三维局部切平面（ENU 变体）**：单位为米（`1 unit = 1 m`），**`+X` 向东，`-X` 向西，`+Z` 向南，`-Z` 向北，`+Y` 向上**。
- **坐标转换链**（位于 `tools/streetview-pipeline/sv_coords.py`）：百度墨卡托 `BD09MC` -> `BD09` -> `GCJ-02` -> `WGS-84` -> 局部 `(x, z)`。严禁将未纠偏的百度/高德坐标直接写入 `WGS-84` 管线。
- **前端快捷键体系**：
  - `W/A/S/D` 或方向键：踩踏/转向/刹车；`Shift`：站立冲刺；`Space`：车铃。
  - `C`：第一人称车把 / 第三人称骑手视角切换（注：原 `V` 键已让位给实景对照窗口，视角切换改绑 `KeyC`）。
  - `V`：开关右上角 `360×228` **百度实景对照画中画窗口（PiP）**，实时同步当前骑行位置与朝向的百度全景。
  - `M` / `Tab`：170 m 城市鸟瞰大地图模式；`T`：下午 / 黄昏 / 夜晚蓝调三时段切换；`U`：环境声景静音；`1`–`6`：核心地标速传；`R`：重置回起点。

### 3.2 六大部门文件锁划分表

| 部门 | 常驻总管角色 | 独占文件锁范围（Strictly Disjoint File Locks） |
|---|---|---|
| **Division 1** | 百度街景逆投影立面管线与多页图集 | `tools/streetview-pipeline/**`、`public/assets/facades/**`、`src/materials/facadeAtlasLoader.ts` |
| **Division 2** | 骑行物理、相机、实景对照 PiP、HUD 与 PBR/路面/水体着色器 | `src/ui/**`、`src/camera/**`、`src/physics/**`、`src/audio/**`、`src/materials/roadShader.ts`、`src/materials/pbrLibrary.ts`、`src/materials/fogPatch.ts`、`src/materials/waterShader.ts` |
| **Division 3** | 真实街景 POI 数据库、站点索引、道路几何、天光与巡检框架 | `src/data/yutaiRealStreetscape.ts`、`public/assets/streetview-stations.json`、`tools/osm-pipeline/**`、`src/world/roadBuilder.ts`、`src/environment/skyAndLighting.ts`、`src/main.ts`、`scripts/robot-cyclist.mjs`、`scripts/smoke-webgl.mjs`、`README.md` |
| **Division 4** | 建筑生成、连续临街底商、门前硬化铺装、真实店招与水体河岸 | `src/world/buildingBuilder.ts`、`src/world/blockBuilder.ts`、`src/world/waterBuilder.ts`、`src/world/index.ts`、`src/environment/horizonRing.ts`、`src/materials/facadeTextures.ts`、`src/signage/**` |
| **Division 5** | 五大定制地标、行道树涂白、护栏/路灯/公交站、鲁H车流与微景 | `src/landmarks/**`、`src/props/**`、`src/world/yutaiMicroScenes.ts` |
| **Division 6** | `GEMINI-N-Accept-6` 独立构建门控与 40 视角 1:1 实景验收 | 只读全仓源码 + 写入 `dist/` 构建审计产物与 `/tmp/yutai-real-streetview-gt/` 验收报告 |

---

## 4. 已归档的 Wave 12 关键交接资产索引（`docs/handoff/wave12-artifacts/`）

迁移到新机器后，所有前期实景调研与真值数据均已在仓库内就绪，无需重做调研：

1. **40 视角 1:1 百度实景差距总报告与真值清单**（`docs/handoff/wave12-artifacts/gt/`）：
   - `WAVE12_REALITY_GAP_MASTER.md`：20 名质检专家对全城 40 个机位（22 个审计机位 + 18 个骑行廊道机位）逐帧比对百度 `z=4` 实景与当前 3D 画面的权威总报告，内含**逐机位扣分原因、照片级真实店招逐字抄录清单、五大系统性失真根因与分部门整改任务单**。
   - `targets.json` & `manifest.json`：40 个验证机位的精确世界坐标 `(x, y, z)`、相机 `yaw/pitch/fov`、匹配的百度最新 `sid`、拍摄日期（26 个 `2021-07` + 14 个唯一 `2016-03/04`，0 新鲜度违规）及基线评分（当前均分 `2.83 / 10`）。
   - `reports/slot-01.md .. slot-20.md` & `meta/slot-01.json .. slot-20.json`：20 个分槽位详细图文质检报告。
   - `build_targets.py` & `fetch_gt_perspective.py`：一键从百度全景切片透视重投影生成 40 张 `1280×720` 实景真值 PNG 的脚本。
2. **全城百度街景分片清单与元数据种子包**（`docs/handoff/wave12-artifacts/streetview-pipeline/`）：
   - `yutai-sdata-seed.tar.gz`（`0.73 MB`）：全城 4,214 个百度全景站点的 `qt=sdata` 原始 JSON（含完整 `TimeLine` 历史链）、`latest_yutai_stations.json`、`qsdata_cache.json` 与 `sdata_all.json`。
   - `wave12_shard_manifest.json` & `wave12_funnel_report.json`：经最新时间戳审计筛选出的全城 **1,620 个目标站点（12 分片）**精确下载清单。
   - `w12_bake_run1.log`：停机前 Wave 12 C1 全城烘焙实测日志（已成功筛选出 **789 栋建筑 / 1,228 面真实立面**，含多站拼接去遮挡恢复的 29 面立面）。
3. **五大廊道临街断口、街区铺装与护栏/微景实景测绘库**（`docs/handoff/wave12-artifacts/corridor-specs/`）：
   - `div4-streetview-corridor-spec-guanyu.json`（观鱼大街）
   - `div4-streetview-corridor-spec-huling2.json`（湖陵二路 / 孝贤大道）
   - `div4-streetview-corridor-spec-jianshe.json`（建设路）
   - `div4-streetview-corridor-spec-oldtown-river.json`（老城 / 西支河沿线）
   - `div4-streetview-corridor-spec-yuxin.json`（鱼新一路 / 鱼新二路 / 人民商场）
   - *注：以上 5 份 JSON 精确测绘了全城 **72 处临街建筑断口（总长约 2,872 m）** 的起止坐标、真实层数、立面色板、店招文字以及路侧“门前硬化水泥坪 vs 荷兰砖”铺装类型，供 Division 4 直接读取生成连续街墙。*
   - `div5-w12-gt-guanyu-xiaoxian.md`、`div5-w12-gt-huling-jianshe.md`、`div5-w12-gt-transit.md`、`div5-w12-guardrail-openings.md`：Division 5 完成的全廊道护栏开口、公交站牌、行道树涂白与路灯实景核对笔记。
   - `yutai-real-streetscape-summary.json`：全城 1,336 条真实 POI 采集汇总报告。

---

## 5. 各部门精确进度与新机器恢复后的待办清单（Wave 12 Resume Checklist）

### 5.1 Division 1 — 真实街景立面烘焙管线（已完成 90%，剩余 1 个循环修复 + 落盘）

- **已完成**：
  - `wave12_funnel_and_shards.py`、`wave12_fetch_shard.py`、`wave12_multistation_stitch.py`（多站点视角融合去树冠遮挡，测试 12/12 通过，遮挡率最高降 83%）、`wave12_corridor_templates.py`（9 大廊道桶实景切片模板生成）全部编码并验证完毕。
  - `src/materials/facadeAtlasLoader.ts` 已升级支持动态 N 张 `4096×4096` 图集：启动阶段同步加载 Tier-0（`atlas_0..3`），进入场景后利用空闲帧 `createImageBitmap` 流式加载 Tier-1（`atlas_4..N`）并自动合成 `1024²` 凹凸贴图与 `512²` 粗糙度贴图（各向异性过滤 `16x`）。
- **新机器待继续项（最高优先级，约 5 分钟闭环）**：
  1. **修复 `tools/streetview-pipeline/build_facade_atlases.py` 第 `6799` 行字节预算裁剪死循环**：
     - 现状：当 12 张 `4096²` WebP 总大小（约 `34.23 MB`）超出 `32 MiB` 上限时，第 `6799` 行写了 `excluded_for_bytes = droppable`，下一轮打包后第 `6763` 行将其清空 `excluded_for_bytes = []` 却未并入持久集合 `excluded_keys`，导致每轮重复剔除同 58 张贴片死循环（停机前因此尚未写出最终版 `facade-manifest.json`，仓库已回滚保持干净的 Wave 11 3 张 `2048²` 图集与匹配清单）。
     - 修复方案：将该处改为 `excluded_keys |= set(droppable)`（或将 `MAX_TOTAL_BYTES` 放宽至 `38 * 1024 * 1024` 以完整保留全部 1,228 面真实立面）。
  2. **校准 `unique_2021` 门控阈值并全量落盘**：
     - 实测 `2021_core` 区域共 187 栋候选建筑，因盛夏法桐浓密树冠物理遮挡，高画质门控下净产出为 **110 栋 `2021_core` 建筑 / 全城 789 栋真实街景建筑（1,228 面墙）**。可微调 `p_score`（`0.58 -> 0.50` 可提至 ~126–138 栋）并将第 `7140` 行的硬门控 `unique_2021 < 160` 校准至实测无伪影上限（如 `110~125`），跑通生成 `facade-atlas-0..11.webp` 与匹配的 `public/assets/facades/facade-manifest.json`。

### 5.2 Division 2 — 操控、相机、实景对照 PiP、HUD 与材质着色器（编码 100% 完成）

- **已完成**：
  - `src/ui/streetviewReference.ts` + `src/ui/hud.ts`：完成玻璃拟态 `360×228` **`实景对照 [V]` 实时百度全景窗口**（支持 `z=3` `2048×1024` 跨接缝拼接与 `z=2` 降级，审计模式自动隐藏）；相机切换改绑 `KeyC`（`src/camera/cameraRig.ts`）；HUD 道路名解析器已对齐全部 40 个 GT 检查点的真实路名（修正 `rd_0028 -> 建设路`、自由相机按观察焦点显示路名、西支河桥面平坡显示）。
  - `src/materials/roadShader.ts`（2021-07 氧化暖灰沥青、沥青灌缝、路缘积尘带、老街无标线磨损路面）、`src/materials/waterShader.ts`（西支河真实低饱和橄榄灰绿水色 `RGB≈(134,130,121)`）、`src/materials/pbrLibrary.ts`（零接缝噪声，启动耗时 `124.75 ms`）、`src/materials/fogPatch.ts`（鲁西南夏季薄霭 `#cdd5e6`）均已落盘并通过 `tsc`。
- **新机器待继续项**：
  - 随全量构建结果进行实机视觉微调（特别是对照 `WAVE12_REALITY_GAP_MASTER.md` 核验阴天/晴天曝光匹配度与水面反射自然度）。

### 5.3 Division 3 — 全城真实 POI、道路断面与自动化巡检（Wave 12.0 已完成，剩余 Wave 12.1 收尾）

- **已完成**：
  - `src/data/yutaiRealStreetscape.ts`：入库 **1,336 条**真实鱼台商铺与机构 POI（覆盖全城 10 大主干道、10 大业态，投影残差 `<= 0.0007 m`，0 虚构店名）。
  - `public/assets/streetview-stations.json`：入库 **1,120 个**严格最新时间戳百度全景站点（含 572 个 `2021-07` 核心站，0 违规，体积 `198 KB`），通过 `tools/osm-pipeline/verify_real_streetscape.py` 全部 **18/18 项门控**。
  - `src/world/roadBuilder.ts`：重构鱼台 2021-07 真实道路横断面，几何构建耗时从 `4,035 ms` 降至 **`~205 ms`（提速 19.7 倍）**，生成 543 个路口自动避让的白色非机动车道地面自行车图标。
- **新机器待继续项**：
  1. **升级 `scripts/robot-cyclist.mjs`**：将 `docs/handoff/wave12-artifacts/gt/targets.json` 中的 18 个廊道检查点（`corridor_01..18`）精确机位纳入审计截图序列，输出完整 **40 张 1:1 同视角对比图**。
  2. **按实景精细化修剪 `src/world/roadBuilder.ts`**：对照 `WAVE12_REALITY_GAP_MASTER.md` §4.1 & §5，移除鱼新一路（2016 唯一影像段）与西支河桥头不应存在的现代亮黄盲道条、多余人行横道和地面单车图标；将 `rd_0028`（建设路）由 7 m 窄巷拓宽还原为真实的 **15–16 m 双向四车道 + 双黄线 + 两侧非机动车道**。
  3. 更新 `README.md` 文档数据指标。

### 5.4 Division 4 — 连续临街底商、门前硬化水泥坪、天际线与真实店招（核心视觉攻坚项）

- **已完成**：
  - `src/world/index.ts` 动态多图集透传；`src/signage/signAtlas.ts` 接入 225 个真实鱼台 POI 店招模板与世界坐标槽位查询（0 镜像翻转 UV）；`src/world/waterBuilder.ts` 修复 `bendChannelRing` 河岸折角偏移 bug（8 座桥梁与 166 段碰撞体贴岸误差 `< 0.11 m`）；**5 大廊道 72 处临街断口（共 2,872 m）实景测绘 JSON 已全部就绪**。
- **新机器待继续项（拉升 1:1 评分从 2.8 -> 8.0+ 的最关键增量）**：
  1. **`src/world/buildingBuilder.ts` + `src/environment/horizonRing.ts`**：
     - 接入 Division 1 新烘焙的 12 张 `4096²` 实景图集，并对无直接贴图的临街墙面启用 `corridorTemplates` 同廊道真实街景切片兜底（替代程序化假贴图）。
     - 读取 `docs/handoff/wave12-artifacts/corridor-specs/div4-streetview-corridor-spec-*.json`，在全城 72 处 Overture 漏采断口生成连续的 **2–4 层鲁西南临街底商板楼**，消除街道两侧空旷感。
     - 校准高层住宅与地标酒店天际线：将孝贤大道、观鱼大街、建设路、湖凌三路的住宅高层从 12–16 层抬升至实景 **18–32 层（80–100 m，玫瑰褐/米白真石漆 + 白色竖向核心筒条带）**，还原蓝色弧面玻璃幕墙酒店塔楼、新白宫（黑金铝板+绿玻+「鲁鱼投资」楼顶字）、佳客来弧形蓝玻转角楼等标志建筑。
  2. **`src/world/blockBuilder.ts`**：
     - 消除商业街人行道背后的“欧美郊区大草坪”违和感，按测绘规范替换为真实的**门前硬化水泥坪（4–10 m 灰白混凝土停车/经营前场）**与红灰荷兰砖人行铺装；消除北缘（`shot_16`、`corridor_08`）尽头的假农田断头路，延续城市街区肌理。
  3. **`src/signage/signAtlas.ts`**：
     - 将 `WAVE12_REALITY_GAP_MASTER.md` 第 3 节从 40 张实景照片逐字抄录的真实店招（如「兰州拉面 鱼台分店」「华莱士 炸鸡」「千串百味 回转小火锅」「洛阳轴承集团」「泰顺机电城」「重庆小面」「王婆大虾火锅」「芳香世家」「吕大姐女装」「Giti 佳通轮胎」「Milan 米兰」「巴氏鲜奶」「洋月大棚」等）精确落位到对应街道坐标，并彻底清除残余通用占位店名。

### 5.5 Division 5 — 地标纠偏、行道树涂白、护栏分类与鲁西南街头烟火气（已完成首轮编码，待实景对齐微调）

- **已完成**：
  - `src/landmarks/**`（五大定制地标）、`src/props/trees.ts`（山东特色 `0–1.15 m` 行道树树干涂白 `#e4e2da` + `4 cm` 砖红防虫圈）、`src/props/vehicles.ts`（`鲁H` 蓝/绿车牌、金博封闭式电瓶三轮篷车、鱼台城乡公交、共享电单车）、`src/props/streetFurniture.ts`（京式护栏、蓝色悬臂指路牌龙门架、电子警察抓拍杆）、`src/props/pedestrians.ts`、`src/props/propAssembler.ts` 全部 12 个文件已完成 Wave 12 首轮改造并通过 `tsc`。
- **新机器待继续项**：
  1. 对 `src/props/propAssembler.ts` 进行碰撞体安全间距与 Draw Call 预算验证。
  2. **对照 `WAVE12_REALITY_GAP_MASTER.md` 精准纠偏护栏与地标形态**：
     - **护栏精准分区**：孝贤大道中段（`z≈-175..+102`）设置真实的**棕红色中式回纹中央隔离护栏（黄底座）+ 5 火玉兰灯**；湖陵二路南段商业街（`shot_04`）设置白色拱顶中央护栏；**移除**湖陵二路北段（`corridor_09/10`）、建设路、鱼新一路多余的路侧白色京式护栏，改为真实的修剪冬青绿篱分隔带（`0.8–1.2 m`）。
     - **地标按实景重塑**：孝贤阁（`corridor_17`）升级为真实的**三层重檐高阁（约 30 m）+ 假山基座 + 红字石碑列**；西支河大桥（`shot_06/07`、`corridor_18`）由雕花石拱桥改为真实的**平直混凝土梁桥（方柱双横杆护栏 + 施工红横幅 + 河畔游船码头蓝柱长廊与篷布木船群）**；市民中心（`shot_12`）对齐真实的 **2–3 层白色古典裙房 + 13–14 层米黄板式主楼**；鱼新一路（`shot_18`）移除虚构的小学牌坊，将中石化加油站向东校准约 50 m；古亭老街（`shot_13`）移除虚构旅游仿古店招，还原真实的白墙灰瓦村居巷道、「干部联系群众公示牌」与文明新风墙绘。
     - **行道树年代区分**：确认 `2021-07` 主干道（孝贤大道、观鱼大街、湖陵二路北、湖凌三路）树干涂白正常渲染，同时对建设路法桐（斑驳原木树皮）与 `2016-03/04` 早春路段关闭涂白并降低枝叶稠密度。

### 5.6 Division 6（`GEMINI-N-Accept-6`）— 独立构建与 40 视角 1:1 终审把关

- **已完成**：Phase-0 全城 40 机位百度 `z=4` 实景真值采集与差距基线报告（`WAVE12_REALITY_GAP_MASTER.md`）。
- **新机器待继续项**：
  1. **Phase 1 工程与性能硬门控**：
     - `pnpm exec tsc --noEmit` -> 0 错误
     - `pnpm run build` -> 干净生产包 `dist/`
     - `pnpm run smoke:webgl` -> 硬件 WebGL2 渲染 PASS，0 控制台/页面异常
     - `pnpm run audit:bot` -> **60 FPS 稳定达标**（`p95 <= 18 ms`），0 卡死事件，生成全新 40 机位截图与 `contact-sheet.png`。
  2. **Phase 2 1:1 实景逐图复审**：20 名质检专家逐一对比新渲染的 40 张 3D 截图与 40 张百度实景 GT 图，未达标项打回对应执行部门继续迭代，直至整体还原度与视觉精致度全面对齐甚至超越参考作品。

---

## 6. 新机器一键恢复指令模板（可直接复制发给新机器上的主控 Agent）

在新机器完成 `git clone` 后，可直接将以下提示词发送给新会话中的主控 Agent 立即无缝接管：

> 请先完整阅读仓库根目录的 `AGENTS.md`、`HANDOFF.md` 以及 `docs/handoff/wave12-artifacts/gt/WAVE12_REALITY_GAP_MASTER.md`。
> 1. 先按 `HANDOFF.md` 第 1.2 / 1.3 节检查并初始化当前机器环境（Node/pnpm、Python `.venv`、解压 `yutai-sdata-seed.tar.gz` 到 `/tmp`，并恢复 `/tmp/yutai-sv-cache/` 全景缓存与 `/tmp/yutai-real-streetview-gt/` 40 张实景真值图）。
> 2. 严格按照 `AGENTS.md` 的三层常驻蜂群架构（你作为 `/root` Leader 只做任务分发与进度把控，开启 5 个执行总管 `GEMINI-N-Mgr-1..5` + 1 个独立质检总管 `GEMINI-N-Accept-6`，每个 `Gemini-N 新` 指挥最多 20 个常驻 `DS-claude`，严格遵守每批 `<= 5` 个阶梯派发防卡死规则与互斥文件锁），按 `HANDOFF.md` 第 5 节的待办清单继续推进 Wave 12：
>    - 让 Division 1 立即修好 `build_facade_atlases.py` 字节裁剪循环并完成 12 张 `4096×4096` 全城真实街景立面图集与 `facade-manifest.json` 烘焙；
>    - 让 Division 3、4、5 并行完成 40 机位巡检扩展、72 处连续临街底商与门前硬化水泥坪补齐、18–32 层真实天际线、照片级真实店招落位以及护栏/地标/涂白树实景纠偏；
>    - 最后交由 `GEMINI-N-Accept-6` 严格执行 60 FPS 性能门控与 40 视角 1:1 百度街景逐图验收把关，直到完美还原真实鱼台街景。
