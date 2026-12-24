"""Building footprint reshaping, setback clipping, roof sampling, archtypes & shopfronts."""

from __future__ import annotations

import colorsys
import math
import statistics
from collections import Counter, defaultdict
from typing import Any

from PIL import Image
from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union
from shapely.prepared import prep
from shapely.strtree import STRtree

from .blocks import collect_aois, road_corridor_union
from .common import (
    HashRng,
    Point2,
    clean_polygon,
    clamp_num,
    hash32,
    inverse_many,
    iter_lines,
    iter_polygons,
    project_point,
    ring_ccw,
    ring_cw,
    signed_area_2,
)
from .loader import (
    OsmData,
    OvertureData,
    RAW_DIR,
    iter_osm_polygons,
    load_esri_meta,
    load_landmark_specs,
    profiles_by_id,
)
from .roads import corridor_half_width
from .schema import (
    BuildingArchetype,
    BuildingRecord,
    BuildingUsage,
    DetailFlag,
    HeightSource,
    RoofType,
    ShopBusinessKind,
    ShopUnit,
    StreetFrontEdge,
)
from .waters import WaterBuildResult

MIN_BUILDING_AREA_M2 = 18.0
WATER_SETBACK_M = 2.5
ROAD_SETBACK_EXTRA_M = 0.6
STREET_FRONT_MAX_SETBACK_M = 14.0
FRONT_ROW_MAX_SETBACK_M = 12.0
SHOP_UNIT_TARGET_M = 3.8
SHOP_UNIT_MIN_M = 3.6
SHOP_UNIT_MAX_M = 4.2

HIGH_RISE_KEYWORDS = (
    "锦绣华城", "水韵豪庭", "运河景苑", "龙城水景苑", "龙城公馆", "滨湖湾", "棠邑壹号院",
    "棠邑首府", "盛世华庭", "阳光花城", "金泰华城", "馨贵园", "地中海阳光", "书香园",
    "学府新城", "金冠锦绣园", "临河",
)
OLD_COMPOUND_KEYWORDS = (
    "文化小区", "家属院", "教师新村", "微湖警苑", "教育小区", "一中家苑", "国泰家苑",
    "卧龙小区", "观鱼小区", "双新小区", "新天地家园", "西华小区", "双韩", "盛乡小区",
    "吉祥家园", "幸福家苑", "鲁宁佳苑", "恒达聚福苑", "金诺泰山佳苑", "运河佳苑",
    "孝贤居", "孝贤公馆", "观鱼西苑", "8号井小区", "飞跃家苑", "和谐家园", "紫金苑",
    "京港花园", "花园小区", "润泽苑小区", "大聂新村", "佃户李社区", "二郎庙社区",
)
CIVIC_KEYWORDS = (
    "政府", "市民中心", "广电", "工会", "交通运输局", "烟草专卖局", "不动产", "红十字会",
    "农安办", "住房和城乡", "法院", "公安", "局", "委员会", "学校", "小学", "中学",
    "幼儿园", "医院", "交警", "消防", "图书馆", "博物馆", "信用社", "银行", "显教寺",
    "敬老院", "社区服务中心", "检测中心", "教育体育局", "城市管理局", "综合行政执法",
    "物价局", "民政局", "商贸局", "渔业局", "种子检测", "农业农村", "党委", "党校",
)
COMMERCIAL_KEYWORDS = (
    "飞跃时代广场", "人民商场", "时代影城", "鸿熙购物广场", "无印良品", "孝贤大厦",
    "巴里岛国际酒店", "欧典雅墅宾馆", "万佳生态园", "商场", "广场", "购物", "超市",
    "酒店", "宾馆", "商贸城", "商业街", "商城", "大厦",
)
INDUSTRIAL_KEYWORDS = ("纺织", "厂", "仓库", "物流", "工业", "加工", "车间", "冷库", "酒厂")
PARK_KEYWORDS = ("公园", "广场", "亭", "廊", "阁", "公厕", "驿站")

HIGHRISE_FACADE_PALETTE = ["#d9cdb8", "#cfc3ae", "#e2d8c4", "#c9b79c", "#b9a68d", "#d6c7b4", "#c7b299"]
OLD_FACADE_PALETTE = ["#cfc6b6", "#b9b0a1", "#d8d0c1", "#b1a594", "#c4b39a", "#a9a297", "#d3c5ae"]
SHOPHOUSE_FACADE_PALETTE = ["#d8d2c6", "#c9c0b2", "#e0d8c9", "#b8ab97", "#cfc0a5", "#bda98e"]
CIVIC_FACADE_PALETTE = ["#d9d6ce", "#cfc9bc", "#c2bcae", "#e0ddd4", "#b6ac9a"]
INDUSTRIAL_FACADE_PALETTE = ["#c8c6c0", "#bfbcb4", "#d2d0ca", "#b3b0a8"]
MALL_FACADE_PALETTE = ["#cfd3d6", "#c3c8cc", "#d8d4cb", "#b9bec2", "#d6c9b5"]

BUSINESS_WEIGHTS: list[tuple[ShopBusinessKind, int]] = [
    (ShopBusinessKind.CRAYFISH_RESTAURANT, 12),
    (ShopBusinessKind.YUTAI_RICE_SHOP, 8),
    (ShopBusinessKind.MUTTON_SOUP_SHOP, 10),
    (ShopBusinessKind.SUPERMARKET, 9),
    (ShopBusinessKind.PHARMACY, 7),
    (ShopBusinessKind.HARDWARE_STORE, 8),
    (ShopBusinessKind.BARBER_SHOP, 6),
    (ShopBusinessKind.EBIKE_DEALER, 9),
    (ShopBusinessKind.CONVENIENCE_STORE, 10),
    (ShopBusinessKind.RESTAURANT, 12),
    (ShopBusinessKind.CLOTHING_STORE, 6),
    (ShopBusinessKind.OTHER, 3),
]

