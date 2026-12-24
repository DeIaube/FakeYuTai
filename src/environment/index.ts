/**
 * 环境子系统统一出口：天光大气 / 跟随式防抖阴影 / 晴空 IBL / 4 层远景边界。
 *
 * 典型用法：
 * ```ts
 * const atmosphere = createSkyAndLighting({ renderer, scene });
 * const horizon = createHorizonRing({
 *   coreBounds: DEFAULT_CORE_BOUNDS,
 *   exits: createDefaultExits(),
 *   footprints: bufferRingFootprints, // 1,000 m → 2,500 m 外围 Overture 轮廓
 * });
 * scene.add(horizon.group);
 * scene.fog = new THREE.Fog(ATMOSPHERE.fogColor, ATMOSPHERE.fogNear, ATMOSPHERE.fogFar);
 *
 * // 每帧：
 * atmosphere.update(delta, riderPosition, camera.position);
 * horizon.update(delta, camera.position);
 * ```
 */

export {
  SUN_AZIMUTH_DEG,
  SUN_ELEVATION_DEG,
  SUN_COLOR,
  DEFAULT_HDR_URL,
  SKY_UNIFORMS,
  ATMOSPHERE,
  SUN_DIRECTION,
  computeSunDirection,
  createSkyAndLighting,
} from './skyAndLighting';
export type {
  SkyAndLighting,
  SkyAndLightingOptions,
  EnvironmentSource,
} from './skyAndLighting';

export {
  TIME_OF_DAY_ORDER,
  TIME_OF_DAY_PRESETS,
} from './skyAndLighting';
export type {
  TimeOfDayPreset,
  TimeOfDayConfig,
  SkyScatterParams,
  FogColorSnapshot,
} from './skyAndLighting';

export {
  BLOOM_PRESETS,
  createPostPipeline,
} from './postProcessing';
export type {
  PostTimeOfDayPreset,
  BloomPreset,
  PostPipelineOptions,
  PostPipeline,
} from './postProcessing';

export {
  DEFAULT_CORE_BOUNDS,
  DEFAULT_OUTER_RADIUS,
  DEFAULT_EXTENSION_LENGTH,
  createDefaultExits,
  buildHorizonFieldRing,
  buildExitExtensions,
  buildHorizonSilhouettesGeometry,
  buildHorizonSilhouettes,
  buildPoplarBelts,
  createHorizonRing,
} from './horizonRing';
export type {
  CoreBounds,
  HorizonExitKind,
  HorizonExit,
  HorizonFieldRingOptions,
  HorizonExtensionOptions,
  HorizonPoint2D,
  HorizonFootprint,
  HorizonSilhouetteOptions,
  HorizonSilhouettesGeometryHandle,
  PoplarBeltOptions,
  HorizonRingOptions,
  HorizonRingHandle,
} from './horizonRing';
