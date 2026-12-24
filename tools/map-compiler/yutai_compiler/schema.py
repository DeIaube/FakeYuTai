"""City IR v1 contract for the Yutai 3D cycling demo (Pydantic v2).

This module is the single source of truth for the City IR v1 schema.
``tools/map-compiler/scripts/export_schema_ts.py`` introspects these models and
emits ``src/ir/schema.d.ts`` for the TypeScript front-end. Do not hand-edit the
generated ``.d.ts``.

Coordinate conventions (mirrors ``config/region.toml``):
    * WGS-84 (``EPSG:4326``) for all geographic anchors / provenance.
    * Local planar metres in Three.js world space: ``+X = East``, ``+Y = Up``,
      ``-Z = North`` (so ``+Z`` points South). A ``PlanarXY`` tuple is
      ``[x_east_m, z_south_m]``.
    * Elevation datum: ground = 0.00 m, curb/block = +0.15 m,
      water surface = -1.80 m, riverbed = -3.20 m.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

SCHEMA_VERSION: Literal["1.0.0"] = "1.0.0"
SCHEMA_ID: str = "https://bike-around-yutai.local/schemas/city-ir-1.0.0.json"
GRID_STEP_M: int = 250
COORDINATE_SYSTEM: str = "+X=East, +Y=Up, -Z=North (Three.js right-handed)"

# [x_east_m, z_south_m] in local planar metres
PlanarXY = tuple[float, float]


class StrictModel(BaseModel):
    """Base model: forbid unknown keys so contracts stay tight."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)


# --------------------------------------------------------------------------- #
# Enums
# --------------------------------------------------------------------------- #
class RoadClass(StrEnum):
    """Normalised road functional class (OSM / Overture mapped to one scale)."""

    MOTORWAY = "motorway"
    TRUNK = "trunk"
    PRIMARY = "primary"
    SECONDARY = "secondary"
    TERTIARY = "tertiary"
    UNCLASSIFIED = "unclassified"
    RESIDENTIAL = "residential"
    LIVING_STREET = "living_street"
    SERVICE = "service"
    PEDESTRIAN = "pedestrian"
    CYCLEWAY = "cycleway"
    FOOTWAY = "footway"
    PATH = "path"
    TRACK = "track"
    STEPS = "steps"
    OTHER = "other"


class RoadProfileId(StrEnum):
    """Street cross-section template id, see ``data/reference/street_profiles.json``."""

    ARTERIAL_4LANE = "arterial_4lane"
    OLD_TOWN_COMMERCIAL = "old_town_commercial"
    SECONDARY_BRANCH = "secondary_branch"
    RIVERSIDE_TRAIL_ALLEY = "riverside_trail_alley"
    CUSTOM = "custom"


class IntersectionKind(StrEnum):
    JUNCTION = "junction"
    SIGNALIZED = "signalized"
    ROUNDABOUT = "roundabout"
    BRIDGE_HEAD = "bridge_head"
    GATEWAY = "gateway"


class WaterKind(StrEnum):
    RIVER = "river"
    CANAL = "canal"
    DITCH = "ditch"
    STREAM = "stream"
    POND = "pond"
    LAKE = "lake"
    RESERVOIR = "reservoir"
    BASIN = "basin"
    UNKNOWN = "unknown"


class WaterSurface(StrEnum):
    POLYGON = "polygon"
    LINE = "line"


class LandUse(StrEnum):
    RESIDENTIAL = "residential"
    COMMERCIAL = "commercial"
    MIXED = "mixed"
    INDUSTRIAL = "industrial"
    PUBLIC = "public"
    EDUCATION = "education"
    MEDICAL = "medical"
    PARK = "park"
    PLAZA = "plaza"
    WATER = "water"
    AGRICULTURAL = "agricultural"
    OTHER = "other"


class BuildingArchetype(StrEnum):
    """Procedural facade/assembly archetype for 鲁西南县城 buildings."""

    STREET_SHOPHOUSE = "street_shophouse"  # 临街 2–6 层底商板楼
    HIGHRISE_RESIDENTIAL = "highrise_residential"  # 新建真石漆高层小区
    CIVIC_COMPOUND = "civic_compound"  # 公建大院（政府/学校/医院）
    OLD_TOWN_HOUSE = "old_town_house"  # 老城自建民居
    RIVERSIDE_PAVILION = "riverside_pavilion"  # 滨河公园配套/亭廊
    INDUSTRIAL_WAREHOUSE = "industrial_warehouse"  # 厂房/仓库
    COMMERCIAL_MALL = "commercial_mall"  # 商场/综合体
    GENERIC = "generic"