ARCH_DETAIL_FLAGS: dict[BuildingArchetype, list[DetailFlag]] = {
    BuildingArchetype.STREET_SHOPHOUSE: [
        DetailFlag.SHOP_SIGN, DetailFlag.ROLL_UP_DOOR, DetailFlag.AWNING,
        DetailFlag.AC_UNIT, DetailFlag.SECURITY_GRILLE, DetailFlag.ROOFTOP_ADDON,
    ],
    BuildingArchetype.HIGHRISE_RESIDENTIAL: [
        DetailFlag.BALCONY, DetailFlag.AC_UNIT, DetailFlag.SOLAR_WATER_HEATER, DetailFlag.ROOFTOP_ADDON,
    ],
    BuildingArchetype.CIVIC_COMPOUND: [DetailFlag.AC_UNIT, DetailFlag.ROOFTOP_ADDON],
    BuildingArchetype.OLD_TOWN_HOUSE: [
        DetailFlag.AC_UNIT, DetailFlag.SECURITY_GRILLE, DetailFlag.SATELLITE_DISH,
        DetailFlag.SOLAR_WATER_HEATER, DetailFlag.WATER_TANK, DetailFlag.ROOFTOP_ADDON,
    ],
    BuildingArchetype.RIVERSIDE_PAVILION: [DetailFlag.AC_UNIT],
    BuildingArchetype.INDUSTRIAL_WAREHOUSE: [DetailFlag.ROLL_UP_DOOR, DetailFlag.AC_UNIT],
    BuildingArchetype.COMMERCIAL_MALL: [DetailFlag.SHOP_SIGN, DetailFlag.AC_UNIT, DetailFlag.ROOFTOP_ADDON],
    BuildingArchetype.GENERIC: [DetailFlag.AC_UNIT],
}

ARCH_MATERIAL = {
    BuildingArchetype.STREET_SHOPHOUSE: "ceramic_tile",
    BuildingArchetype.HIGHRISE_RESIDENTIAL: "real_stone_paint",
    BuildingArchetype.CIVIC_COMPOUND: "granite_stone",
    BuildingArchetype.OLD_TOWN_HOUSE: "painted_plaster",
    BuildingArchetype.RIVERSIDE_PAVILION: "wood_paint",
    BuildingArchetype.INDUSTRIAL_WAREHOUSE: "corrugated_steel",
    BuildingArchetype.COMMERCIAL_MALL: "glass_curtain_wall",
    BuildingArchetype.GENERIC: "painted_plaster",
}


# --------------------------------------------------------------------------- #
# Esri z18 roof sampler
# --------------------------------------------------------------------------- #
def _merc_y(lat_deg: float) -> float:
    lat = math.radians(lat_deg)
    return math.log(math.tan(math.pi / 4.0 + lat / 2.0))


class RoofSampler:
    def __init__(self) -> None:
        meta = load_esri_meta()
        bbox = meta["stitched_bbox_wgs84"]
        self.min_lon = float(bbox["min_lon"])
        self.max_lon = float(bbox["max_lon"])
        self.min_lat = float(bbox["min_lat"])
        self.max_lat = float(bbox["max_lat"])
        px = meta["image_px"]
        self.width = int(px["width"])
        self.height = int(px["height"])
        self._my_min = _merc_y(self.min_lat)
        self._my_max = _merc_y(self.max_lat)
        self.image = Image.open(RAW_DIR / "esri_z18_core.jpg").convert("RGB")
        self._cache: dict[str, tuple[tuple[int, int, int], int]] = {}

    def to_pixel(self, lon: float, lat: float) -> tuple[float, float]:
        x = (lon - self.min_lon) / (self.max_lon - self.min_lon) * self.width
        my = _merc_y(lat)
        y = (self._my_max - my) / (self._my_max - self._my_min) * self.height
        return (x, y)

    def sample_polygon(self, wgs_poly: Polygon, cache_key: str | None = None) -> tuple[tuple[int, int, int], int]:
        if cache_key and cache_key in self._cache:
            return self._cache[cache_key]
        ring = list(wgs_poly.exterior.coords)[:-1]
        px_ring = [self.to_pixel(float(c[0]), float(c[1])) for c in ring]
        if len(px_ring) < 3:
            return ((170, 170, 165), 0)
        try:
            px_poly = Polygon(px_ring)
            if not px_poly.is_valid:
                px_poly = px_poly.buffer(0)
            if px_poly.is_empty:
                return ((170, 170, 165), 0)
            minx, miny, maxx, maxy = px_poly.bounds
            minx = max(0.0, minx)
            miny = max(0.0, miny)
            maxx = min(float(self.width - 1), maxx)
            maxy = min(float(self.height - 1), maxy)
            if maxx <= minx or maxy <= miny:
                return ((170, 170, 165), 0)
            n = 7
            prepared = prep(px_poly)
            rgbs: list[tuple[int, int, int]] = []
            for iy in range(n):
                for ix in range(n):
                    x = minx + (maxx - minx) * (ix + 0.5) / n
                    y = miny + (maxy - miny) * (iy + 0.5) / n
                    if prepared.contains(Point(x, y)):
                        rgbs.append(self.image.getpixel((int(x), int(y))))
            if len(rgbs) < 3:
                rp = px_poly.representative_point()
                x = clamp_num(rp.x, 0, self.width - 1)
                y = clamp_num(rp.y, 0, self.height - 1)
                rgbs = [self.image.getpixel((int(x), int(y)))]
            r = int(statistics.median(p[0] for p in rgbs))
            g = int(statistics.median(p[1] for p in rgbs))
            b = int(statistics.median(p[2] for p in rgbs))
            out = ((r, g, b), len(rgbs))
        except Exception:
            out = ((170, 170, 165), 0)
        if cache_key:
            self._cache[cache_key] = out
        return out


def classify_roof(rgb: tuple[int, int, int], area_m2: float) -> tuple[str, RoofType]:
    r, g, b = rgb
    h, s, v = colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)
    # Deep blue steel sheet roofs (蓝彩钢瓦)
    if s > 0.20 and b > r * 1.12 and b >= g * 0.92 and 0.50 <= h <= 0.74:
        return (f"#{r:02x}{g:02x}{b:02x}", RoofType.SHED if area_m2 < 160 else RoofType.GABLED)
    # Red / terracotta tile roofs (红瓦)
    if s > 0.24 and r > g * 1.10 and r > b * 1.22 and (h <= 0.10 or h >= 0.92):
        return (f"#{r:02x}{g:02x}{b:02x}", RoofType.HIPPED if area_m2 > 140 else RoofType.GABLED)
    # Small dark gray tile roofs (灰瓦坡顶)
    if area_m2 < 135 and v < 0.62 and s < 0.38:
        return (f"#{r:02x}{g:02x}{b:02x}", RoofType.GABLED)
    # Cement / concrete flat roof
    return (f"#{r:02x}{g:02x}{b:02x}", RoofType.FLAT)


