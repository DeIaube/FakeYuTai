"""Load the single source of truth for Yutai region config (config/region.toml).

Coordinate conventions
----------------------
* WGS-84 geographic coordinates (EPSG:4326), lon/lat in degrees.
* Local planar coordinates derived from an azimuthal-equidistant (AEQD)
  projection centred on ``origin_wgs84`` from ``config/region.toml``:
    - ``x`` = metres East
    - ``z`` = metres South  (Three.js world: +Y = Up, -Z = North)
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Any

import tomllib

REPO_ROOT = Path(__file__).resolve().parents[3]
REGION_TOML_PATH = REPO_ROOT / "config" / "region.toml"


@lru_cache(maxsize=1)
def load_region(path: str | Path | None = None) -> dict[str, Any]:
    """Return the parsed region.toml dictionary (cached)."""
    p = Path(path) if path is not None else REGION_TOML_PATH
    with p.open("rb") as fh:
        return tomllib.load(fh)


def bbox_tuple(box: dict[str, float]) -> tuple[float, float, float, float]:
    """Return (min_lon, min_lat, max_lon, max_lat) for a TOML bbox table."""
    return (box["min_lon"], box["min_lat"], box["max_lon"], box["max_lat"])


def overpass_bbox(box: dict[str, float]) -> str:
    """Overpass bbox literal: (south,west,north,east)."""
    return f'{box["min_lat"]},{box["min_lon"]},{box["max_lat"]},{box["max_lon"]}'


@lru_cache(maxsize=4)
def _transformer(origin: tuple[float, float]):
    from pyproj import Transformer

    lon0, lat0 = origin
    aeqd = f"+proj=aeqd +lat_0={lat0} +lon_0={lon0} +datum=WGS84 +units=m +no_defs"
    return Transformer.from_crs("EPSG:4326", aeqd, always_xy=True)


def wgs84_to_local(lon: float, lat: float, region: dict[str, Any] | None = None) -> tuple[float, float]:
    """Project (lon, lat) to local metres -> (x_east, z_south)."""
    region = region or load_region()
    o = region["origin_wgs84"]
    tf = _transformer((float(o["lon"]), float(o["lat"])))
    x_east, y_north = tf.transform(lon, lat)
    return (x_east, -y_north)


@lru_cache(maxsize=4)
def _inverse_transformer(origin: tuple[float, float]):
    from pyproj import Transformer

    lon0, lat0 = origin
    aeqd = f"+proj=aeqd +lat_0={lat0} +lon_0={lon0} +datum=WGS84 +units=m +no_defs"
    return Transformer.from_crs(aeqd, "EPSG:4326", always_xy=True)


def local_to_wgs84(x_east: float, z_south: float, region: dict[str, Any] | None = None) -> tuple[float, float]:
    """Inverse of :func:`wgs84_to_local` -> (lon, lat)."""
    region = region or load_region()
    o = region["origin_wgs84"]
    inv = _inverse_transformer((float(o["lon"]), float(o["lat"])))
    lon, lat = inv.transform(x_east, -z_south)
    return (lon, lat)


def meters_per_degree(region: dict[str, Any] | None = None) -> tuple[float, float]:
    """Approximate (m/deg lon, m/deg lat) at the origin latitude."""
    import math

    region = region or load_region()
    lat0 = math.radians(float(region["origin_wgs84"]["lat"]))
    m_per_deg_lat = 111132.92 - 559.82 * math.cos(2 * lat0) + 1.175 * math.cos(4 * lat0)
    m_per_deg_lon = 111412.84 * math.cos(lat0) - 93.5 * math.cos(3 * lat0)
    return (m_per_deg_lon, m_per_deg_lat)