class RoofType(StrEnum):
    FLAT = "flat"
    PITCHED = "pitched"
    GABLED = "gabled"
    HIPPED = "hipped"
    SHED = "shed"
    UNKNOWN = "unknown"


class HeightSource(StrEnum):
    OVERTURE = "overture"
    CNBH_10M = "cnbh_10m"
    GLOBFP_3D = "3d_globfp"
    RULE_DERIVED = "rule_derived"
    BAIDU_PANORAMA_SAMPLE = "baidu_panorama_sample"
    MANUAL_OVERRIDE = "manual_override"
    LANDMARK = "landmark"


class BuildingUsage(StrEnum):
    RESIDENTIAL = "residential"
    COMMERCIAL = "commercial"
    MIXED = "mixed"
    PUBLIC = "public"
    INDUSTRIAL = "industrial"
    EDUCATION = "education"
    MEDICAL = "medical"
    OTHER = "other"


class DetailFlag(StrEnum):
    """Small procedural facade/roof detail toggles (replaces ad-hoc booleans)."""

    AC_UNIT = "ac_unit"
    SECURITY_GRILLE = "security_grille"
    ROLL_UP_DOOR = "roll_up_door"
    SHOP_SIGN = "shop_sign"
    AWNING = "awning"
    BALCONY = "balcony"
    SATELLITE_DISH = "satellite_dish"
    SOLAR_WATER_HEATER = "solar_water_heater"
    WATER_TANK = "water_tank"
    SCAFFOLD = "scaffold"
    ROOFTOP_ADDON = "rooftop_addon"


class ShopBusinessKind(StrEnum):
    """Local high-frequency storefront businesses (鲁西南县城业态)."""

    CRAYFISH_RESTAURANT = "crayfish_restaurant"  # 龙虾馆
    YUTAI_RICE_SHOP = "yutai_rice_shop"  # 鱼台大米
    MUTTON_SOUP_SHOP = "mutton_soup_shop"  # 羊肉汤 / 糁汤馆
    SUPERMARKET = "supermarket"  # 超市
    PHARMACY = "pharmacy"  # 药房
    HARDWARE_STORE = "hardware_store"  # 五金建材
    BARBER_SHOP = "barber_shop"  # 理发店
    EBIKE_DEALER = "ebike_dealer"  # 电动车行
    CONVENIENCE_STORE = "convenience_store"
    RESTAURANT = "restaurant"
    CLOTHING_STORE = "clothing_store"
    OTHER = "other"


class LandmarkCategory(StrEnum):
    CIVIC_SQUARE = "civic_square"
    BRIDGE = "bridge"
    GOVERNMENT = "government"
    CULTURAL_CENTER = "cultural_center"
    COMMERCIAL = "commercial"
    PARK = "park"
    SCHOOL = "school"
    HOSPITAL = "hospital"
    TRANSPORT = "transport"
    OTHER = "other"


class PropType(StrEnum):
    STREET_TREE = "street_tree"
    STREET_LAMP = "street_lamp"
    TRAFFIC_SIGNAL = "traffic_signal"
    BUS_STOP = "bus_stop"
    BENCH = "bench"
    TRASH_BIN = "trash_bin"
    BOLLARD = "bollard"
    RAILING = "railing"
    ROAD_SIGN = "road_sign"
    PARKED_BIKE = "parked_bike"
    PARKED_CAR = "parked_car"
    CYCLE_RACK = "cycle_rack"
    PLANTER = "planter"
    OTHER = "other"


# --------------------------------------------------------------------------- #
# Geometry / header primitives
# --------------------------------------------------------------------------- #
class OriginWGS84(StrictModel):
    """Local coordinate origin: 孝贤广场中心."""

    lon: float = Field(description="Longitude in WGS-84 degrees.")
    lat: float = Field(description="Latitude in WGS-84 degrees.")
    alt: float = Field(default=0.0, description="Origin altitude in metres.")


