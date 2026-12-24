# 会话接管记录（777f1e95-9373-4104-a7e3-5b6ddff9f3c2）

- **来源环境**：`mac-m5`
- **原会话 ID**：`777f1e95-9373-4104-a7e3-5b6ddff9f3c2`
- **接管环境**：`Mac-M3`（工作目录：`/Users/bytedance/project/bike-around-yutai`）
- **接管日期**：2026-12-23

## 1. 参考项目拆解：`bikearoundnyc.com`（Anmol Tukrel）

来源推文：`https://x.com/anmoltukrel/status/2135147978532737435?s=46`（线上站点 `bikearoundnyc.com` / `bikenyc.netlify.app`）

### 多 Agent 协作方法论

1. **任务极细拆分（"tiny jobs work best"）**：按单一职责拆解为独立子系统（例如单独负责树木、验证 670 个单车桩、20+ 个独立街区/地标模块）。
2. **让 Agent 自己造自动化测试员**：编写“机器人骑手（robot cyclist）”满城自动骑行，发现卡点、穿模与碰撞异常并回流修复。
3. **专项性能小分队**：指派 2–3 个 Agent 聚焦单一指标（"make it faster"），将首屏加载等待从 48 秒压到 20 秒以内。

### 四层工程架构

1. **真实地理数据 + 自研紧凑列式二进制分块**
   - 融合 8 套公开地理数据：OSM、Overture Maps、NYC Open Data（路缘/高程/PLUTO/行道树）、纽约地标档案、USDA NAIP 航拍屋顶采样、USGS/NASA SRTM、MTA 地铁口、Lyft Citi Bike。
   - 94 个约 1 km² 分块（8×8 瓦片）总计约 13.8 MB（含路网与远景总共 < 19.3 MB），使用字节平面转置、ZigZag、差分编码 + `fflate` 压缩。
2. **程序化建筑拼装 + 局部地标精修**
   - 普通楼宇不存 3D 网格，只存底面轮廓、高度、层数、建造年份、用途、17 种纽约建筑风格原型、16 种材质、墙/顶 RGB 与位标志（防火梯/水塔/褐石台阶/脚手架等），在浏览器端按确定性随机种子实时拼装。
   - 叠加 20+ 个标志性街区/地标定制代码模块。
3. **开源 3D / 材质 / 动捕 / 音频资产复用**
   - `ambientCG` / `Poly Haven` PBR 贴图图集（AVIF）、CC-BY 3D 扫描模型经 `meshoptimizer` 减面重打包、MakeHuman/Anny + Style3D + `100STYLE` / `RoboMoCap` 动捕、Freesound 街头音效、Maya-1 + SNAC 合成语音。
4. **浏览器端性能工程**
   - Three.js 0.186.1 + `earcut` + `meshoptimizer` + `fflate` + Rolldown，优先 WebGPU 并自动回退 WebGL。
   - 仅加载骑手周围 420m 内 1–4 个分块，约 20 个 Web Worker 并行处理解包、剔除、建筑/树木/招牌/水体生成，首屏内嵌 CSS 动画过渡封面。

## 2. 鱼台县城试点可行性与数据基线

### 试点范围

- **初步区域**：鱼台县城核心区（谷亭街道 / 滨湖街道），先划 **2 km × 2 km** 核心骑行圈（以**孝贤广场 — 观鱼大街 — 湖陵路 — 惠河沿线**为轴）。
- 地形平坦、路网方正，MVP 阶段单包加载即可流畅运行。

### 已验证的 OSM 覆盖情况（Overpass API）

查询范围：北纬 `34.985°~35.035°`、东经 `116.615°~116.685°`（约 5.5 × 6.4 km）

- **道路线段**：498 条（主干道与基础街区骨架可用，含县政府、博物馆、图书馆、汽车站、人民商场、时代影城等基础 POI）。
- **建筑轮廓**：仅 392 栋（覆盖不足，必须补齐）。
- **水系与公园**：33 条。

### 数据补全与坐标系策略

- **建筑轮廓**：使用 **Overture Maps** 云端 Parquet，通过 DuckDB 按经纬度框直接拉取鱼台范围。
- **建筑高度**：结合 **CNBH-10m** 或 **3D-GloBFP** 赋估算高度，缺失项按占地面积和街区类型（老城底商 / 住宅小区 / 厂房）规则推导。
- **坐标系约束**：OSM 与 Overture 均为 **WGS-84**；若后续引入高德/腾讯/百度 POI，必须在离线脚本中先完成坐标纠偏转回 WGS-84。

## 3. “鲁西南县城味”视觉与地标规划

