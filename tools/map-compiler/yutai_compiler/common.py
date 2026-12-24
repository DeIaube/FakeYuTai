"""Shared geometry / hashing / quantisation helpers for the Yutai map compiler.

All internal geometry is expressed in local planar metres ``(x_east, z_south)``
(see ``region.py``). Shapely operates directly on that plane.
"""

from __future__ import annotations

import math
from functools import lru_cache
from typing import Any, Iterable, Sequence

import xxhash
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Polygon
from shapely.geometry.base import BaseGeometry

from .region import load_region, _transformer

Point2 = tuple[float, float]
PlanarXYT = list[float]
MASK32 = 0xFFFFFFFF


def clamp_num(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


# --------------------------------------------------------------------------- #
# Projection (batched)
# --------------------------------------------------------------------------- #
@lru_cache(maxsize=1)
def _origin() -> tuple[float, float]:
    region = load_region()
    o = region["origin_wgs84"]
    return (float(o["lon"]), float(o["lat"]))


def project_coords(coords: Iterable[Sequence[float]]) -> list[Point2]:
    """Batch-project WGS-84 (lon, lat) pairs to local (x_east, z_south)."""
    pts = list(coords)
    if not pts:
        return []
    tf = _transformer(_origin())
    lons = [float(p[0]) for p in pts]
    lats = [float(p[1]) for p in pts]
    xs, ys = tf.transform(lons, lats)
    return [(float(x), float(-y)) for x, y in zip(xs, ys)]


def project_point(lon: float, lat: float) -> Point2:
    return project_coords([(lon, lat)])[0]


def inverse_many(coords: Iterable[Point2]) -> list[tuple[float, float]]:
    """Project local (x_east, z_south) back to WGS-84 (lon, lat)."""
    from .region import _inverse_transformer

    pts = list(coords)
    if not pts:
        return []
    inv = _inverse_transformer(_origin())
    xs = [float(p[0]) for p in pts]
    ys = [float(-p[1]) for p in pts]
    lons, lats = inv.transform(xs, ys)
    return [(float(a), float(b)) for a, b in zip(lons, lats)]


def project_ring(ring: Iterable[Sequence[float]]) -> list[Point2]:
    return project_coords([(c[0], c[1]) for c in ring])


# --------------------------------------------------------------------------- #
# Deterministic hashing / RNG
# --------------------------------------------------------------------------- #
def hash32(text: str) -> int:
    return xxhash.xxh32(str(text).encode("utf-8")).intdigest() & MASK32


def hash64_hex(text: str) -> str:
    return xxhash.xxh64(str(text).encode("utf-8")).hexdigest()


class HashRng:
    """Tiny deterministic PRNG seeded from xxhash32."""

    def __init__(self, seed: Any):
        self.state = seed if isinstance(seed, int) else hash32(str(seed))
        self.state &= MASK32

    def next_u32(self) -> int:
        a = (self.state + 0x6D2B79F5) & MASK32
        self.state = a
        t = a
        t = ((t ^ (t >> 15)) * (t | 1)) & MASK32
        t ^= (t + (((t ^ (t >> 7)) * (t | 61)) & MASK32)) & MASK32
        return ((t ^ (t >> 14)) & MASK32)

    def random(self) -> float:
        return self.next_u32() / 4294967296.0

    def uniform(self, lo: float, hi: float) -> float:
        return lo + (hi - lo) * self.random()

    def randint(self, lo: int, hi: int) -> int:
        """Inclusive integer range."""
        if hi <= lo:
            return lo
        return lo + (self.next_u32() % (hi - lo + 1))

    def choice(self, seq: Sequence[Any]) -> Any:
        return seq[self.next_u32() % len(seq)]


# --------------------------------------------------------------------------- #
# Geometry helpers
# --------------------------------------------------------------------------- #
def signed_area_2(ring: Sequence[Point2]) -> float:
    """Shoelace signed area in (x, z) plane; positive = CCW."""
    s = 0.0
    n = len(ring)
    for i in range(n):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return 0.5 * s


def dedupe_ring(ring: Sequence[Sequence[float]], eps: float = 1e-6) -> list[Point2]:
    out: list[Point2] = []
    for p in ring:
        x, y = float(p[0]), float(p[1])
        if out and abs(out[-1][0] - x) <= eps and abs(out[-1][1] - y) <= eps:
            continue
        out.append((x, y))
    if len(out) > 1 and abs(out[0][0] - out[-1][0]) <= eps and abs(out[0][1] - out[-1][1]) <= eps:
        out.pop()
    return out


def ring_ccw(ring: Sequence[Sequence[float]]) -> list[Point2]:
    pts = dedupe_ring(ring)
    if signed_area_2(pts) < 0:
        pts.reverse()
    return pts


def ring_cw(ring: Sequence[Sequence[float]]) -> list[Point2]:
    pts = dedupe_ring(ring)
    if signed_area_2(pts) > 0:
        pts.reverse()
    return pts


def tuple_ring(ring: Iterable[Sequence[float]]) -> list[Point2]:
    return [(float(p[0]), float(p[1])) for p in ring]


def polygon_to_record(geom: Polygon, *, ccw: bool = True) -> tuple[list[Point2], list[list[Point2]]]:
    """Return (exterior, holes) of a Polygon as planar tuples."""
    ext = (ring_ccw if ccw else ring_cw)(list(geom.exterior.coords)[:-1])
    holes = [ring_cw(list(h.coords)[:-1]) for h in geom.interiors]
    return ext, holes


def iter_polygons(geom: BaseGeometry | None) -> list[Polygon]:
    if geom is None or geom.is_empty:
        return []
    if isinstance(geom, Polygon):
        return [geom]
    if isinstance(geom, MultiPolygon):
        return [g for g in geom.geoms if isinstance(g, Polygon) and not g.is_empty]
    if hasattr(geom, "geoms"):
        out: list[Polygon] = []
        for sub in geom.geoms:
            out.extend(iter_polygons(sub))
        return out
    return []


def iter_lines(geom: BaseGeometry | None) -> list[LineString]:
    if geom is None or geom.is_empty:
        return []
    t = geom.geom_type
    if t in ("LineString", "LinearRing"):
        return [geom]  # type: ignore[list-item]
    if isinstance(geom, MultiLineString):
        return [g for g in geom.geoms if not g.is_empty]
    if hasattr(geom, "geoms"):
        out: list[LineString] = []
        for sub in geom.geoms:
            out.extend(iter_lines(sub))
        return out
    return []


def largest_polygon(geom: BaseGeometry | None) -> Polygon | None:
    polys = iter_polygons(geom)
    if not polys:
        return None
    return max(polys, key=lambda p: p.area)


def clean_polygon(poly: Polygon) -> Polygon | None:
    if poly is None or poly.is_empty:
        return None
    if not poly.is_valid:
        poly = poly.buffer(0)
    polys = iter_polygons(poly)
    if not polys:
        return None
    return max(polys, key=lambda p: p.area)


def point_at_distance(line: LineString, dist: float) -> tuple[Point2, Point2]:
    """Return (point, unit tangent) at arc-length ``dist`` along ``line``."""
    total = line.length
    d = max(0.0, min(total, dist))
    p = line.interpolate(d)
    eps = 0.5
    p0 = line.interpolate(max(0.0, d - eps))
    p1 = line.interpolate(min(total, d + eps))
    dx = p1.x - p0.x
    dz = p1.y - p0.y
    ln = math.hypot(dx, dz) or 1.0
    return (p.x, p.y), (dx / ln, dz / ln)


def resample_line(line: LineString, step: float = 5.0) -> list[Point2]:
    """Resample a line at roughly ``step`` metres (keeps both endpoints)."""
    total = line.length
    if total <= 0:
        return []
    if total <= step:
        return [(c[0], c[1]) for c in line.coords]
    n = max(2, int(math.ceil(total / step)))
    pts: list[Point2] = []
    for i in range(n + 1):
        d = total * i / n
        p = line.interpolate(d)
        pts.append((p.x, p.y))
    return pts


def line_substring(line: LineString, d0: float, d1: float) -> list[Point2]:
    length = line.length
    d0 = max(0.0, min(length, d0))
    d1 = max(0.0, min(length, d1))
    if d1 <= d0 + 1e-6:
        return []
    if d0 <= 1e-6 and d1 >= length - 1e-6:
        return [(c[0], c[1]) for c in line.coords]
    n = max(1, int(math.ceil((d1 - d0) / 6.0)))
    out: list[Point2] = []
    for i in range(n + 1):
        p = line.interpolate(d0 + (d1 - d0) * i / n)
        out.append((p.x, p.y))
    return out


def round_xy(pts: Iterable[Sequence[float]], nd: int = 2) -> list[list[float]]:
    return [[round(float(p[0]), nd), round(float(p[1]), nd)] for p in pts]


def round_ring_closed(ring: Sequence[Sequence[float]], nd: int = 2) -> list[PlanarXYT]:
    out = round_xy(ring, nd)
    if out and out[0] != out[-1]:
        out.append(list(out[0]))
    return out  # type: ignore[return-value]


def closest_point_on_line(line: LineString, pt: Point2) -> tuple[float, float, float]:
    """Return (distance, closest_x, closest_y) from ``pt`` to ``line``."""
    from shapely.geometry import Point

    d = line.distance(Point(pt))
    p = line.interpolate(line.project(Point(pt)))
    return d, p.x, p.y


def quantize_value(v: float, nd: int = 2) -> float:
    return round(float(v), nd)


def quantize_obj(obj: Any, nd: int = 2) -> Any:
    """Recursively round floats for compact deterministic JSON output.

    Planar coordinates use ``nd`` decimals (default 0.01 m); geographic lon/lat
    coordinates keep 7 decimals and angles 4 decimals.
    """
    precise_keys = {"lon", "lat", "lon_0", "lat_0", "min_lon", "min_lat", "max_lon", "max_lat"}
    if isinstance(obj, bool) or obj is None or isinstance(obj, (int, str)):
        return obj
    if isinstance(obj, float):
        return round(obj, nd)
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for k, v in obj.items():
            if k in ("wgs84", "core_bbox_wgs84", "horizon_bbox_wgs84", "origin_wgs84"):
                out[k] = quantize_obj(v, 7)
            elif k in precise_keys:
                out[k] = quantize_obj(v, 7)
            elif k in ("rot_y_rad", "yaw_rad"):
                out[k] = quantize_obj(v, 4)
            elif k == "centerline_y":
                out[k] = quantize_obj(v, 3)
            else:
                out[k] = quantize_obj(v, nd)
        return out
    if isinstance(obj, (list, tuple)):
        return [quantize_obj(v, nd) for v in obj]
    return obj