# --------------------------------------------------------------------------- #
# Polygon regularisation (axis snap)
# --------------------------------------------------------------------------- #
def _rotate_pts(pts: list[Point2], angle: float, origin: Point2) -> list[Point2]:
    c, s = math.cos(angle), math.sin(angle)
    ox, oy = origin
    return [(ox + (x - ox) * c - (y - oy) * s, oy + (x - ox) * s + (y - oy) * c) for x, y in pts]


def _dominant_angle(ring: list[Point2]) -> float:
    sx = 0.0
    sy = 0.0
    for i in range(len(ring)):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % len(ring)]
        dx, dy = x2 - x1, y2 - y1
        ln = math.hypot(dx, dy)
        if ln < 0.3:
            continue
        a = math.atan2(dy, dx)
        sx += ln * math.cos(4 * a)
        sy += ln * math.sin(4 * a)
    if abs(sx) + abs(sy) < 1e-9:
        return 0.0
    return math.atan2(sy, sx) / 4.0


def _clean_ring(ring: list[Point2], eps: float = 0.05) -> list[Point2]:
    # Remove consecutive duplicates and nearly collinear vertices.
    dedup: list[Point2] = []
    for p in ring:
        if not dedup or math.hypot(p[0] - dedup[-1][0], p[1] - dedup[-1][1]) > eps:
            dedup.append(p)
    if len(dedup) > 1 and math.hypot(dedup[0][0] - dedup[-1][0], dedup[0][1] - dedup[-1][1]) <= eps:
        dedup.pop()
    if len(dedup) < 3:
        return dedup
    out: list[Point2] = []
    n = len(dedup)
    for i in range(n):
        a = dedup[(i - 1) % n]
        b = dedup[i]
        c = dedup[(i + 1) % n]
        abx, aby = b[0] - a[0], b[1] - a[1]
        bcx, bcy = c[0] - b[0], c[1] - b[1]
        la = math.hypot(abx, aby)
        lb = math.hypot(bcx, bcy)
        if la < eps or lb < eps:
            continue
        cross = abs(abx * bcy - aby * bcx) / (la * lb)
        dot = (abx * bcx + aby * bcy) / (la * lb)
        if cross < 0.035 and dot > 0:
            continue
        out.append(b)
    return out if len(out) >= 3 else dedup


def orthogonalize_polygon(poly: Polygon) -> Polygon:
    """Simplify jagged footprints and snap near-orthogonal walls straight."""
    try:
        simp = poly.simplify(0.25, preserve_topology=True)
        if simp.is_empty:
            return poly
        if poly.area > 8000.0:
            # Large malls / complexes: keep the simplified outline only; edge
            # snapping on very long rings risks self-intersection.
            cleaned = clean_polygon(simp)
            return cleaned if cleaned is not None else poly
        polys = iter_polygons(simp)
        if not polys:
            return poly
        simp = max(polys, key=lambda p: p.area)
        ring = _clean_ring([(float(c[0]), float(c[1])) for c in list(simp.exterior.coords)[:-1]])
        if len(ring) < 3:
            return simp
        orig_area = simp.area
        theta = _dominant_angle(ring)
        origin = (simp.centroid.x, simp.centroid.y)
        rot = _rotate_pts(ring, -theta, origin)
        n = len(rot)
        # Propose snapped coordinates per vertex from its two adjacent edges.
        props: list[tuple[list[float], list[float]]] = [([], []) for _ in range(n)]
        tan10 = math.tan(math.radians(10.0))
        for i in range(n):
            a = rot[i]
            b = rot[(i + 1) % n]
            dx, dy = b[0] - a[0], b[1] - a[1]
            if abs(dx) < 1e-6 and abs(dy) < 1e-6:
                continue
            if abs(dy) <= abs(dx) * tan10:
                # horizontal: equalise y to edge midpoint y
                ym = 0.5 * (a[1] + b[1])
                props[i][1].append(ym)
                props[(i + 1) % n][1].append(ym)
                props[i][0].append(a[0])
                props[(i + 1) % n][0].append(b[0])
            elif abs(dx) <= abs(dy) * tan10:
                # vertical: equalise x
                xm = 0.5 * (a[0] + b[0])
                props[i][0].append(xm)
                props[(i + 1) % n][0].append(xm)
                props[i][1].append(a[1])
                props[(i + 1) % n][1].append(b[1])
            else:
                # oblique edge: keep original endpoints
                props[i][0].append(a[0])
                props[i][1].append(a[1])
                props[(i + 1) % n][0].append(b[0])
                props[(i + 1) % n][1].append(b[1])
        snapped: list[Point2] = []
        for i in range(n):
            xs, ys = props[i]
            if not xs or not ys:
                snapped.append(rot[i])
            else:
                snapped.append((sum(xs) / len(xs), sum(ys) / len(ys)))
        snapped = _clean_ring(snapped, eps=0.08)
        if len(snapped) < 3:
            return simp
        back = _rotate_pts(snapped, theta, origin)
        new_poly = clean_polygon(Polygon(back))
        if new_poly is None:
            return simp
        if abs(new_poly.area - orig_area) / max(orig_area, 1.0) > 0.18:
            return simp
        if not new_poly.is_valid:
            return simp
        return new_poly
    except Exception:
        return poly


# --------------------------------------------------------------------------- #
# Roof / POI / building assembly
# --------------------------------------------------------------------------- #
def _ring_from_poly(poly: Polygon) -> list[Point2]:
    return ring_ccw([(float(c[0]), float(c[1])) for c in list(poly.exterior.coords)[:-1]])


def _unit_weights_pick(h: int) -> ShopBusinessKind:
    total = sum(w for _, w in BUSINESS_WEIGHTS)
    r = h % total
    acc = 0
    for kind, w in BUSINESS_WEIGHTS:
        acc += w
        if r < acc:
            return kind
    return ShopBusinessKind.OTHER