class Wgs84Point(StrictModel):
    lon: float
    lat: float


class BBoxWGS84(StrictModel):
    min_lon: float
    min_lat: float
    max_lon: float
    max_lat: float

    @model_validator(mode="after")
    def _check_order(self) -> "BBoxWGS84":
        if not (self.min_lon < self.max_lon and self.min_lat < self.max_lat):
            raise ValueError("invalid WGS84 bbox ordering")
        return self


class BBoxLocal(StrictModel):
    """Axis-aligned local bounds in metres: x = east, z = south."""

    min_x: float
    min_z: float
    max_x: float
    max_z: float

    @model_validator(mode="after")
    def _check_order(self) -> "BBoxLocal":
        if not (self.min_x < self.max_x and self.min_z < self.max_z):
            raise ValueError("invalid local bbox ordering")
        return self


class ProjectionInfo(StrictModel):
    """WGS-84 -> local planar metres (x east, z south)."""

    method: Literal["aeqd"] = "aeqd"
    lon_0: float = Field(description="Central meridian (origin longitude), degrees.")
    lat_0: float = Field(description="Latitude of origin, degrees.")
    datum: str = "WGS84"
    units: Literal["m"] = "m"
    z_convention: str = Field(
        default="z_south = -north_m; Three.js world -Z = North",
        description="How projected northings map to Three.js +Z.",
    )


class ElevationLevels(StrictModel):
    """Vertical datum levels in metres (Y axis)."""

    ground_m: float = 0.0
    curb_m: float = 0.15
    water_surface_m: float = -1.80
    riverbed_m: float = -3.20


class GridSpec(StrictModel):
    """250 m logical grid definition (render ownership + collision redundancy)."""

    step_m: int = GRID_STEP_M
    anchor: Literal["horizon_min_corner"] = "horizon_min_corner"
    cols: int = Field(ge=1)
    rows: int = Field(ge=1)
    origin_local: PlanarXY = Field(description="South-west grid corner [x_east, z_south] in metres.")
    bounds_local: BBoxLocal


class CityIRStats(StrictModel):
    grid_cells: int
    roads: int
    intersections: int
    water: int
    blocks: int
    buildings: int
    landmarks: int
    prop_batches: int
    total_building_area_m2: float


class CityIRHeader(StrictModel):
    """Top-level metadata for a compiled City IR bundle."""

    schema_version: Literal["1.0.0"] = SCHEMA_VERSION
    ir_id: str = Field(description="Stable id of this compiled IR artifact, e.g. 'yutai-cityir-v1'.")
    city: str = Field(description="City / county name, e.g. '鱼台县'.")
    province: str = Field(default="山东省")
    prefecture: str = Field(default="济宁市")
    generated_at: str = Field(description="ISO-8601 timestamp when the IR was compiled.")
    generator: str = Field(description="Compiler name + version.")
    crs_source: str = "EPSG:4326"
    crs_utm: str = "EPSG:32650"
    coordinate_system: str = COORDINATE_SYSTEM
    units: Literal["meters"] = "meters"
    origin_wgs84: OriginWGS84
    projection: ProjectionInfo
    core_bbox_wgs84: BBoxWGS84
    horizon_bbox_wgs84: BBoxWGS84
    core_bounds_local: BBoxLocal
    horizon_bounds_local: BBoxLocal
    grid: GridSpec
    elevation_levels: ElevationLevels
    slice_corridor_id: str = Field(description="Id of the 1.14 km vertical slice corridor in config/region.toml.")
    stats: CityIRStats
    source_manifest: str = "data/raw/manifest.json"
    content_checksum_xxh64: str | None = Field(
        default=None, description="Optional xxh64 hex digest of the canonical IR payload."
    )
    notes: list[str] = Field(default_factory=list)


