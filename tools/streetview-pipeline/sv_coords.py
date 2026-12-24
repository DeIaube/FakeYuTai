"""Coordinate helpers for Baidu Panorama station georeferencing.

The Baidu street-view ``sdata``/``qsdata`` APIs report station positions as
BD-09MC millimetre-free integer coordinates in *centimetres* (e.g.
``X = 1298630921, Y = 414041459`` -> ``(12986309.21, 4140414.59)`` metres).
To line those up with our compiled city IR (WGS-84 lon/lat projected through the
AEQD transform in ``tools/map-compiler/yutai_compiler/region.py``) we invert the
chain:

    BD09MC --(inverse Mercator polynomial)--> BD09
    BD09   --(bd09 -> gcj02)---------------> GCJ02
    GCJ02  --(iterative inverse of offset)-> WGS84
    WGS84  --(AEQD around region origin)--> local ENU (x east, z south, metres)

The conversion polynomials are the same ones verified in the probe session
(``/tmp/yutai-sv-probe/coords.py``), which round-trip a WGS84 point to within a
couple of metres against our compiled road centerlines.
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
MAP_COMPILER_DIR = REPO_ROOT / "tools" / "map-compiler"
if str(MAP_COMPILER_DIR) not in sys.path:
    sys.path.insert(0, str(MAP_COMPILER_DIR))

from yutai_compiler.region import local_to_wgs84, wgs84_to_local  # noqa: E402

PI = math.pi
X_PI = PI * 3000.0 / 180.0
A = 6378245.0
EE = 0.00669342162296594323

__all__ = [
    "bd09mc_to_local",
    "local_to_bd09mc",
    "bd09mc_to_wgs84",
    "wgs84_to_bd09mc",
    "wgs84_to_local",
    "local_to_wgs84",
]


def _out_of_china(lng: float, lat: float) -> bool:
    return not (73.66 < lng < 135.05 and 3.86 < lat < 53.55)


def _transform_lat(x: float, y: float) -> float:
    ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * PI) + 20.0 * math.sin(2.0 * x * PI)) * 2.0 / 3.0
    ret += (20.0 * math.sin(y * PI) + 40.0 * math.sin(y / 3.0 * PI)) * 2.0 / 3.0
    ret += (160.0 * math.sin(y / 12.0 * PI) + 320.0 * math.sin(y * PI / 30.0)) * 2.0 / 3.0
    return ret


def _transform_lng(x: float, y: float) -> float:
    ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * PI) + 20.0 * math.sin(2.0 * x * PI)) * 2.0 / 3.0
    ret += (20.0 * math.sin(x * PI) + 40.0 * math.sin(x / 3.0 * PI)) * 2.0 / 3.0
    ret += (150.0 * math.sin(x / 12.0 * PI) + 300.0 * math.sin(x / 30.0 * PI)) * 2.0 / 3.0
    return ret


def wgs84_to_gcj02(lng: float, lat: float) -> tuple[float, float]:
    if _out_of_china(lng, lat):
        return lng, lat
    dlat = _transform_lat(lng - 105.0, lat - 35.0)
    dlng = _transform_lng(lng - 105.0, lat - 35.0)
    radlat = lat / 180.0 * PI
    magic = math.sin(radlat)
    magic = 1 - EE * magic * magic
    sqrtmagic = math.sqrt(magic)
    dlat = (dlat * 180.0) / ((A * (1 - EE)) / (magic * sqrtmagic) * PI)
    dlng = (dlng * 180.0) / (A / sqrtmagic * math.cos(radlat) * PI)
    return lng + dlng, lat + dlat


def gcj02_to_wgs84(lng: float, lat: float) -> tuple[float, float]:
    """Iterative inverse of :func:`wgs84_to_gcj02`."""
    wlng, wlat = lng, lat
    for _ in range(30):
        glng, glat = wgs84_to_gcj02(wlng, wlat)
        dlng, dlat = glng - lng, glat - lat
        wlng -= dlng
        wlat -= dlat
        if abs(dlng) < 1e-12 and abs(dlat) < 1e-12:
            break
    return wlng, wlat


def gcj02_to_bd09(lng: float, lat: float) -> tuple[float, float]:
    z = math.sqrt(lng * lng + lat * lat) + 0.00002 * math.sin(lat * X_PI)
    theta = math.atan2(lat, lng) + 0.000003 * math.cos(lng * X_PI)
    return z * math.cos(theta) + 0.0065, z * math.sin(theta) + 0.006


def bd09_to_gcj02(lng: float, lat: float) -> tuple[float, float]:
    x = lng - 0.0065
    y = lat - 0.006
    z = math.sqrt(x * x + y * y) - 0.00002 * math.sin(y * X_PI)
    theta = math.atan2(y, x) - 0.000003 * math.cos(x * X_PI)
    return z * math.cos(theta), z * math.sin(theta)


# --- BD09 <-> BD09MC (Baidu Mercator, standard polynomial tables) -----------

_LLBAND = [75, 60, 45, 30, 15, 0]
_LL2MC = [
    [-0.0015702102444, 111320.7020616939, 1704480524535203.0, -10338987376042340.0, 26112667856603880.0, -35149669176653700.0, 26595700718403920.0, -10725012454188240.0, 1800819912950474.0, 82.5],
    [0.0008277824516172526, 111320.7020463578, 647795574.6671607, -4082003173.641316, 10774905663.51142, -15171875531.51559, 12053065338.62167, -5124939663.577472, 913311935.9512032, 67.5],
    [0.00337398766765, 111320.7020202162, 4481351.045890365, -23393751.19931662, 79682215.47186455, -115964993.2797253, 97236711.15602145, -43661946.33752821, 8477230.501135234, 52.5],
    [0.00220636496208, 111320.7020209128, 51751.86112841131, 3796837.749470245, 992013.7397791013, -1221952.21711287, 1340652.697009075, -620943.6990984312, 144416.9293806241, 37.5],
    [-0.0003441963504368392, 111320.7020576856, 278.2353980772752, 2485758.690035394, 6070.750963243378, 54821.18345352118, 9540.606633304236, -2710.55326746645, 1405.483844121726, 22.5],
    [-0.0003218135878613132, 111320.7020701615, 0.00369383431289, 823725.6402795718, 0.46104986909093, 2351.343141331292, 1.58060784298199, 8.77738589078284, 0.37238884252424, 7.45],
]
_MCBAND = [12890594.86, 8362377.87, 5591021.0, 3481989.83, 1678043.12, 0]
_MC2LL = [
    [1.410526172116255e-8, 0.00000898305509648872, -1.9939833816331, 200.9824383106796, -187.2403703815547, 91.6087516669843, -23.38765649603339, 2.57121317296198, -0.03801003308653, 17337981.2],
    [-7.435856389565537e-9, 0.000008983055097726239, -0.78625201886289, 96.32687599759846, -1.85204757529826, -59.36935905485877, 47.40033549296737, -16.50741931063887, 2.28786674699375, 10260144.86],
    [-3.030883460898826e-8, 0.00000898305509983578, 0.30071316287616, 59.74293618442277, 7.357984074871, -25.38371002664745, 13.45380521110908, -3.29883767235584, 0.32710905363475, 6856817.37],
    [-1.981981304930552e-8, 0.000008983055099779535, 0.03278182852591, 40.31678527705744, 0.65659298677277, -4.44255534477492, 0.85341911805263, 0.12923347998204, -0.04625736007561, 4482777.06],
    [3.09191371068437e-9, 0.000008983055096812155, 0.00006995724062, 23.10934304144901, -0.00023663490511, -0.6321817810242, -0.00663494467273, 0.03430082397953, -0.00466043876332, 2555164.4],
    [2.890871144776878e-9, 0.000008983055095805407, -3.068298e-8, 7.47137025468032, -0.00000353937994, -0.02145144861037, -0.00001234426596, 0.00010322952773, -0.00000323890364, 826088.5],
]


def _get_loop(x: float, a: float, b: float) -> float:
    while x > b:
        x -= b - a
    while x < a:
        x += b - a
    return x


def _convertor(x: float, y: float, factors: list[float]) -> tuple[float, float]:
    t = factors[0] + factors[1] * abs(x)
    c = abs(y) / factors[9]
    d = factors[2] + factors[3] * c + factors[4] * c**2 + factors[5] * c**3 + factors[6] * c**4 + factors[7] * c**5 + factors[8] * c**6
    return (t if x >= 0 else -t), (d if y >= 0 else -d)


def bd09_to_bd09mc(lng: float, lat: float) -> tuple[float, float]:
    lng = _get_loop(lng, -180.0, 180.0)
    lat = max(-74.0, min(74.0, lat))
    factors = _LL2MC[-1]
    for i, b in enumerate(_LLBAND):
        if lat >= b:
            factors = _LL2MC[i]
            break
    return _convertor(lng, lat, factors)


def bd09mc_to_bd09(mx: float, my: float) -> tuple[float, float]:
    factors = _MC2LL[-1]
    for i, b in enumerate(_MCBAND):
        if abs(my) >= b:
            factors = _MC2LL[i]
            break
    return _convertor(mx, my, factors)


# --- high-level helpers -----------------------------------------------------


def bd09mc_to_wgs84(mx: float, my: float) -> tuple[float, float]:
    """BD09MC metres -> WGS-84 (lon, lat)."""
    blng, blat = bd09mc_to_bd09(mx, my)
    glng, glat = bd09_to_gcj02(blng, blat)
    return gcj02_to_wgs84(glng, glat)


def wgs84_to_bd09mc(lon: float, lat: float) -> tuple[float, float]:
    """WGS-84 (lon, lat) -> BD09MC metres."""
    glng, glat = wgs84_to_gcj02(lon, lat)
    blng, blat = gcj02_to_bd09(glng, glat)
    return bd09_to_bd09mc(blng, blat)


def bd09mc_to_local(mx: float, my: float) -> tuple[float, float]:
    """BD09MC metres -> local ENU (x east, z south) in metres."""
    lon, lat = bd09mc_to_wgs84(mx, my)
    return wgs84_to_local(lon, lat)


def local_to_bd09mc(x_east: float, z_south: float) -> tuple[float, float]:
    """Local ENU (x east, z south) -> BD09MC metres."""
    lon, lat = local_to_wgs84(x_east, z_south)
    return wgs84_to_bd09mc(lon, lat)
