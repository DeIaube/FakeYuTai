# Bike Around Yutai（骑行鱼台）

受 [bikearoundnyc.com](https://bikearoundnyc.com) 启发的浏览器端 3D 骑行原型：在 WebGL 里骑行**山东济宁鱼台县城**。午后四点，单车沿**湖陵二路**向南，穿过**西支河**的风。

V2 在 V1 真实地理与 5 大核心地标的基础上，补齐了**百度全景逆投影实景立面**、**三时段光影氛围与选择性 HDR 辉光**、**170 m 航拍大地图**，以及**活态县城系统**（232 名 GPU 动画行人 [3 组 InstancedMesh]、17 处实景微场景、三蹦子 / 老头乐 / 共享电单车、架空电线、法桐 / 垂柳 / 绿篱）；地标速传同时扩展为 **6 处**（新增第 6 处 `鱼新一路 · 中石化` 街景走廊速传点）。

## 项目简介

- **地理范围**：鱼台县城（谷亭街道 / 滨湖街道）南北轴核心区，东西 **2.00 km** × 南北 **2.34 km**（经度 116.6360°–116.6580°E，纬度 34.9958°–35.0168°N），外加约 **4.9 km × 4.9 km** 的远景缓冲环（`config/region.toml` 为唯一范围配置）。
- **坐标系**：原点为孝贤广场中心（116.64484°E, 35.00568°N），Three.js 右手系 `+X = 东, +Y = 上, -Z = 北`。
- **主轴与水系**：主轴道路 **湖陵二路**，主水系 **西支河**（水面高程 -1.80 m，河床 -3.20 m）。
- **1.14 km 垂直切片**（`getSliceRoute()` 实测折线长 **1,192.6 m ≈ 1.19 km**）：孝贤广场 → 湖陵二路 → 西支河主桥 → 鱼新一路口 → 人民商场 / 飞跃时代广场。

## 核心特性

### 真实百度街景逆投影立面管线（V2）

由 `tools/streetview-pipeline/` 离线烘焙：从百度全景（`mapsv0.bdimg.com`）拉取 `z=4` 瓦片拼接 4096×2048 等距柱状全景，按建筑轮廓外法线与相机位置逐面推断可见墙体，对每个立面像素做**反向投影采样**（世界点 → 全景 θ/φ → 双线性采样），并经过质量门控（天空 / 植被 / 暗部占比、清晰度、对比度、掠射角、评分）与曝光色彩调和后装箱。

- **产出**：`public/assets/facades/facade-atlas-0..2.webp`（**3 张 2048×2048 WebP（q85）图集**，单片瓦片数 `[22, 21, 13]`，文件大小 `755,240` + `913,400` + `370,734` = **2,039,374 字节 ≈ 1.945 MiB / 2.04 MB**，0 孤立 `.webp` 文件）+ `facade-manifest.json`（45,591 字节 ≈ **44.5 KiB / 45.6 KB**），共 **56 条真实鱼台建筑立面**（`56 / 56 = 100.0%` 在 `src/world/buildingBuilder.ts` 全部绑定为真实 3D 墙边，`unpacked_accepted = 0`、`packed_dropped = 0`），覆盖 **42 栋建筑**（`fid`）、**54 个百度街景采集站点**（`station`），其中 **44** 面为临街门脸（`isStreetFront: true`）、**12** 面为次要 / 非临街侧墙，含 **16 面英雄机位保护立面**（`protected_hero_walls_present_clean = 16/16`）；运行时由 `src/materials/facadeAtlasLoader.ts` 绑定到 City IR 的建筑边。
- **严格质量下限（Wave 10 严选）**：管线门控下限 `FACADE_MIN_PX = 96`（`build_facade_atlases.py`）与 `W6_MIN_PX = 130`（`verify_wave1_division.py`）；实际入库 56 片像素最短边 **`min_px = 134 px`**（宽 134–864 px、高 165–720 px），像素密度 **≥ 20.19 px/m**（`pxPerM` 20.19–44.03 px/m，中位约 28 px/m），全局最低分 `min score = 0.799`（`0.799–0.979`），归一化锐度 `min nsharp = 27.54`，植被占比上限 `max foliage_v2 = 0.1445`（14.45%，≥20% 遮挡瓦片 0 片），天空占比上限 `max sky = 0.2445`；**100% 非镜像店招**（0 缺陷残片），Wave 10 离线认证 `tools/streetview-pipeline/verify_wave1_division.py` **83/83 硬门禁 PASS**。
- **严格最新 TimeLine 选片规则**：所有候选站点先按 `TimeLine` / 捕获日期**新者优先**排序后逐面尝试，构建校验 `strict_freshness_violations == 0`——只要同一墙面还有未尝试的 `2021-07` 候选，就绝不会回落到 2016 年立面。优先一区（孝贤大道 + 湖陵二路北段、建设路、观鱼大街、湖凌三路）仅允许使用 `2021-07` 全景。
- **捕获年代分布**：`2021-07` 共 **8** 面（`freshnessZone: 2021_core`；`20210705`: 7，`20210706`: 1，占 14.3%）；`2016-03/04` 共 **48** 面（`freshnessZone: 2016_south_only`；`20160329`: 28，`20160405`: 3，`20160412`: 17，占 85.7%）。鱼新一路与湖陵二路南段 / 西支河桥南在百度全景中最新仅有 2016 年影像，故使用 2016-03/04。
- **廊道分布**：`huling2_south_2016` 31、`yuxin1_2016` 16、`jianshe_2021` 3、`spine_2021` 3、`guanyu_2021` 1、`huling3_2021` 1、`extra_cached_2016` 1（共 7 条廊道，合计 56 面）。
- **清单字段**：每条记录含 `fid` / `edgeIndex` / `atlasIndex` / UV 矩形（`u0`/`v0`/`u1`/`v1`）/ `widthM`·`heightM` / `pxPerM`（每米像素密度）/ `stationId`·`stationSid` / `captureDate`·`capture_date`（`YYYYMMDD`）/ `freshnessZone`（`2021_core` 8 / `2016_south_only` 48）/ `qaStats`（`sharp` / `dark` / `sky` / `foliage` / `foliage_v2` / `occlusionPct` / `aspectError`）/ `score` / `facingDeg` / `distanceM` / `road` / `corridor` / `isStreetFront` / `pixels` 像素矩形；清单顶层另有 `qaStats` 汇总（`schema: wave10_qaStats_v2`：`maxFoliageV2` 0.1445 / `maxOcclusionPct` 14.45 / ≥20% 阈值 0 片）；HUD 会显示 `实景立面 · 56` 徽标（`__YUTAI_APP__.getRealFacadeCount() === 56`）。
- **图集存储方向约定**：原始图集瓦片按射线扫描列序（`raycast_wall` 列序）存储、相对正常阅读方向呈镜像；运行时由 `src/world/buildingBuilder.ts` 的墙面四边形 UV 绕序（`uAtStart`/`uAtEnd` 交换 + `facadeAtlasLoader.ts` 仅 `flipY=false`、不做水平翻转）还原为正确朝向——管线镜像与墙体绕序两半互相抵消，任何重构必须同时修改两侧，切勿只翻转单侧。
- **原始数据不入库**：原始全景与瓦片只缓存在 `/tmp/yutai-sv-cache/`，仓库仅提交烘焙后的 WebP 图集与清单。
- **两阶段快速加载（Wave 7–8）**：`loadRealFacadeManifestFast()` 在 `t = 0 ms` 即投机并行拉取 `facade-atlas-0..2.webp` 并离线程 `createImageBitmap(blob)` 解码，与 `facade-manifest.json` 和 City IR 下载并发；清单就绪后先分配 `1×1` 中性占位贴图（`#c8c4bc`）与材质立即放行世界 / 道具装配，`atlas.texturesReady` 复用已完成的投机解码结果并在原槽位替换占位图（`LinearMipmapLinearFilter`、`needsUpdate = true`），与 CPU 世界构建及 HDR 解码重叠；`src/main.ts` 同时对全部 **21 张 1K PBR JPEG 贴图** 调用 `img.decode()` 在后台线程解码；失败槽位保留占位且不抛错。

重建命令：`.venv/bin/python tools/streetview-pipeline/build_facade_atlases.py`（支持 `--workers 32`、`--spacing 31`、`--no-download`、`--no-gaps`、`--limit-stations N`，详见 `tools/streetview-pipeline/README.md`）。离线认证：`.venv/bin/python tools/streetview-pipeline/verify_wave1_division.py`（**83/83 硬门禁**，覆盖 manifest schema / 3 图集解码 / 新鲜度 / 双翻转 UV 契约 / 56/56 世界绑定 / Wave 10 `qaStats` v2 遥测等）。

### 三时段光影氛围与选择性 HDR 辉光（V2）

按 `T` 在 3 套时段预设间循环（`src/environment/skyAndLighting.ts` + `src/environment/postProcessing.ts`），天空散射、太阳/月光、半球光、云层、曝光、方向性高度雾、水面反射与选择性辉光（`RenderPass → UnrealBloomPass → OutputPass`）整体联动：

| 预设 | 名称 | 太阳方位 / 仰角 | 选择性 HDR 辉光（threshold / strength / radius） | 氛围 |
| --- | --- | --- | --- | --- |
| `afternoon` | ☀ 午后暖阳 | 245° / 26° | 2.35 / 0.05 / 0.24 | 通透夏日湛蓝，锐利长影，几乎无雾化辉光 |
| `golden` | 🌇 黄金落日 | 250° / 9° | 1.85 / 0.14 / 0.34 | 17:45 日落，金橙低角度暖阳与琥珀地平线 |
| `dusk` | 🌆 华灯初上 | 258° / 2.5° | 0.90 / 0.44 / 0.52 | 19:30 蓝调时刻，街灯 / 店招 / 窗灯 / 桥体轮廓灯 / 车灯暖色光晕 |

- 三套 HUD 时段胶囊 / 切换提示标签与上表一致：`☀ 午后暖阳`（`afternoon`）→ `🌇 黄金落日`（`golden`）→ `🌆 华灯初上`（`dusk`）。
- **两段式暮色强度斜坡**（`src/main.ts` `applyTimeOfDay` + `src/camera/bikeHandlebar.ts` `TIME_OF_DAY_ENVIRONMENT`）：`afternoon` 全部为 0（无自发光辉光、大灯关闭）；`golden` 黄金落日时建筑 / 店招 / 路灯 / 桥体轮廓灯等自发光辉光斜坡为 **38%**（`0.38`：`world.setDuskGlow` / `setStreetLampGlow`），车把前 LED 大灯自动点亮至 **25%**（`0.25`，HUD 芯片显示「💡 自动大灯 · 半亮」）；`dusk` 华灯初上时二者同时达到 **100%**（自发光满亮 + 大灯全亮，HUD 芯片显示「💡 自动大灯 · 全亮」）。
- 车把前 **LED 大灯**（灯罩自发光、LED 环、加法光束 / 光晕与暖色 SpotLight 路面光池）由 `bikeHandlebar.ts` 随预设自动切换，`T` 键与 `__YUTAI_APP__.setTimeOfDay()` 同步生效。
- 后处理（`src/environment/postProcessing.ts`）：`afternoon` 下 `UnrealBloomPass` 整体禁用，合成链退化为 `RenderPass (MSAA) → OutputPass`（零辉光开销）；`golden` / `dusk` 启用半分辨率辉光链（`RenderPass (MSAA) → UnrealBloomPass → OutputPass`，`UnrealBloomPass` 内部 `renderTargetBright` 与 5 级 mip 均以半分辨率分配）。
- **首帧预热（Wave 7–8）**：`postPipeline.prewarm(scene, camera)` 在 `4×4` 裁剪视口中向真实 `composer.readBuffer`（MSAA `HalfFloatType`）预绘制一次场景，提前编译全部 PSO / 阴影深度着色器，避免首帧二次管线重编译卡顿；`?nopost=1` 时改为预热默认帧缓冲。
- URL 参数 `?nopost=1` 可关闭后处理管线；HUD 时段胶囊与 `__YUTAI_APP__.setTimeOfDay()` 均可切换。

### 170 m 航拍大地图（V2）

按 `M`（或 `Tab`）进入/退出平滑航拍大地图俯瞰（`src/camera/cameraRig.ts`，1.4 s 缓动飞升）：

- 默认机位为骑手上方 **170 m**、向南后撤 **+115 m**（俯角约 55.9°，FOV 54°），像城市地图一样纵览孝贤广场—湖陵二路—西支河。
- 拖拽旋转 / 滚轮缩放（高度范围 **80–320 m**），退出后回到进入前的车把或自由巡航视角。
- HUD `🗺 鸟瞰 170m` 按钮与 `__YUTAI_APP__.setAerialMode(true)` 同步状态。

### 活态县城系统（V2）

- **232 名 GPU 动画行人**（`src/props/pedestrians.ts` + `src/props/propAssembler.ts`，共 **3 组 InstancedMesh**、每组 1 个 Draw Call）：① 主城区 **140** 名沿湖陵二路、鱼新一路、三贤路、古亭老街人行道、西支河河堤步道、孝贤广场与人民商场周边步行街真实路径漫步；② 谷亭老城街巷补充 **48** 名（`secondary_branch` 生活街巷人行道，并在 Shot 13 巷段加权克隆）；③ 广场 / 裙房 / 前庭访客 **44** 名（市民中心两翼环线 10–11 名、孝贤广场南前庭环线 12 名、湖陵二路商业人行道 6 名、人民商场前广场 3 名，其余 12–13 名分布于广场 / 商场环线）。步速 1.0–1.5 m/s；步态（摆腿屈膝、摆臂、躯干起伏、购物袋 [非打伞者 30%] / 遮阳伞 16% 随动）在 `onBeforeCompile` 顶点着色器中由 `aPhase` / `aStride` / `aFlags` + `uPedTime` 实时驱动，阴影同步摆动。
- **17 处实景微场景**（`src/world/yutaiMicroScenes.ts`，合并为 4 个 Draw Call、280 个碰撞体）：**4 大主景**——鱼新一路北侧 **中国石化 SINOPEC · EASY JOY 易捷**加油站、南侧 **谷亭镇建设小学**校门牌坊及**建设小学东侧附属院落**（灰瓦院墙与花架）、西支河南岸**临水彩楼**；**5 处街角生活小景**——本地西瓜 · 时令水果摊、鱼台龙虾 · 现蒸小笼包早点摊、西支河棋牌角 · 长椅、鱼台大米 · 现磨豆浆摊、时令水果 · 本地甜瓜摊；**8 处谷亭老城街巷（`rd_0048`）市井场景**——古亭杂货北 / 南铺面、老城茶铺、现蒸小笼包早点推车、老城三轮车 / 晾衣绳与绿植角、民居门廊长凳与红灯笼、民居院墙木门花窗与菜单墙、**古亭面馆**。（西支河游船码头 / 浮动栈桥 / 售票亭属于 `src/landmarks/xizhiRiverBridge.ts` 的桥体地标模块，不计入 17 处微场景。）
- **县域特色车辆**（`src/props/vehicles.ts` + `propAssembler.ts`）：电瓶车、棚式**三蹦子**（电动三轮）、封闭四轮**老头乐**、哈啰蓝 / 美团黄**共享电单车**、社会轿车与五菱微面；静态停放 + 动态车流 + 行驶三蹦子，按车型各 1 个 InstancedMesh；停放电瓶车经 `dedupeParkedEbikes` 按 `≥ 0.9 m` 最小净距去重，运行时停放电瓶车 **2,402** 辆（`parked-ebikes`）+ 停放三蹦子 **1,168** 辆（`parked-tricycles`）= `parked_bike` **3,570** 辆，装配街道道具实例共 **14,325** 个。
- **架空电线**：水泥电线杆与下垂电缆合并为 2 个 Draw Call，沿老街生活化走廊布置。
- **植物配置**：程序化 CanvasTexture 叶簇的**法桐**（掌状裂叶、脱皮树皮）、**垂柳**（河岸柳帘）、白杨与路边**绿篱**，均用 `alphaTest 0.42` + `alphaToCoverage` 镂空贴图，无排序问题；Wave 10 为法桐新增第二套不对称分叉 / 冠形变体 Variant B（LOD1 远景与 Variant A 共用网格），实测 LOD0 分桶 **992 + 991 = 1,983** 株。
- **街道景观**：沿街 **614 处深灰花岗岩行道树池** 与 **87 处弧形花坛岛**（路口转角 / 街坊内院），并入既有街道家具批次。

### 真实地理离线编译管线

- 数据源：OpenStreetMap（路网 / 水系 / POI）+ Overture Maps（建筑轮廓，DuckDB 框选 Parquet）+ Esri World Imagery z18（屋顶材质采样）+ 规则与断面推导（楼层、高度、鲁西南街道断面）。
- 产出 `public/data/yutai-ir.json.gz`（616,909 字节 ≈ **602 KiB**，gzip 压缩 City IR v1）与 `public/data/yutai-horizon.json`（725,148 字节，**5,931** 栋远景建筑轮廓），以及 `public/data/compile-report.json` 体检报告。
- 当前编译统计：**2,074** 栋核心区建筑、**2,093** 间鲁西南底商、**15,255** 个街道道具实例（360 批）、167 条道路、137 个交叉口、118 个街坊、5 大核心地标（另设第 6 处 `鱼新一路 · 中石化` 街景走廊速传点）；压路建筑 **0**、落水建筑 **0**、非法多边形 0，路网最大连通分量 99.85%。

### 鲁西南县城视觉与氛围

- **午后 4 点暖光（default `afternoon`）**：太阳方位角 245°、仰角 26°，ACES 影调映射，HDRI 环境光（IBL），2048×2048 防抖方向光阴影，方向性高度雾。
- **自由相机阴影对焦（Wave 7）**：`resolveFreeCameraShadowFocus()`（`src/main.ts`）对低空（`y ≤ 60 m`）且水平视距 `> 200 m` 的自由相机，把 `2048×2048` 方向光阴影视锥（±45 m）锚定在水平视线前方 `40 m` 处，保证远景 / 地平线镜头前景仍有清晰阴影；近距与航拍机位沿用 look-at 焦点。
- **程序化建筑与 CPU 优化（Wave 7–8）**：`src/world/buildingBuilder.ts` 运行时在保留真实立面宿主的前提下额外剔除公园 / 草坪棚屋 `bld_00851` 与 `bld_00823`（`STRAY_OUTBUILDING_FIDS`），并用 48 m 均匀网格 AABB 哈希裁剪重叠外扩体量；为南侧商业核心屋顶增加招牌 / 门楣点缀（招牌图集面 + 钢架，0 额外 Draw Call）；远离英雄走廊的建筑降级阳台 / 微饰件 LOD（英雄立面取 2 个最长面，其余仅 1 个主立面）；窗玻璃粗糙度降至 **0.05–0.10** 捕捉天空 / 太阳镜面高光（`src/materials/facadeTextures.ts`）；程序化贴图以 `Uint32Array` 打包写入 `ImageData`，`blockBuilder.ts` 以 `Uint32Array` CSR 网格切分取代增长式数组；`blockBuilder.ts` 对前景 `urban-void-beds / hedges / trees-q* / conifers` 分块启用 `castShadow = true`，`src/props/trees.ts` 核心 `≤ 90 m` 法桐 `LOD0` 树冠与树干投影、远景 `LOD1` 免投影；`src/world/geoUtils.ts` 提供 typed-array `GeoAccumulator` + `FastBoundsBufferGeometry`（typed-array 紧循环实现包围盒 / 包围球：数组模式 AABB 并入位置拷贝，避免通用属性二次遍历）。
- **远景不穿帮**：**6 组件极轻远景环**（农田环、出城道路与河流延伸带、北边界有机过渡带、外围低模剪影、鲁西南白杨防风林带，以及黄昏 / 入夜远处村落暖灯；午后激活 5 层、黄金落日与华灯初上激活全部 6 层），总计 **≤ 6 个 Draw Call**（午后 5 / 黄金与华灯 6）。
- **中文店招**：2048×2048 图集（**128 格**），内嵌 `config/yutai_sign_corpus.json` 语料与真实 POI（人民商场、肯德基、蜜雪冰城、瑞幸咖啡、阿水大杯茶、无印良品等）；Wave 10 新增 **6 个英雄屋顶招牌槽位 122–127**（湖陵商厦 / 鱼台百货 / 滨河大厦 / 孝贤宾馆 / 鱼台宾馆 / 观鱼大厦），运行时生成 **39** 个屋顶招牌面。
- **动态街景**：电瓶车、电动三轮车（“三蹦子”）、轿车、面包车沿真实道路循环巡航，以及行道树、路灯、信号灯、护栏、停放车辆等程序化道具。
- **Wave 10 细节打磨**：`src/world/roadBuilder.ts` 在人行横道落客点生成倒角下沉缘石坡道（含盲道斜坡过渡；`buildCrosswalkRampRanges` / `CrosswalkRampBand`），并为 `西支河` 滨河步道（含 `riverside_trail_alley` 剖面）铺设暖灰花岗岩板（并入既有缘石 / 人行道网格与材质，**0 额外 Draw Call、0 碰撞体增量**）；`src/environment/skyAndLighting.ts` 对午后低空云带与天顶色阶采用五次（quintic）C2 平滑过渡至地平线（`dir.y ≤ 0.04` 地平线辐射不变）；`src/main.ts` 通过 `isOnXizhiBridgeDeck()` 在骑行进入西支河大桥桥面时将状态与 HUD 路面芯片解析为 `西支河大桥`，并在黄金落日预设下将街灯灯头（`0xec9e3e`）与桥灯 / 码头灯串（`0xd8842a`）染为琥珀金（午后与入夜基线不受影响）。

### 5 大核心手雕地标 + 第 6 处街景走廊速传

1. **孝贤广场·孝贤阁**（116 m × 106 m 广场，重檐八角孝贤阁约 17.6 m 高）
2. **湖陵二路西支河桥**（三孔石拱桥，跨西支河主桥，峰值 +1.50 m、跨径约 53 m、两侧 48 m 引坡）
3. **飞跃时代广场·人民商场**（人民商场 / 飞跃时代广场商圈）
4. **鱼台县人民政府**
5. **鱼台市民中心·博物馆·图书馆**
6. **鱼新一路 · 中石化**（非 IR 额外速传点：东行鱼新一路实景商铺走廊、中石化易捷加油站与谷亭镇建设小学门楼）

`1`–`6` 数字键、左下角 HUD 速传胶囊与右上角小地图地标点击均按上述顺序对应这 6 处目标。5 大核心手雕地标合计 **54 个地标网格（472 个碰撞体）**。

### 骑行与交互

- 2.5D 物理骑行（固定步长 1/120 s，坡度 / 弯道 / 路缘 / 碰撞体 / 边界），程序化车把与黄铜车铃。
- 第一人称车把视角 / 第三人称自由巡航（拖拽旋转、滚轮缩放）/ 170 m 航拍大地图三视角切换；常驻状态芯片显示 `视角：车把第一人称` / `视角：自由巡航第三人称` / `视角：鸟瞰大地图 170m`，切换时顶部短暂提示 `视角：车把` / `视角：自由巡航` / `视角：鸟瞰大地图`。
- HUD：左上角玻璃卡片（时速、路面、坡度、状态、自动大灯 / 实景立面徽标 + 时段 / 航拍 / 静音操作胶囊）+ 左下角 6 个地标速传胶囊 + 右下角键盘提示 + 右上角 180×180 实时小地图（地标标记可点击速传）。
- 纯 Web Audio 程序化声景：胎噪、棘轮滑行声、风噪、三泛音铜铃、微风与西支河水声，随速度 / 路面 / 水岸 / 时段联动。

## 快速开始

### 环境要求

- **Node.js >= 22**（`.nvmrc` 锁定 `22`）与 **pnpm**
- 可选：**Python 3.13**（`.python-version` 锁定 `3.13`），仅在重新编译地图数据 / 字体子集 / 街景立面图集时需要，依赖装在仓库根目录 `.venv/`

### 常用命令

```bash
pnpm install        # 安装前端依赖
pnpm dev            # 启动 Vite 开发服务器（http://127.0.0.1:5173）
pnpm typecheck      # tsc --noEmit 类型检查
pnpm build          # 构建到 dist/
pnpm preview        # 本地预览 dist/
pnpm smoke:webgl    # 无头 WebGL2 冒烟校验（硬件 GPU / dusk → afternoon 时段切换 / 零报错 / 截图）
pnpm run audit:bot  # 机器人骑手：22 张视觉审计截图（逐张像素健康 + 6 地标校验）+ 60 FPS 巡航基准
```

`pnpm run audit:bot`（`scripts/robot-cyclist.mjs`）分两阶段，强制 Apple Metal 硬件 GPU（拒绝软件渲染回退）：

- **Phase A 视觉审计**：`?bot=audit&dpr=1`，1280×720 共 **22 张**关键视角截图（含 V2 新增的鱼新一路实景商铺、中石化 & 建设小学、2021-07 实景立面、黄金时刻西支河、黄昏华灯湖陵二路、170 m 鸟瞰大地图），由 PIL 合成 4 列 × 6 行 **2560×2160** 带标签 `contact-sheet.png`，并输出 `audit-report.json`（逐张 calls / triangles / roadName / timeOfDay / aerial / `realFacadeCount` 等）。每张截图还会计算像素健康统计（RGB 均值 / 标准差与纯白 / 纯黑占比，写入 `shot.pixelStats`，顶层 `pixelHealth` 汇总；纯白 > 8% 标记过曝、纯黑 > 40% 标记死黑），并校验 `__YUTAI_APP__.getLandmarks()` 的 **6 个地标速传目标**（`landmarksVerification`，缺失或字段非法即审计失败）。
- **Phase B 巡航基准**：`?bot=bench&dpr=1`，真实 RAF 帧节奏下纯追踪自动骑行沿 `getSliceRoute()` 巡航（目标 400 m / 上限 90 s），输出 `bench-report.json`（FPS 分位、帧时间直方图、Draw Call / 三角面、卡死事件与异常项），目标 **60 FPS（p95 ≤ 18 ms）**、0 卡死、0 控制台/页面报错。

补充：`pnpm smoke:webgl`（`scripts/smoke-webgl.mjs`）在 Apple Metal WebGL2 硬件通道下执行 `setTimeOfDay('dusk') → setTimeOfDay('afternoon')` 快速时段切换校验（`getTimeOfDay` / 渲染统计 / `gl.getError()` / 画面亮度差），并检查截图像素方差与零报错。

产出位于 `dist/audit-shots/`（`audit-report.json`、`bench-report.json`、`contact-sheet.png`、22 张 PNG），支持 `--skip-build`、`--bench-target-m=<米>`、`--bench-max-s=<秒>` 参数。

### 离线地图重编译

```bash
# 一次性安装 Python 依赖（示例）
uv venv .venv --python 3.13
uv pip install --python .venv/bin/python -r tools/map-compiler/requirements.txt

# 1) 拉取 / 固化原始快照到 data/raw/（已存在则跳过；--force 强制重拉；--only osm|overture|esri）
.venv/bin/python tools/map-compiler/scripts/fetch_raw.py

# 2) 编译 City IR 与远景轮廓 → public/data/ 及 compile-report.json
.venv/bin/python tools/map-compiler/scripts/compile_city.py

# 3) 可选：导出 TypeScript 类型契约 / 生成 2D 叠图体检页
.venv/bin/python tools/map-compiler/scripts/export_schema_ts.py
.venv/bin/python tools/map-compiler/scripts/generate_audit_2d.py

# 4) 可选：重建真实街景立面图集 → public/assets/facades/（原始全景缓存于 /tmp）
.venv/bin/python tools/streetview-pipeline/build_facade_atlases.py
```

其他素材脚本：`node scripts/fetch-pbr.mjs [--force]`（拉取 / 校验 Poly Haven CC0 PBR 与 HDRI）、`.venv/bin/python scripts/build-font-subset.py`（生成店招字体子集）。

## 键盘操作与调试参数

### 键盘操作

| 按键 | 功能 |
| --- | --- |
| `W` / `↑` | 蹬踏加速 |
| `S` / `↓` | 刹车 / 倒车 |
| `A` / `D` 或 `←` / `→` | 左右转向 |
| `Shift` | 冲刺（`ShiftLeft` / `ShiftRight`） |
| `Space` / `B` | 车铃（车把动画 + 铜铃音效）；点击 HUD 按钮后自动 blur 并放行 `Space` / `Tab`，不会误触按钮 |
| `V` | 切换第一人称车把 / 第三人称自由巡航视角 |
| `M` / `Tab` | 切换 **170 m 航拍大地图**（1.4 s 平滑飞升 / 返回） |
| `T` | 切换时段：☀ 午后暖阳 → 🌇 黄金落日 → 🌆 华灯初上（大灯自动亮起：黄金落日 25%、华灯初上 100%） |
| `U` | 静音 / 开启环境音（左上角 HUD 静音按钮同步） |
| `R` | 回到默认起点（湖陵二路孝贤广场北侧南行非机动车道） |
| `1` – `6`（含小键盘 `Numpad1`–`Numpad6`） | 地标速传：`1` 孝贤广场 → `2` 湖陵二路西支河桥 → `3` 人民商场 / 飞跃时代广场商圈 → `4` 鱼台县人民政府 → `5` 鱼台市民中心 → `6` 鱼新一路 · 中石化 |
| `⌘` / `Ctrl` / `Alt` + 任意键 | 不拦截浏览器 / 系统快捷键（⌘W、⌘A、⌘S、⌘D、⌘R、Alt+← 等），且不进入骑行输入 |
| 鼠标拖拽 / 滚轮 | 第三人称 / 航拍视角下旋转 / 缩放（航拍高度 80–320 m） |

HUD 布局：**左上角玻璃卡片**（`.hud-card`）显示路面 / 时速 / 状态芯片，并在 `.hud-actions` 操作行内提供三枚按钮——时段胶囊（`T`）、`🗺 鸟瞰 170m` 航拍按钮（`M / Tab`）与静音按钮（`U`）；**左下角** `.hud-landmarks` 栏只排列 6 个 `[1–6]` 地标速传胶囊，每个传送点都落在右侧骑行车道内，距地标主视觉的观赏距离约 **42.6–52.5 m（约 43–53 m）**（含 `[6] 鱼新一路 · 中石化`）；**右下角**为键盘操作提示，**右上角** 180×180 实时小地图点击地标标记同样可速传。首次按键或点击后解锁音频。

### URL 调试参数

- `?bot=audit`：外部步进审计模式，隐藏启动页、禁用自动 RAF 与音频；配合 `?dpr=1`（即 `?bot=audit&dpr=1`）锁定 DPR=1，配合截图审计使用。
- `?bot=bench`：性能基准巡航模式，锁定 DPR=1，沿 1.14 km 垂直切片路线（`getSliceRoute()` 实测 1,192.6 m）自动骑行并统计 FPS。
- `?dpr=1`：强制像素比为 1（默认取 `devicePixelRatio` 上限 2）。
- `?nopost=1`：关闭选择性 HDR 辉光后处理管线（RenderPass → UnrealBloomPass → OutputPass）。

### 调试接口

- `window.__YUTAI_APP__`：`ready`、`stats`（world / props / landmarks / horizonCount / microScenes / realFacadeCount / bootMs）、`getState()`、`teleport(x, z, yawRad?)`、`setFreeCamera(pos, lookAt)`、`resumeBikeCamera()`、`setCameraMode('first' | 'third')`、`setAerialMode(enabled)`、`setTimeOfDay('afternoon' | 'golden' | 'dusk')`、`getTimeOfDay()`、`getRealFacadeCount()`、`setBotInput(input | null)`、`stepFrame(dtSec?)`、`ringBell()`、`getLandmarks()`、`getSliceRoute()`。
- `window.__YUTAI_DEBUG__`：`ready`、`getRendererInfo()`、`teleport(x, z, yaw)`、`renderOnce()`。

## 项目目录结构

```
bike-around-yutai/
├── config/
│   ├── region.toml                # 唯一地理范围 / 坐标 / 高程 / 切片走廊配置
│   └── yutai_sign_corpus.json     # 店招语料（品牌与本地业态）
├── data/
│   ├── raw/                       # 原始数据快照（不提交，fetch_raw.py 生成）
│   ├── reference/                 # 可选校准层模板（街道断面 / 建筑高度抽样 / 地标锚点）
│   └── patches/overrides.geojson  # 可选人工补丁层（29 条 `patch_attr` 建筑属性补丁）
├── docs/SESSION_HANDOFF.md        # 会话交接、调研记录与 V2 架构总结
├── public/
│   ├── data/                      # yutai-ir.json.gz / yutai-horizon.json / compile-report.json
│   └── assets/
│       ├── pbr/                   # Poly Haven CC0 1K PBR 贴图 + HDRI + manifest
│       ├── facades/               # V2：3 × 2048² 百度全景逆投影立面 WebP 图集 + 清单（56 面）
│       └── fonts/                 # YutaiSign 店招字体子集（Noto Sans SC）
├── scripts/
│   ├── fetch-pbr.mjs              # 下载 / 校验 PBR 与 HDRI
│   ├── build-font-subset.py       # 构建店招字体子集
│   ├── smoke-webgl.mjs            # 无头 WebGL2 冒烟（含 dusk → afternoon 时段切换）
│   └── robot-cyclist.mjs          # 机器人骑手：22 张审计截图（像素健康 + 6 地标校验）+ 60 FPS 基准
├── src/
│   ├── main.ts                    # 启动、主循环、输入、传参、时段 / 航拍、调试 API
│   ├── world/                     # City IR 加载、道路 / 水体 / 建筑 / 街坊、yutaiMicroScenes 实景微场景
│   ├── materials/                 # PBR 材质库、高度雾、路面与水面着色器、facadeAtlasLoader 实景立面图集
│   ├── environment/               # 天空光照三时段预设、远景环、postProcessing 选择性 HDR 辉光
│   ├── landmarks/                 # 5 大核心手雕地标模块（第 6 处速传位于鱼新一路街景走廊）
│   ├── props/                     # 街道道具、树木（法桐 / 垂柳 / 绿篱）、车辆、pedestrians 232 名动画行人（3 组 InstancedMesh）、电线
│   ├── signage/                   # 2048² 店招图集与模板
│   ├── physics/                   # 1/120 s 固定步长骑行物理与空间碰撞
│   ├── camera/                    # 视角控制（车把 / 自由巡航 / 170 m 航拍）与程序化车把
│   ├── audio/                     # Web Audio 程序化声景
│   ├── ui/                        # HUD（实景徽标 / 时段 / 航拍 / 静音）与实时小地图
│   └── ir/schema.d.ts             # 由 Pydantic 契约导出的 TypeScript 类型
├── tools/
│   ├── map-compiler/              # 离线地图编译管线（Python 3.13）
│   │   ├── scripts/               # fetch_raw / compile_city / export_schema_ts / generate_audit_2d
│   │   └── yutai_compiler/        # 道路 / 水系 / 建筑 / 地块 / 道具 / 打包模块
│   └── streetview-pipeline/       # V2 百度全景逆投影立面管线（build_facade_atlases.py / sv_coords.py / verify_wave1_division.py / audit_wave8_shot17_trunk_trim.py / audit_wave10_bld01587.py / audit_wave10_tile24.py）
├── index.html
├── package.json
├── vite.config.ts
└── tsconfig.json
```

## 数据与开源素材致谢

- **百度全景（Baidu Panorama）** — 离线逆投影烘焙为 `public/assets/facades/` 立面图集（捕获年代以 `2021-07-05/06` 为最新，`2016-03/04` 仅用于无更新覆盖的鱼新一路与湖陵二路南段）；原始全景与瓦片仅缓存在 `/tmp/yutai-sv-cache/`，不随仓库分发。
- **OpenStreetMap** — 路网、水系、桥梁、POI 等基础地理数据，© OpenStreetMap contributors，遵循 [ODbL](https://opendatacommons.org/licenses/odbl/)。
- **Overture Maps Foundation** — 建筑轮廓与道路 / 水系补全，遵循 ODbL 1.0。
- **Esri World Imagery** — z18 卫星影像仅用于离线屋顶材质采样（不随项目分发）；影像归属：Esri, Maxar, Earthstar Geographics, and the GIS User Community。
- **Poly Haven** — 1K PBR 贴图（沥青、人行道、真石漆、瓦屋面等）与 1K 晴天 HDRI（`kloofendal_43d_clear_puresky_1k.hdr`），CC0 公共领域。
- **Noto Sans SC（思源黑体）** — 店招字体子集 `YutaiSign`，遵循 SIL Open Font License 1.1。

`data/reference/` 为预留的可选校准层模板；`data/patches/overrides.geojson` 已存有 **29 条建筑属性校准补丁（`patch_attr`）**（供后续离线重编译叠合；当前随库预编译的 `yutai-ir.json.gz` 生成早于该补丁，`compile-report.json` 中 `overrides_applied: []`）。项目不包含任何第三方街景原图文件。