- **5–6 种县城建筑原型**：
  1. 临街 2–6 层底商板楼（一楼门头招牌、卷帘门、空调外机、防盗窗）
  2. 新建高层住宅小区（真石漆外墙 + 统一阳台）
  3. 公建大院（县政府、学校、医院的对称立面与围墙）
  4. 沿河护栏与公园绿化
  5. 配套街道元素（法桐/柳树、公交站台、三轮车、电动车）
- **本地高频中文店招业态**：龙虾馆、鱼台大米、羊肉汤/糁汤馆、超市、药房、五金建材、理发店、电动车行。
- **首批 3–5 个定制地标候选**：孝贤广场、惠河桥、鱼台县人民政府、龙虾广场。

## 4. 下一步执行计划

1. **阶段 1（当前待启动）**：编写数据抓取与清洗脚本，拉取鱼台 2 km × 2 km 核心区的 OSM 路网/水系 + Overture 建筑轮廓 + 高度估算，核验覆盖质量并产出规范化数据包。
2. **阶段 2**：初始化 Vite + Three.js 前端工程，渲染真实路网、惠河水系、白模建筑并实现第一人称自行车操控闭环。
3. **阶段 3**：拆分独立目录并行精修县城程序化立面/店招、街道与生态、核心地标、环境音效。
4. **阶段 4**：实现 Playwright 机器人骑手自动巡检与性能调优。

## 5. V2 进展与架构总结（2026-12-23）

> 阶段 1–4 已全部落地为 V1（真实地理离线编译 City IR、5 大手雕地标、物理骑行、HUD/小地图、Web Audio 声景、机器人骑手审计）。以下为 V2 增量。

### 5.1 真实百度街景逆投影立面管线（`tools/streetview-pipeline/`）

- **流程**：全城 4,214 站新鲜度审计 → 2,638 latest-per-spot 站点 → 6 条廊道 ~174 站（31 m 间距）→ `z=4` 32 瓦片拼接 4096×2048 等距柱状全景 → 立面候选（建筑边长 4.5–90 m、站点 ≤ 75 m、外法线点积 > 0.30、STRtree 遮挡检测、≥ 2/5 采样点可见）→ 逐像素反向投影（世界点 → θ/φ → `image_yaw = θ - (Heading - 90°)` → 等距柱坐标，numpy 双线性采样）→ 质量门控（天空/植被/绿色/暗部占比、亮度、Laplacian 清晰度、对比度、掠射角 ≥ 25°、score ≥ 0.55）→ 曝光与暖调调和 → 高度排序 shelf 装箱（4 px 出血边）。
- **严格最新 TimeLine 规则**：候选按捕获日期倒序尝试，跨投影 pass 回退；构建断言 `strict_freshness_violations == 0`。优先一区（孝贤大道 + 湖陵二路北段、建设路、观鱼大街、湖凌三路）仅限 `2021-07`。鱼新一路与湖陵二路南段 / 西支河桥南仅存 2016-03/04 影像。
- **产出**：**267 面立面 / 135 栋建筑**（135 面临街），**5 × 2048² WebP 图集**（~3.5 MB）+ `public/assets/facades/facade-manifest.json`。年代分布：`20210705` 115、`20210706` 22、`20160412` 85、`20160329` 45。廊道分布：`spine_2021` 20、`guanyu_2021` 24、`jianshe_2021` 44、`huling3_2021` 49、`huling2_south_2016` 54、`yuxin1_2016` 76。
- **运行时**：`src/materials/facadeAtlasLoader.ts` 加载图集与清单，按 `fid`/`edgeIndex` 绑定到 City IR 建筑边；HUD 显示 `实景立面 · N` 徽标（`setRealFacadeCount`）。原始全景仅缓存在 `/tmp/yutai-sv-cache/`，不入库。

### 5.2 三时段光影与选择性 HDR 辉光（`src/environment/`）

- `skyAndLighting.ts` 定义 `TIME_OF_DAY_PRESETS`：`afternoon`（245°/19°）、`golden`（250°/9°，17:45 日落）、`dusk`（258°/2.5°，19:30 蓝调时刻），统一驱动天空散射、太阳/月光、半球光、云、曝光、雾与水面反射参数。
- `postProcessing.ts`：`RenderPass → UnrealBloomPass → OutputPass`；辉光预设 afternoon `2.35/0.05/0.24`、golden `1.85/0.14/0.34`、dusk `0.90/0.44/0.52`。`main.ts` 的 `applyTimeOfDay()` 同步 `world.setDuskGlow()` / `horizon.setDuskGlow()` / `setStreetLampGlow()`（0 → 0.38 → 1.0）并刷新高度雾 uniform 与水面参数。
- 交互：`T` 键或 HUD 时段胶囊循环；`?nopost=1` 关闭后处理；`renderer.info.autoReset = false` 累计全 pass 的 Draw Call 统计。