# --------------------------------------------------------------------------- #
# Grid index
# --------------------------------------------------------------------------- #
class GridCellIndex(StrictModel):
    """One 250 m logical grid cell.

    * ``render_owner_ids``: renderer unique ownership — every feature is owned
      (and rendered) by exactly one cell, chosen deterministically from its
      centroid / representative point, so no geometry is drawn twice.
    * ``collision_overlap_ids``: collision broad-phase redundancy — every
      feature whose footprint / centerline intersects this cell (a superset of
      ``render_owner_ids`` so colliders near cell borders still resolve).
    """

    cell_id: str = Field(description="Deterministic id, e.g. 'gc_c04_r07'.")
    col: int = Field(ge=0)
    row: int = Field(ge=0)
    bounds_local: BBoxLocal
    center_local: PlanarXY
    is_core: bool = Field(description="True when the cell intersects the 2.00 × 2.34 km core bbox.")
    render_owner_ids: list[str] = Field(default_factory=list)
    collision_overlap_ids: list[str] = Field(default_factory=list)
    neighbor_cell_ids: list[str] = Field(default_factory=list)


# --------------------------------------------------------------------------- #
# Roads & intersections
# --------------------------------------------------------------------------- #
class RoadRecord(StrictModel):
    id: str
    name: str | None = None
    road_class: RoadClass
    profile_id: RoadProfileId = Field(description="Street cross-section template in data/reference/street_profiles.json.")
    lanes: int | None = Field(default=None, ge=1, description="Total motor lanes (both directions).")
    width_m: float = Field(gt=0, description="Carriageway width (m).")
    oneway: bool = False
    bridge: bool = False
    tunnel: bool = False
    surface: str | None = None
    layer: int = 0
    centerline: list[PlanarXY] = Field(min_length=2, description="Polyline of [x_east, z_south] local metres.")
    length_m: float = Field(gt=0)
    intersection_ids: list[str] = Field(default_factory=list)
    owner_cell_id: str
    cell_ids: list[str] = Field(description="All grid cells the road passes through (collision redundancy).")
    source_ids: list[str] = Field(default_factory=list)
    centerline_y: list[float] | None = Field(
        default=None,
        description="Per-vertex Y elevation (m) matching centerline, including raised-cosine bridge approaches.",
    )
    bike_lane_w: float | None = Field(default=None, ge=0, description="Non-motorised lane width per side (m).")
    sidewalk_w: float | None = Field(default=None, ge=0, description="Sidewalk width per side (m).")
    has_guardrail: bool | None = Field(default=None, description="True when a median / bridge guardrail is present.")
    has_median: bool | None = Field(default=None, description="True when a physical median strip exists.")


class IntersectionRecord(StrictModel):
    id: str
    osm_node_id: str | None = None
    name: str | None = None
    kind: IntersectionKind = IntersectionKind.JUNCTION
    position: PlanarXY
    wgs84: Wgs84Point
    road_ids: list[str] = Field(default_factory=list)
    degree: int = Field(ge=0, description="Number of connected road arms.")
    has_signal: bool = False
    owner_cell_id: str
    polygon: list[PlanarXY] | None = Field(
        default=None, description="Closed junction envelope polygon after rounded-corner chamfering (PSLG)."
    )
    elevation_m: float | None = Field(default=None, description="Junction deck elevation in metres.")


# --------------------------------------------------------------------------- #
# Water & blocks
# --------------------------------------------------------------------------- #
class WaterRecord(StrictModel):
    id: str
    name: str | None = None
    water_kind: WaterKind = WaterKind.UNKNOWN
    surface: WaterSurface
    polygon: list[PlanarXY] | None = Field(default=None, description="Outer ring when surface='polygon'.")
    holes: list[list[PlanarXY]] = Field(default_factory=list)
    centerline: list[PlanarXY] | None = Field(default=None, description="Centerline when surface='line'.")
    width_m: float | None = Field(default=None, description="Nominal channel width (m) when known.")
    bank_width_m: float | None = None
    water_level_m: float = -1.80
    riverbed_m: float = -3.20
    bridge_road_ids: list[str] = Field(default_factory=list)
    embankment: bool = False
    intermittent: bool = False
    owner_cell_id: str
    cell_ids: list[str] = Field(default_factory=list)
    source_ids: list[str] = Field(default_factory=list)
    railing_chains: list[list[PlanarXY]] | None = Field(
        default=None, description="Embankment railing polylines with bridge crossing openings removed."
    )


