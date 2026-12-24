# `tools/map-compiler` — 鱼台县城地图数据管线（P0）

P0 数据与契约层的全部代码与脚本。唯一地理范围配置在 `config/region.toml`，所有脚本从这里读取范围/原点/高程/切片走廊关键点。

## 目录结构

```
tools/map-compiler/
  pyproject.toml                 # 依赖声明（Python 3.13）
  yutai_compiler/
    region.py                    # 读取 config/region.toml + WGS-84 <-> 局部平面坐标换算
    schema.py                    # City IR v1 Pydantic v2 契约（单一事实来源）
  scripts/
    fetch_raw.py                 # 抓取/固化 OSM + Overture + Esri z18 到 data/raw/
    export_schema_ts.py          # 导出 src/ir/schema.d.ts
    generate_audit_2d.py         # 生成 dist/audit-2d.html 单文件离线 2D 叠图体检页
```

## 环境（仓库根目录）

```bash
# .python-version 已锁定 3.13
uv venv .venv --python 3.13
uv pip install --python .venv/bin/python -r tools/map-compiler/requirements.txt
# 或直接：
uv pip install --python .venv/bin/python duckdb shapely pyproj networkx pydantic requests pillow fonttools pyarrow xxhash
```

## 常用命令

```bash
# 1) 拉取 / 固化原始快照（已存在则跳过；--force 强制重拉；--only 可选 osm/overture/esri）
.venv/bin/python tools/map-compiler/scripts/fetch_raw.py
.venv/bin/python tools/map-compiler/scripts/fetch_raw.py --force --only osm

# 2) 从 Pydantic 契约导出 TypeScript 类型（--check 检查是否过期）
.venv/bin/python tools/map-compiler/scripts/export_schema_ts.py
.venv/bin/python tools/map-compiler/scripts/export_schema_ts.py --check

# 3) 生成 2D 叠图体检页（单文件离线，可直接双击打开）
.venv/bin/python tools/map-compiler/scripts/generate_audit_2d.py
```

## 原始数据快照（`data/raw/`，已被 `.gitignore` 忽略）

| 文件 | 来源 | 说明 |
|---|---|---|
| `osm_horizon.json` | OpenStreetMap Overpass API | horizon 框（4.5km 缓冲环）路网、水系、桥梁、landuse/AOI、建筑、POI；指数退避重试 + 多镜像 |
| `overture_buildings.parquet` | Overture Maps 最新 release（STAC 动态发现） | 通过 release `collections.parquet` 分片索引选片 + DuckDB `bbox` 谓词下推，`SET geometry_always_xy=true` |
| `overture_water.parquet` | 同上 | 水系 |
| `overture_roads.parquet` | 同上 | 道路 |
| `esri_z18_core.jpg` + `.json` | Esri World Imagery z18 | 核心框（2.00×2.34km）340 张 z18 瓦片拼接，JSON 记录精确经纬度边界/裁切像素；不拉 z19 |
| `manifest.json` | 本管线 | 版本号、拉取时间、要素数量、分片来源 |

## 受 Git 跟踪的参考模板

- `data/reference/street_profiles.json` — 鲁西南 4 级默认道路断面（主干道 / 老城商业街 / 次干道支路 / 滨河步道小巷）
- `data/reference/building_height_samples.json` — 百度网页全景高度抽样空模板
- `data/reference/landmark_specs.json` — 5 个核心地标实测坐标锚点
- `data/patches/overrides.geojson` — 人工补丁层空模板（`patch_attr` / `replace_geom` / `add` / `delete` / `carve_zone`）