def _poi_business_kind(name: str, tags: dict[str, Any]) -> ShopBusinessKind:
    shop = str(tags.get("shop", ""))
    amenity = str(tags.get("amenity", ""))
    if "龙虾" in name:
        return ShopBusinessKind.CRAYFISH_RESTAURANT
    if "大米" in name:
        return ShopBusinessKind.YUTAI_RICE_SHOP
    if "羊肉汤" in name or "糁汤" in name:
        return ShopBusinessKind.MUTTON_SOUP_SHOP
    if "电动车" in name or shop in ("motorcycle", "bicycle"):
        return ShopBusinessKind.EBIKE_DEALER
    if "理发" in name or "精剪" in name:
        return ShopBusinessKind.BARBER_SHOP
    if "药" in name or amenity == "pharmacy" or shop == "chemist":
        return ShopBusinessKind.PHARMACY
    if "五金" in name or "建材" in name or shop in ("hardware", "doityourself"):
        return ShopBusinessKind.HARDWARE_STORE
    if shop in ("supermarket", "department_store") or "商场" in name or "超市" in name or "购物" in name:
        return ShopBusinessKind.SUPERMARKET
    if shop == "convenience" or "便利" in name:
        return ShopBusinessKind.CONVENIENCE_STORE
    if shop in ("clothes", "fashion", "shoes"):
        return ShopBusinessKind.CLOTHING_STORE
    if amenity in ("cafe", "fast_food", "restaurant", "food_court", "bar", "pub") or shop in ("bakery", "butcher", "greengrocer"):
        return ShopBusinessKind.RESTAURANT
    return ShopBusinessKind.OTHER


def collect_pois(osm: OsmData, core_box: Polygon) -> list[dict[str, Any]]:
    """OSM named shop / amenity POIs in core, deduplicated per cluster."""
    known_extra = {"人民商场", "新华书店"}
    raw: list[dict[str, Any]] = []
    for nid, tags in osm.node_tags.items():
        if nid not in osm.nodes_local:
            continue
        name = tags.get("name") or tags.get("brand")
        if not name:
            continue
        has_biz = any(k in tags for k in ("shop", "amenity", "tourism", "office", "craft", "brand"))
        if not has_biz and name not in known_extra:
            continue
        if tags.get("highway") in ("traffic_signals", "street_lamp", "crossing"):
            continue
        if tags.get("amenity") in ("parking", "bench", "waste_basket", "toilets", "place_of_worship", "school", "kindergarten"):
            # civic/institutional POIs handled via AOIs, skip shopfront snapping
            if name not in known_extra:
                continue
        if tags.get("place") or tags.get("public_transport") == "platform" or tags.get("highway") == "bus_stop":
            if name not in known_extra:
                continue
        x, z = osm.nodes_local[nid]
        if not core_box.contains(Point(x, z)):
            continue
        raw.append({"id": f"node/{nid}", "name": str(name), "pos": (x, z), "tags": tags})

    # Include the Renmin Plaza anchor (landmark spec) as a real POI.
    specs = load_landmark_specs()
    for lm in specs.get("landmarks", []):
        if lm.get("id") == "renmin_plaza_feiyue_era":
            lon = float(lm["anchor_wgs84"]["lon"])
            lat = float(lm["anchor_wgs84"]["lat"])
            x, z = project_point(lon, lat)
            raw.append(
                {
                    "id": f"landmark:{lm['id']}",
                    "name": "人民商场",
                    "pos": (x, z),
                    "tags": {"shop": "department_store"},
                }
            )

    # Deduplicate same-name nodes within 55 m clusters.
    raw.sort(key=lambda p: (p["name"], p["pos"][0], p["pos"][1]))
    clusters: list[dict[str, Any]] = []
    for p in raw:
        merged = False
        for c in clusters:
            if c["name"] == p["name"]:
                d = math.hypot(c["pos"][0] - p["pos"][0], c["pos"][1] - p["pos"][1])
                if d < 55.0:
                    # Keep the first (already accumulated) and average position.
                    c["n"] += 1
                    merged = True
                    break
        if not merged:
            clusters.append({**p, "n": 1})
    out: list[dict[str, Any]] = []
    seen_names: set[str] = set()
    # Global de-duplication by name (keep the branch nearest to the origin/core centre).
    clusters.sort(key=lambda c: (c["pos"][0] ** 2 + c["pos"][1] ** 2, c["name"]))
    for c in clusters:
        tags = c["tags"]
        if not any(k in tags for k in ("shop", "amenity", "tourism", "craft", "brand")) and c["name"] not in known_extra:
            continue
        if c["name"] in seen_names:
            continue
        c["kind"] = _poi_business_kind(c["name"], tags)
        seen_names.add(c["name"])
        out.append(c)
    # Deterministic priority: retail/food chains first, then others.
    out.sort(key=lambda c: (0 if c["kind"] != ShopBusinessKind.OTHER else 1, c["name"]))
    return out