class BlockRecord(StrictModel):
    """Street block / land-use parcel used for ground materials and zoning."""

    id: str
    name: str | None = None
    land_use: LandUse = LandUse.OTHER
    polygon: list[PlanarXY] = Field(min_length=3)
    holes: list[list[PlanarXY]] = Field(default_factory=list)
    area_m2: float = Field(gt=0)
    road_ids: list[str] = Field(default_factory=list)
    building_ids: list[str] = Field(default_factory=list)
    landmark_ids: list[str] = Field(default_factory=list)
    owner_cell_id: str
    cell_ids: list[str] = Field(default_factory=list)
    wall_chains: list[list[PlanarXY]] | None = Field(
        default=None, description="Compound perimeter wall polylines with gate openings cut out."
    )


# --------------------------------------------------------------------------- #
# Buildings
# --------------------------------------------------------------------------- #
class StreetFrontEdge(StrictModel):
    """A building footprint edge that fronts a street (for shopfront generation)."""

    edge_index: int = Field(ge=0, description="Index of ring vertex i for edge ring[i] -> ring[i+1].")
    road_id: str | None = None
    road_name: str | None = None
    facing_deg: float = Field(description="Outward normal azimuth in degrees: 0=N, 90=E, 180=S, 270=W.")
    frontage_m: float = Field(gt=0)
    setback_m: float = Field(default=0.0, ge=0)
    has_shopfront: bool = False
    shop_units: int = Field(default=0, ge=0)


class ShopUnit(StrictModel):
    """Deterministic storefront bay on a street-front edge."""

    unit_index: int = Field(ge=0)
    front_edge_index: int = Field(ge=0)
    width_m: float = Field(gt=0)
    business_kind: ShopBusinessKind = ShopBusinessKind.OTHER
    sign_text: str | None = None
    sign_seed_u32: int = Field(ge=0, le=0xFFFFFFFF)


class BuildingRecord(StrictModel):
    """One building footprint + deterministic procedural assembly parameters."""

    fid: str = Field(description="Stable feature id within City IR (e.g. 'bld_000123').")
    source_ids: list[str] = Field(default_factory=list, description="Original Overture / OSM ids.")
    seed_u32: int = Field(ge=0, le=0xFFFFFFFF, description="Deterministic 32-bit seed for procedural facade assembly.")
    archetype: BuildingArchetype = BuildingArchetype.GENERIC
    roof_type: RoofType = RoofType.UNKNOWN
    footprint: list[PlanarXY] = Field(min_length=3, description="Outer ring, CCW in (x east, z south) plane.")
    holes: list[list[PlanarXY]] = Field(default_factory=list)
    centroid: PlanarXY
    area_m2: float = Field(gt=0)
    height_m: float = Field(gt=0)
    min_height_m: float = Field(default=0.0, ge=0)
    floors: int = Field(ge=1)
    floor_height_m: float = Field(gt=0, default=3.0)
    height_source: HeightSource = HeightSource.RULE_DERIVED
    usage: BuildingUsage = BuildingUsage.OTHER
    facade_color: str | None = Field(default=None, description="Hex colour '#RRGGBB'.")
    roof_color: str | None = Field(default=None, description="Hex colour '#RRGGBB'.")
    facade_material: str | None = None
    street_front_edges: list[StreetFrontEdge] = Field(default_factory=list)
    shop_units: list[ShopUnit] = Field(default_factory=list)
    detail_flags: list[DetailFlag] = Field(default_factory=list)
    landmark_override_id: str | None = Field(
        default=None, description="If set, this building is replaced by the landmark spec with this id."
    )
    owner_cell_id: str = Field(description="Unique render-ownership cell id.")
    cell_ids: list[str] = Field(default_factory=list, description="All grid cells overlapped by the footprint (collision).")
    source: str = Field(default="overture", description="Primary data source tag.")


# --------------------------------------------------------------------------- #
# Landmarks
# --------------------------------------------------------------------------- #
class LandmarkRecord(StrictModel):
    """Custom-modeled landmark anchored to real coordinates."""

    id: str = Field(description="Matches id in data/reference/landmark_specs.json.")
    name: str
    name_en: str | None = None
    category: LandmarkCategory = LandmarkCategory.OTHER
    wgs84: Wgs84Point
    position: PlanarXY
    footprint: list[PlanarXY] | None = None
    height_m: float = Field(gt=0)
    spec_ref: str = Field(description="Reference path inside landmark_specs.json, e.g. 'landmarks[0]'.")
    geometry_module: str = Field(description="Front-end custom 3D module key.")
    priority: int = Field(ge=1, le=10, default=5, description="1 = highest LOD priority.")
    tags: list[str] = Field(default_factory=list)
    owner_cell_id: str
    cell_ids: list[str] = Field(default_factory=list)
    yaw_rad: float | None = Field(default=None, description="Landmark model yaw rotation (radians, around +Y).")
    carve_radius_m: float | None = Field(
        default=None, description="Clearance radius (m) carved out of procedural buildings for this landmark."
    )


