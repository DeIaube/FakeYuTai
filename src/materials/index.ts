export {
  applyDirectionalHeightFog,
  createFogUniforms,
  getDefaultFogUniforms,
  getMaterialFogUniforms,
  updateFogSunFromLight,
  updateFogUniforms,
  DEFAULT_FOG_BACK_COLOR,
  DEFAULT_FOG_SUN_COLOR,
  DEFAULT_SUN_DIRECTION,
  FOG_HEIGHT_END,
  FOG_HEIGHT_FALLOFF,
  FOG_HEIGHT_MAX_FACTOR,
  FOG_HEIGHT_START,
} from './fogPatch';
export type {
  FogUniformOptions,
  FogUniforms,
  FogUpdateParams,
} from './fogPatch';

export {
  createPbrLibrary,
  PbrLibrary,
  MATERIAL_PRESETS,
  PBR_CATEGORIES,
  YUTAI_COLORS,
} from './pbrLibrary';
export type {
  MaterialFactoryOptions,
  MaterialVariant,
  PbrCategory,
  PbrLibraryOptions,
  PbrMapSlot,
  PbrTextureSet,
  RoofTileVariant,
  SidewalkVariant,
  YutaiMaterialPreset,
} from './pbrLibrary';

export {
  createRoadMaterial,
  createRoadUniforms,
  getRoadUniforms,
  updateRoadUniforms,
} from './roadShader';
export type {
  RoadAcrossMode,
  RoadMaterialOptions,
  RoadTextureInput,
  RoadUniformOptions,
  RoadUniforms,
  RoadUniformUpdate,
} from './roadShader';

export {
  createWaterMaterial,
  createWaterUniforms,
  getWaterUniforms,
  updateWaterUniforms,
} from './waterShader';
export type {
  WaterMaterialOptions,
  WaterUniformOptions,
  WaterUniforms,
  WaterUpdateParams,
} from './waterShader';

export {
  createWindowTextureSet,
  getWindowBayUV,
  createWeatheredWallTextures,
  createVerticalSignAtlas,
  getVerticalSignUV,
  WINDOW_ATLAS_SIZE,
  WINDOW_BAY_GRID,
  WINDOW_BAY_COUNT,
  WINDOW_BAY_CELL,
  WINDOW_BAY_BLEED_PX,
  WINDOW_LIT_BAY_INDICES,
  WEATHERED_WALL_SIZE,
  WEATHERED_WALL_KINDS,
  VERTICAL_SIGN_ATLAS_SIZE,
  VERTICAL_SIGN_COLS,
  VERTICAL_SIGN_ROWS,
  VERTICAL_SIGN_COUNT,
  VERTICAL_SIGN_CELL_WIDTH,
  VERTICAL_SIGN_CELL_HEIGHT,
  VERTICAL_SIGN_BLEED_PX,
  VERTICAL_SIGN_LABELS,
} from './facadeTextures';
export type {
  FacadeRendererLike,
  FacadeRendererInput,
  FacadeUV,
  WindowTextureSet,
  WeatheredWallKind,
  WallTextureSet,
  WeatheredWallTextureSet,
  VerticalSignAtlas,
} from './facadeTextures';

export { loadRealFacadeAtlas, realFacadeKey } from './facadeAtlasLoader';
export type {
  RealFacadeEntry,
  RealFacadeAtlas,
  LoadRealFacadeAtlasOptions,
} from './facadeAtlasLoader';