### 5.3 170 m 航拍大地图（`src/camera/cameraRig.ts`）

- 新增 `aerial` 相机模式：`M` / `Tab` 切换，1.4 s 缓动飞升至骑手上方 **170 m** + 南向偏移 **115 m**（俯角 ~55.9°，FOV 54°）；拖拽旋转、滚轮缩放（80–320 m）；退出恢复先前模式。HUD `🗺 鸟瞰` 按钮与 `setAerialMode()` 同步。

### 5.4 活态县城系统

- `src/props/pedestrians.ts`：**140 名行人**（默认 140 / 上限 400），单 InstancedMesh 单 Draw Call；沿真实人行道 / 西支河河堤 / 孝贤广场 / 人民商场步行街路径漫步；步态全在顶点着色器（`aPhase` / `aStride` / `aFlags` + `uPedTime`）完成，深度材质同步注入。
- `src/world/yutaiMicroScenes.ts`：中石化易捷加油站、谷亭镇建设小学门楼、西支河南岸临水彩楼 + 5 处街角小景，合并 4 个 Draw Call。
- `src/props/vehicles.ts` + `propAssembler.ts`：电瓶车、三蹦子、老头乐、共享电单车（哈啰蓝 / 美团黄）、轿车、五菱微面；静态停放 + 动态车流，按车型各 1 个 InstancedMesh。
- 架空电线杆与下垂电缆合并 2 个 Draw Call；法桐 / 垂柳 / 白杨 / 绿篱使用程序化 CanvasTexture + `alphaTest 0.42` + `alphaToCoverage` 镂空贴图。
- 键盘：`U` 静音、`M`/`Tab` 航拍、`T` 时段、`1`–`6` 地标 + 中石化速传、`V` 视角、`R` 回起点。

### 5.5 视觉审计与性能基准（`scripts/robot-cyclist.mjs`）

- Phase A：`?bot=audit&dpr=1` 共 **22 张** 1280×720 截图（16 张核心 + 6 张 V2 特写 / 时段 / 170 m 航拍），PIL 合成 4×6 **2560×2160** `contact-sheet.png`；`audit-report.json` 记录 `realFacadeCount`、`timeOfDay`、`aerial` 钩子状态与逐张渲染统计。
- Phase B：`?bot=bench&dpr=1` 纯追踪自动巡航基准（400 m / 90 s 上限，不冲刺），输出 `bench-report.json`（FPS 分位、帧时间直方图、Draw Call / 三角面、卡死事件、异常列表）；目标 60 FPS（p95 ≤ 18 ms）、0 卡死、0 报错。强制 Apple Metal 硬件渲染（M3/Apple GPU）。

### 5.6 验收基线

`pnpm exec tsc --noEmit` → 0 错误；`pnpm run build` → 干净产物；`pnpm run smoke:webgl` → 硬件 WebGL2 PASS；`pnpm run audit:bot` → 22 张审计截图 + 60 FPS 巡航基准全部通过并人工检视 `contact-sheet.png`。

---

## 6. Wave 12 跨机器 Git 迁移交接（2026-12-25）

- 全部子代理与后台任务已安全停止，当前工作区 `pnpm exec tsc --noEmit` 零错误，`public/assets/facades/` 图集与清单已严格对齐。
- 完整的新机器环境初始化命令、百度街景 `/tmp` 缓存一键恢复流程、三层常驻蜂群架构（`1 Leader -> 6 Gemini-N 新 -> 120 DS-claude`）以及六大部门精确到文件行号的待续清单，请直接查阅仓库根目录主交接文档：[../HANDOFF.md](../HANDOFF.md)。
- Wave 12 归档数据包位于 `docs/handoff/wave12-artifacts/`：
  - `gt/`：40 视角 1:1 百度实景差距总报告（`WAVE12_REALITY_GAP_MASTER.md`）、40 点位坐标/时间戳真值清单（`targets.json` / `manifest.json`）及 20 份分槽位质检报告。
  - `streetview-pipeline/`：全城 4,214 站 `sdata` 时间戳种子压缩包（`yutai-sdata-seed.tar.gz`，0.73 MB）与 1,620 站 12 分片全景下载清单（`wave12_shard_manifest.json`）。
  - `corridor-specs/`：五大廊道 72 处临街断口（约 2,872 m）与街区硬化前场铺装实景测绘 JSON、护栏开口与微景核对笔记、全城 1,336 条真实 POI 汇总表。