# --------------------------------------------------------------------------- #
# Props (structure-of-arrays instanced batches)
# --------------------------------------------------------------------------- #
class PropBatchSOA(StrictModel):
    """Structure-of-arrays batch for instanced props (trees, lamps, bikes...)."""

    batch_id: str
    prop_type: PropType
    archetype: str = Field(description="Model/mesh variant key inside the prop library.")
    owner_cell_id: str
    cell_ids: list[str] = Field(default_factory=list)
    count: int = Field(ge=0)
    px: list[float] = Field(default_factory=list, description="East metres (world X) per instance.")
    py: list[float] = Field(default_factory=list, description="Up metres (world Y) per instance.")
    pz: list[float] = Field(default_factory=list, description="South metres (world Z) per instance.")
    rot_y_rad: list[float] = Field(default_factory=list)
    scale: list[float] = Field(default_factory=list)
    seed_u32: list[int] = Field(default_factory=list)
    color_index: list[int] = Field(default_factory=list)
    flags: list[int] = Field(default_factory=list, description="Per-instance bit flags (variant toggles).")
    labels: list[str] | None = Field(
        default=None, description="Optional per-instance text labels (e.g. road_sign road names)."
    )

    @model_validator(mode="after")
    def _check_soa_lengths(self) -> "PropBatchSOA":
        expected = self.count
        for name in ("px", "py", "pz", "rot_y_rad", "scale", "seed_u32", "color_index", "flags"):
            length = len(getattr(self, name))
            if length != expected:
                raise ValueError(f"PropBatchSOA.{name} has length {length}, expected count={expected}")
        if self.labels is not None and len(self.labels) != expected:
            raise ValueError(f"PropBatchSOA.labels has length {len(self.labels)}, expected count={expected}")
        return self


# --------------------------------------------------------------------------- #
# Bundle
# --------------------------------------------------------------------------- #
class CityIRBundle(StrictModel):
    """Complete compiled City IR v1 payload (single JSON / binary chunk root)."""

    header: CityIRHeader
    grid_cells: list[GridCellIndex] = Field(default_factory=list)
    roads: list[RoadRecord] = Field(default_factory=list)
    intersections: list[IntersectionRecord] = Field(default_factory=list)
    water: list[WaterRecord] = Field(default_factory=list)
    blocks: list[BlockRecord] = Field(default_factory=list)
    buildings: list[BuildingRecord] = Field(default_factory=list)
    landmarks: list[LandmarkRecord] = Field(default_factory=list)
    prop_batches: list[PropBatchSOA] = Field(default_factory=list)


# Root model list used by tests / exporters
ROOT_MODELS = (CityIRBundle,)

__all__ = [
    "SCHEMA_VERSION",
    "SCHEMA_ID",
    "GRID_STEP_M",
    "COORDINATE_SYSTEM",
    "PlanarXY",
    "StrictModel",
    "RoadClass",
    "RoadProfileId",
    "IntersectionKind",
    "WaterKind",
    "WaterSurface",
    "LandUse",
    "BuildingArchetype",
    "RoofType",
    "HeightSource",
    "BuildingUsage",
    "DetailFlag",
    "ShopBusinessKind",
    "LandmarkCategory",
    "PropType",
    "OriginWGS84",
    "Wgs84Point",
    "BBoxWGS84",
    "BBoxLocal",
    "ProjectionInfo",
    "ElevationLevels",
    "GridSpec",
    "CityIRStats",
    "CityIRHeader",
    "GridCellIndex",
    "RoadRecord",
    "IntersectionRecord",
    "WaterRecord",
    "BlockRecord",
    "StreetFrontEdge",
    "ShopUnit",
    "BuildingRecord",
    "LandmarkRecord",
    "PropBatchSOA",
    "CityIRBundle",
    "ROOT_MODELS",
]