def _find_front_edges(
    ring: list[Point2],
    roads: list[Any],
    road_lines: list[LineString],
    road_half: list[float],
    road_tree: STRtree | None,
) -> list[tuple[int, Any, float, float]]:
    """Return [(edge_index, road, facing_deg, setback_m)] for edges facing a street."""
    results: list[tuple[int, Any, float, float]] = []
    if road_tree is None or not roads:
        return results
    n = len(ring)
    for i in range(n):
        a = ring[i]
        b = ring[(i + 1) % n]
        ex, ey = b[0] - a[0], b[1] - a[1]
        elen = math.hypot(ex, ey)
        if elen < 3.0 or elen > 160.0:
            continue
        mid = Point((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5)
        # Outward normal for CCW ring in (x,z) plane: (ey, -ex) / len
        nx, ny = ey / elen, -ex / elen
        idxs = road_tree.query_nearest(mid, max_distance=45.0)
        if idxs is None or len(idxs) == 0:
            continue
        try:
            idx_list = [int(v) for v in idxs]
        except TypeError:
            idx_list = [int(idxs)]
        best = None
        best_setback = float("inf")
        best_dist = float("inf")
        for idx in idx_list:
            line = road_lines[idx]
            r = roads[idx]
            d = line.distance(mid)
            setback = d - road_half[idx]
            if setback <= STREET_FRONT_MAX_SETBACK_M and d < best_dist:
                best_dist = d
                best = (r, setback)
        if best is None:
            continue
        r, setback = best
        # facing azimuth: 0=N (-z), 90=E (+x), 180=S (+z), 270=W (-x)
        facing = math.degrees(math.atan2(nx, -ny)) % 360.0
        results.append((i, r, facing, max(0.0, setback)))
    return results


def _shop_unit_count(frontage: float) -> int:
    if frontage < SHOP_UNIT_MIN_M:
        return 0
    n_max = max(2, int(frontage / SHOP_UNIT_MIN_M) + 1)
    valid = [n for n in range(1, n_max + 1) if SHOP_UNIT_MIN_M <= frontage / n <= SHOP_UNIT_MAX_M]
    if valid:
        return min(valid, key=lambda n: abs(frontage / n - SHOP_UNIT_TARGET_M))
    # Frontage cannot be evenly divided into 3.6–4.2 m bays (e.g. 5–7 m):
    # keep a single bay (stored width clamped to 4.2 m) within the frontage.
    return 1


def build_buildings(
    overture: OvertureData,
    osm: OsmData,
    core_box: Polygon,
    roads: list[Any],
    water: WaterBuildResult,
    profile_doc: dict[str, Any],
    sign_corpus: dict[str, Any] | None = None,
) -> tuple[list[BuildingRecord], dict[str, Any]]:
    profiles = profiles_by_id(profile_doc)
    road_union = road_corridor_union(roads, profiles, extra=ROAD_SETBACK_EXTRA_M)
    obstacle_parts: list[Any] = []
    if road_union is not None:
        obstacle_parts.append(road_union)
    if water.water_union is not None:
        obstacle_parts.append(water.water_union.buffer(WATER_SETBACK_M, quad_segs=4))
    obstacle = unary_union(obstacle_parts) if obstacle_parts else None

    sampler = RoofSampler()
    aois = collect_aois(osm, core_box)
    landmark_specs = load_landmark_specs()
    landmark_zones: list[dict[str, Any]] = []
    for lm in landmark_specs.get("landmarks", []):
        lon = float(lm["anchor_wgs84"]["lon"])
        lat = float(lm["anchor_wgs84"]["lat"])
        x, z = project_point(lon, lat)
        cat = lm.get("category")
        radii = {
            "civic_square": 42.0,
            "bridge": 20.0,
            "government": 34.0,
            "cultural_center": 34.0,
            "commercial": 44.0,
        }
        landmark_zones.append(
            {
                "id": lm["id"],
                "name": lm.get("name"),
                "category": cat,
                "pos": (x, z),
                "radius": radii.get(str(cat), 30.0),
                "suggested_height_m": float(lm.get("suggested_height_m", 0.0) or 0.0),
            }
        )

    stats: dict[str, Any] = {
        "overture_candidates": len(overture.buildings),
        "osm_named_candidates": 0,
        "dropped_blocked": 0,
        "dropped_tiny": 0,
        "clipped_count": 0,
        "retained": 0,
        "osm_added": 0,
    }

    # ---- Build raw candidate list (Overture clipped + OSM-only named buildings) ----
    candidates: list[dict[str, Any]] = []
    overture_core_names: set[str] = set()
    overture_polys_for_dedupe: list[Polygon] = []
    for b in overture.buildings:
        if not b.local_poly.intersects(core_box):
            continue
        if b.name:
            overture_core_names.add(b.name.strip())
        overture_polys_for_dedupe.append(b.local_poly)

    for b in overture.buildings:
        if not b.local_poly.intersects(core_box):
            continue
        candidates.append(
            {
                "source": "overture",
                "source_ids": [f"overture/{b.id}"],
                "name": b.name.strip() if b.name else None,
                "poly": b.local_poly,
                "wgs_poly": b.wgs_poly,
                "num_floors": b.num_floors,
                "height": b.height,
                "bclass": b.bclass,
            }
        )

    # OSM named buildings not present in Overture.
    osm_candidates_added = 0
    for oid, tags, poly in iter_osm_polygons(osm, include_relations=True):
        if "building" not in tags:
            continue
        name = tags.get("name")
        if not poly.intersects(core_box):
            continue
        osm_candidates_added += 1
        if not name:
            continue
        nm = str(name).strip()
        if nm in overture_core_names:
            continue
        # Geometry dedupe: overlap ratio with any existing Overture building.
        duplicate = False
        for op in overture_polys_for_dedupe:
            if not op.intersects(poly):
                continue
            inter = op.intersection(poly).area
            if inter > 0.35 * min(op.area, poly.area):
                duplicate = True
                break
        if duplicate:
            continue
        # Project local ring back to WGS84 for roof sampling.
        inv = inverse_many([(float(c[0]), float(c[1])) for c in list(poly.exterior.coords)[:-1]])
        wgs_poly = Polygon(inv)
        levels = tags.get("building:levels")
        try:
            nf = int(str(levels).split(";")[0]) if levels else None
        except ValueError:
            nf = None
        candidates.append(
            {
                "source": "osm",
                "source_ids": [oid],
                "name": nm,
                "poly": poly,
                "wgs_poly": wgs_poly,
                "num_floors": nf,
                "height": None,
                "bclass": str(tags.get("building")) if tags.get("building") not in (None, "yes") else None,
            }
        )
    stats["osm_named_candidates"] = osm_candidates_added

    # ---- Hard setback clipping + geometry regularisation ----
    prepped_obstacle = prep(obstacle) if obstacle is not None else None
    shaped: list[dict[str, Any]] = []
    for cand in candidates:
        poly: Polygon = cand["poly"]
        if not poly.is_valid:
            poly = poly.buffer(0)
            polys = iter_polygons(poly)
            if not polys:
                stats["dropped_blocked"] += 1
                continue
            poly = max(polys, key=lambda p: p.area)
        try:
            clipped = poly.intersection(core_box)
        except Exception:
            clipped = poly
        if obstacle is not None:
            try:
                clipped = clipped.difference(obstacle)
            except Exception:
                pass
        parts = [p for p in iter_polygons(clipped) if p.area >= MIN_BUILDING_AREA_M2]
        if not parts:
            if clipped.is_empty or clipped.area < MIN_BUILDING_AREA_M2:
                stats["dropped_tiny"] += 1
            else:
                stats["dropped_tiny"] += 1
            continue
        part = max(parts, key=lambda p: p.area)
        if part.area < MIN_BUILDING_AREA_M2:
            stats["dropped_tiny"] += 1
            continue
        if abs(part.area - poly.area) > 0.5 or len(parts) > 1:
            stats["clipped_count"] += 1
        part = clean_polygon(part)
        if part is None or part.area < MIN_BUILDING_AREA_M2:
            stats["dropped_tiny"] += 1
            continue
        reg = orthogonalize_polygon(part)
        if reg is None or reg.is_empty:
            reg = part
        if reg.area < MIN_BUILDING_AREA_M2:
            stats["dropped_tiny"] += 1
            continue
        # Regularisation may snap walls a few decimetres outward; re-clip
        # against the hard setback obstacle so zero footprints encroach on roads/water.
        if obstacle is not None:
            try:
                if obstacle.intersects(reg):
                    reclip = reg.difference(obstacle)
                    rparts = [p for p in iter_polygons(reclip) if p.area >= MIN_BUILDING_AREA_M2]
                    if not rparts:
                        stats["dropped_tiny"] += 1
                        continue
                    reg = max(rparts, key=lambda p: p.area)
            except Exception:
                pass
        reg = clean_polygon(reg)
        if reg is None or reg.area < MIN_BUILDING_AREA_M2 or not reg.is_valid:
            stats["dropped_tiny"] += 1
            continue
        # Snap the footprint to the 0.01 m output grid *before* computing front
        # edges / area so all downstream indices reference the exact emitted ring.
        q_ring = [(round(float(c[0]), 2), round(float(c[1]), 2)) for c in list(reg.exterior.coords)[:-1]]
        q_poly = clean_polygon(Polygon(q_ring))
        if q_poly is not None and q_poly.area >= MIN_BUILDING_AREA_M2:
            reg = q_poly
        elif q_poly is not None:
            stats["dropped_tiny"] += 1
            continue
        cand["poly"] = reg
        shaped.append(cand)

    # Sort deterministically before assigning fids (north→south, west→east).
    shaped.sort(key=lambda c: (round(c["poly"].centroid.y, 2), round(c["poly"].centroid.x, 2), -c["poly"].area))
    for idx, cand in enumerate(shaped, start=1):
        cand["fid"] = f"bld_{idx:05d}"

    # ---- Compound AOI assignment + per-compound stats ----
    prepared_aois = [(a, prep(a["geom"])) for a in aois]
    for cand in shaped:
        c: Point = cand["poly"].centroid
        matched = None
        # Priority: civic/education/medical/plaza/commercial landmark > residential named.
        best_rank = -1
        for a, pa in prepared_aois:
            if not pa.contains(c):
                continue
            rank = 0
            if a["kind"] in ("education", "medical", "civic"):
                rank = 4
            elif a["kind"] in ("plaza", "commercial", "park"):
                rank = 3
            elif a["kind"] == "industrial":
                rank = 3
            elif a["kind"] == "residential" and a["name"]:
                rank = 2
            elif a["kind"] == "residential":
                rank = 1
            if rank > best_rank:
                best_rank = rank
                matched = a
        cand["aoi"] = matched

    compound_stats: dict[str, dict[str, Any]] = {}
    comp_members: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for cand in shaped:
        a = cand.get("aoi")
        if a is not None and a["kind"] == "residential" and a["name"]:
            key = str(a["name"]).replace(" ", "").replace("•", "")
            cand["compound_key"] = key
            comp_members[key].append(cand)
    for key, members in comp_members.items():
        areas = [m["poly"].area for m in members]
        compound_stats[key] = {
            "name": members[0]["aoi"]["name"],
            "count": len(members),
            "median_area": float(statistics.median(areas)),
            "max_area": float(max(areas)),
        }

    def compound_is_modern(key: str) -> bool:
        st = compound_stats[key]
        name = str(st["name"]).replace(" ", "")
        if any(k in name for k in OLD_COMPOUND_KEYWORDS):
            return False
        if any(k in name for k in HIGH_RISE_KEYWORDS):
            return True
        return st["median_area"] >= 220.0 and st["max_area"] >= 320.0 and st["count"] >= 4

    # ---- Road proximity precompute (STRtree) ----
    road_lines = [LineString(r.centerline) for r in roads]
    road_half = [corridor_half_width(str(r.profile_id), profiles) for r in roads]
    road_tree = STRtree(road_lines) if road_lines else None

    seismic_road_types = ("arterial_4lane", "old_town_commercial")

    def nearest_road_info(poly: Polygon) -> tuple[Any, float]:
        if road_tree is None:
            return (None, 999.0)
        idxs = road_tree.query_nearest(poly, max_distance=80.0)
        if idxs is None or len(idxs) == 0:
            return (None, 999.0)
        best_r = None
        best_setback = 999.0
        try:
            idx_list = [int(v) for v in idxs]
        except TypeError:
            idx_list = [int(idxs)]
        for idx in idx_list:
            d = road_lines[idx].distance(poly)
            setback = d - road_half[idx]
            if setback < best_setback:
                best_setback = setback
                best_r = roads[idx]
        return (best_r, best_setback)

    # ---- POI snapping pool ----
    pois = collect_pois(osm, core_box)

    # ---- Build records ----
    archetype_hist: Counter[str] = Counter()
    roof_hist: Counter[str] = Counter()
    floors_hist: Counter[str] = Counter()
    usage_hist: Counter[str] = Counter()
    landmark_hits: Counter[str] = Counter()
    poi_assignments: list[dict[str, Any]] = []
    total_shop_units = 0
    total_front_edges = 0

    records: list[BuildingRecord] = []
    unit_entries: list[dict[str, Any]] = []

    for cand in shaped:
        poly: Polygon = cand["poly"]
        fid = cand["fid"]
        seed = hash32(cand["source_ids"][0]) ^ hash32(fid)
        rng = HashRng(seed)
        c = poly.centroid
        area = float(poly.area)
        name = cand.get("name") or ""
        aoi = cand.get("aoi")
        aoi_kind = aoi["kind"] if aoi else "generic"
        compound_key = cand.get("compound_key")

        # Defaults
        nearest_r, min_setback = nearest_road_info(poly)
        front_row = bool(
            nearest_r is not None
            and min_setback <= FRONT_ROW_MAX_SETBACK_M
            and str(nearest_r.profile_id) in seismic_road_types
        )

        archetype = BuildingArchetype.GENERIC
        usage = BuildingUsage.RESIDENTIAL
        floors = 3
        floor_height = 3.0
        landmark_override: str | None = None
        height_source = HeightSource.RULE_DERIVED

        # Landmark clearance zones first.
        lm_hit = None
        lm_best = float("inf")
        for z in landmark_zones:
            d = math.hypot(c.x - z["pos"][0], c.y - z["pos"][1])
            if d <= z["radius"] and d < lm_best:
                lm_best = d
                lm_hit = z
        if lm_hit is not None:
            landmark_override = lm_hit["id"]
            landmark_hits[lm_hit["id"]] += 1

        # Classification.
        if compound_key and compound_key in compound_stats:
            st = compound_stats[compound_key]
            modern = compound_is_modern(compound_key)
            h = hash32(compound_key)
            if modern:
                base_floors = 11 + (h % 8)  # 11–18 floors, locked per compound
                if area < 45.0:
                    floors = 1
                    archetype = BuildingArchetype.OLD_TOWN_HOUSE
                    usage = BuildingUsage.OTHER
                else:
                    floors = base_floors
                    archetype = BuildingArchetype.HIGHRISE_RESIDENTIAL
                    usage = BuildingUsage.RESIDENTIAL
                    floor_height = 3.0
            else:
                base_floors = 5 + (h % 2)  # 5–6 floors locked per compound
                if area < 45.0:
                    floors = 2
                    archetype = BuildingArchetype.OLD_TOWN_HOUSE
                    usage = BuildingUsage.RESIDENTIAL
                elif front_row:
                    floors = base_floors
                    archetype = BuildingArchetype.STREET_SHOPHOUSE
                    usage = BuildingUsage.MIXED
                else:
                    floors = base_floors
                    archetype = BuildingArchetype.OLD_TOWN_HOUSE
                    usage = BuildingUsage.RESIDENTIAL

        if archetype == BuildingArchetype.GENERIC:
            # Civic compounds
            if aoi_kind in ("civic", "education", "medical") or (name and any(k in name for k in CIVIC_KEYWORDS)):
                archetype = BuildingArchetype.CIVIC_COMPOUND
                floors = 4 + (seed % 2)  # 4–5 floors
                floor_height = 3.6
                if aoi_kind == "education":
                    usage = BuildingUsage.EDUCATION
                elif aoi_kind == "medical":
                    usage = BuildingUsage.MEDICAL
                else:
                    usage = BuildingUsage.PUBLIC
            # Commercial malls / hotels
            elif (name and any(k in name for k in COMMERCIAL_KEYWORDS)) or (
                area >= 1500.0 and (aoi_kind == "commercial" or front_row)
            ):
                archetype = BuildingArchetype.COMMERCIAL_MALL
                floors = 3 + (seed % 3)  # 3–5 floors
                floor_height = 4.2
                usage = BuildingUsage.COMMERCIAL
            # Industrial / warehouses
            elif aoi_kind == "industrial" or (name and any(k in name for k in INDUSTRIAL_KEYWORDS)) or (
                cand.get("bclass") == "industrial"
            ):
                archetype = BuildingArchetype.INDUSTRIAL_WAREHOUSE
                floors = 1 + (seed % 2)
                floor_height = 4.5
                usage = BuildingUsage.INDUSTRIAL
            # Park pavilions
            elif aoi_kind == "park" and area < 260.0:
                archetype = BuildingArchetype.RIVERSIDE_PAVILION
                floors = 1 + (seed % 2)
                floor_height = 3.4
                usage = BuildingUsage.OTHER
            # Front-row street shophouses
            elif front_row:
                archetype = BuildingArchetype.STREET_SHOPHOUSE
                floors = 2 + (seed % 5)  # 2–6 floors
                if area > 320.0:
                    floors = 4 + (seed % 3)
                floor_height = 3.1
                usage = BuildingUsage.MIXED
            # Small blue steel sheds / auxiliary buildings
            elif area < 110.0:
                archetype = BuildingArchetype.INDUSTRIAL_WAREHOUSE if (seed % 3 == 0) else BuildingArchetype.OLD_TOWN_HOUSE
                floors = 1 + (seed % 2)
                floor_height = 3.2
                usage = BuildingUsage.OTHER if archetype == BuildingArchetype.INDUSTRIAL_WAREHOUSE else BuildingUsage.RESIDENTIAL
            else:
                archetype = BuildingArchetype.OLD_TOWN_HOUSE
                floors = 2 + (seed % 4)  # 2–5 floors
                floor_height = 3.0
                usage = BuildingUsage.RESIDENTIAL

        # Roof sampling.
        rgb, sample_n = sampler.sample_polygon(cand["wgs_poly"], cache_key=cand["source_ids"][0])
        roof_color, roof_type = classify_roof(rgb, area)
        rh, rs, rv = colorsys.rgb_to_hsv(rgb[0] / 255.0, rgb[1] / 255.0, rgb[2] / 255.0)
        is_blue_roof = bool(rs > 0.20 and rgb[2] > rgb[0] * 1.12 and rgb[2] >= rgb[1] * 0.92 and 0.50 <= rh <= 0.74)
        # Small blue steel-sheet annexes → warehouse / 蓝彩钢棚 prototype.
        if (
            is_blue_roof
            and area < 180.0
            and archetype in (BuildingArchetype.OLD_TOWN_HOUSE, BuildingArchetype.STREET_SHOPHOUSE, BuildingArchetype.GENERIC)
            and aoi_kind not in ("civic", "education", "medical")
        ):
            archetype = BuildingArchetype.INDUSTRIAL_WAREHOUSE
            floors = 1
            floor_height = 3.2
            usage = BuildingUsage.OTHER

        # Colour palette by archetype.
        if archetype == BuildingArchetype.HIGHRISE_RESIDENTIAL:
            facade_palette = HIGHRISE_FACADE_PALETTE
        elif archetype == BuildingArchetype.STREET_SHOPHOUSE:
            facade_palette = SHOPHOUSE_FACADE_PALETTE
        elif archetype == BuildingArchetype.CIVIC_COMPOUND:
            facade_palette = CIVIC_FACADE_PALETTE
        elif archetype == BuildingArchetype.INDUSTRIAL_WAREHOUSE:
            facade_palette = INDUSTRIAL_FACADE_PALETTE
        elif archetype == BuildingArchetype.COMMERCIAL_MALL:
            facade_palette = MALL_FACADE_PALETTE
        else:
            facade_palette = OLD_FACADE_PALETTE
        facade_color = facade_palette[seed % len(facade_palette)]

        # Height.
        if landmark_override and lm_hit is not None and lm_hit["suggested_height_m"] > 0:
            height_m = float(lm_hit["suggested_height_m"])
            floors = max(1, int(round(height_m / max(floor_height, 3.0))))
            height_source = HeightSource.LANDMARK
        else:
            height_m = max(2.5, floors * floor_height - (0.0 if floors == 1 else 0.3))

        # Detail flags (deterministic subset).
        all_flags = ARCH_DETAIL_FLAGS.get(archetype, [DetailFlag.AC_UNIT])
        detail_flags = [f for i, f in enumerate(all_flags) if i == 0 or (hash32(f"{fid}:flag:{f}") % 100) < 72]

        # Street front edges & shop units.
        ring = _ring_from_poly(poly)
        # Recompute ring orientation after regularisation (already CCW).
        edges_info = _find_front_edges(ring, roads, road_lines, road_half, road_tree)
        street_front_edges: list[StreetFrontEdge] = []
        shop_units: list[ShopUnit] = []
        unit_index = 0
        is_shophouse = archetype in (BuildingArchetype.STREET_SHOPHOUSE, BuildingArchetype.COMMERCIAL_MALL)
        # Malls only on ground floor; shophouses on ground floor.
        for (ei, r, facing, setback) in edges_info:
            a = ring[ei]
            b = ring[(ei + 1) % len(ring)]
            frontage = math.hypot(b[0] - a[0], b[1] - a[1])
            if frontage < 3.0:
                continue
            has_shop = bool(is_shophouse) and frontage >= SHOP_UNIT_MIN_M
            n_units = _shop_unit_count(frontage) if has_shop else 0
            if has_shop and n_units == 0:
                has_shop = False
            street_front_edges.append(
                StreetFrontEdge(
                    edge_index=ei,
                    road_id=r.id,
                    road_name=r.name,
                    facing_deg=round(facing, 1),
                    frontage_m=round(frontage, 2),
                    setback_m=round(setback, 2),
                    has_shopfront=has_shop,
                    shop_units=n_units,
                )
            )
            total_front_edges += 1
            if has_shop and n_units > 0:
                spacing = frontage / n_units
                stored_w = clamp_num(spacing, SHOP_UNIT_MIN_M, SHOP_UNIT_MAX_M)
                dx = (b[0] - a[0]) / frontage
                dz = (b[1] - a[1]) / frontage
                for u in range(n_units):
                    along = (u + 0.5) * spacing
                    ux = a[0] + dx * along
                    uz = a[1] + dz * along
                    kind = _unit_weights_pick(hash32(f"{fid}:kind:{ei}:{u}"))
                    unit = ShopUnit(
                        unit_index=unit_index,
                        front_edge_index=ei,
                        width_m=round(stored_w, 2),
                        business_kind=kind,
                        sign_text=None,
                        sign_seed_u32=hash32(f"{fid}:{ei}:{u}"),
                    )
                    shop_units.append(unit)
                    unit_entries.append(
                        {
                            "building_index": len(records),
                            "unit_index": unit_index,
                            "fid": fid,
                            "pos": (ux, uz),
                            "edge_a": a,
                            "edge_b": b,
                            "facing": facing,
                            "kind": kind,
                        }
                    )
                    unit_index += 1
            total_shop_units += n_units

        rec = BuildingRecord(
            fid=fid,
            source_ids=list(cand["source_ids"]),
            seed_u32=seed & 0xFFFFFFFF,
            archetype=archetype,
            roof_type=roof_type,
            footprint=ring,
            holes=[ring_cw([(float(p[0]), float(p[1])) for p in h]) for h in poly.interiors],
            centroid=(float(c.x), float(c.y)),
            area_m2=round(area, 2),
            height_m=round(height_m, 2),
            min_height_m=0.0,
            floors=int(floors),
            floor_height_m=round(floor_height, 2),
            height_source=height_source,
            usage=usage,
            facade_color=facade_color,
            roof_color=roof_color,
            facade_material=ARCH_MATERIAL.get(archetype, "painted_plaster"),
            street_front_edges=street_front_edges,
            shop_units=shop_units,
            detail_flags=detail_flags,
            landmark_override_id=landmark_override,
            owner_cell_id="",
            cell_ids=[],
            source=str(cand["source"]),
        )
        records.append(rec)
        archetype_hist[str(archetype)] += 1
        roof_hist[str(roof_type)] += 1
        floors_hist[str(floors)] += 1
        usage_hist[str(usage)] += 1

    # ---- Snap real OSM POIs onto nearest shop units ----
    # Build sorted candidate bays per POI, then assign greedily nearest-first
    # to unused bays (each POI/unit used at most once).
    used_units: set[tuple[int, int]] = set()
    poi_lists: list[tuple[float, dict[str, Any], list[tuple[float, int, int]]]] = []
    for poi in pois:
        px, pz = poi["pos"]
        cand: list[tuple[float, int, int]] = []
        for ue in unit_entries:
            ux, uz = ue["pos"]
            d = math.hypot(ux - px, uz - pz)
            if d <= 70.0:
                cand.append((d, ue["building_index"], ue["unit_index"]))
        if not cand:
            continue
        cand.sort(key=lambda t: (t[0], t[1], t[2]))
        poi_lists.append((cand[0][0], poi, cand[:40]))
    poi_lists.sort(key=lambda t: (t[0], str(t[1]["name"])))
    seen_poi_ids: set[str] = set()
    for _nearest, poi, cand in poi_lists:
        pid = str(poi["id"])
        if pid in seen_poi_ids:
            continue
        for d, bi, ui in cand:
            key = (bi, ui)
            if key in used_units:
                continue
            used_units.add(key)
            seen_poi_ids.add(pid)
            rec = records[bi]
            units = list(rec.shop_units)
            for idx, su in enumerate(units):
                if su.unit_index == ui:
                    units[idx] = su.model_copy(
                        update={
                            "sign_text": poi["name"],
                            "business_kind": poi["kind"],
                        }
                    )
                    break
            records[bi] = rec.model_copy(update={"shop_units": units})
            poi_assignments.append(
                {
                    "name": poi["name"],
                    "fid": records[bi].fid,
                    "unit_index": ui,
                    "distance_m": round(d, 1),
                    "business_kind": str(poi["kind"]),
                }
            )
            break

    stats.update(
        {
            "retained": len(records),
            "osm_added": sum(1 for r in records if r.source == "osm"),
            "archetype_histogram": dict(sorted(archetype_hist.items())),
            "roof_type_histogram": dict(sorted(roof_hist.items())),
            "floors_histogram": dict(sorted(floors_hist.items(), key=lambda kv: int(kv[0]))),
            "usage_histogram": dict(sorted(usage_hist.items())),
            "compound_count": len(compound_stats),
            "compound_members": sum(len(v) for v in comp_members.values()),
            "landmark_override_histogram": dict(sorted(landmark_hits.items())),
            "landmark_override_count": sum(landmark_hits.values()),
            "street_front_edge_count": total_front_edges,
            "shop_unit_count": sum(len(r.shop_units) for r in records),
            "poi_snapped_count": len(poi_assignments),
            "poi_assignments": poi_assignments,
            "sampler_cache_size": len(sampler._cache),
        }
    )
    return records, stats
