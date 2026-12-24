import * as THREE from 'three';
import {
  applyDirectionalHeightFog,
  getDefaultFogUniforms,
  type FogUniforms,
} from './fogPatch';

/**
 * Procedural road markings for ribbon ("strip") road meshes.
 *
 * UV convention: `uv.x` = s — distance along the road centreline in metres,
 * `uv.y` = t — position across the road. `t` can be interpreted in three ways
 * via `acrossMode` (default `normalized`: 0 = left edge, 1 = right edge).
 *
 * Everything is drawn in the fragment shader from (s, t); there are no
 * decal polygons, so road paint can never Z-fight with the asphalt:
 * - double yellow centre line (双黄线)
 * - dashed white lane lines (白色虚线车道线)
 * - solid white motor/non-motor separation lines (机非分界实线)
 * - zebra crossings + stop lines at intersections (路口斑马线与停止线)
 * - world-space low-frequency asphalt repair patches / wear noise
 *
 * Time-of-day calibration (driven by `yutaiRoadEvening` from the shared fog sun elevation):
 * - afternoon (26° sun, `yutaiRoadEvening == 0`): rich dark-slate urban asphalt
 *   targeting sunlit sRGB luma ~84–92 and shadowed floor ~52–57 (albedo-proportional
 *   minimum radiance floor preserving aggregate / tire-track / gutter micro-contrast).
 *   Screen-space derivative (`dFdx`/`dFdy`) mip-damping fades high-frequency
 *   aggregate Voronoi cells into their smooth mean when pixel footprints approach
 *   sub-stone scale (no white salt flecks at 2×), and a narrow kerb-edge contact
 *   band grounds the road/kerb junction.
 * - Wave 11 close-up micro-detail (pure fragment math, zero extra triangles):
 *   2–3 octave band-limited mineral aggregate (basalt grit + sparse quartz flecks),
 *   subtle twin wheel-rut roughness/polish modulation on ribbons only, and beaded
 *   thermoplastic paint micro-relief (fwidth-damped glass-bead sparkle, raised-edge
 *   micro-contrast, tire-wear scuffing). All `dFdx`/`dFdy`/`fwidth` calls stay at
 *   top level (WebGL2 non-uniform-flow safe).
 * - golden / dusk (`yutaiRoadEvening == 1`): daytime-only paths are skipped, keeping
 *   the certified golden-hour and dusk asphalt curves intact and bounded.
 * - Wave 12.1 secondary / old-town / un-marked ribbons (古亭老街, 鱼新一路, local
 *   branch streets): classified purely from existing uniforms (no uniform/attribute
 *   renames, no `roadBuilder.ts` anchor changes) as non-primary no-paint ribbons
 *   with `lanesPerSide < 2`. They get a dusty warm-grey weathered county-seat
 *   asphalt tone (~sRGB p50 95–101, R−B ~+10..12), low-frequency wear/patch mottling,
 *   dusty shoulders, and softened / dust-toned shader paint so secondary lanes never
 *   read neon-clean. Primary arterial ribbons, bridge suppression and intersections
 *   are untouched (`roadSecondaryMask == 0`).
 */

export type RoadAcrossMode = 'normalized' | 'centered-meters' | 'left-meters';

export type RoadUniforms = {
  uRoadWidth: { value: number };
  uRoadAcrossMode: { value: number };
  uRoadLaneCountPerSide: { value: number };
  uRoadBikeLaneWidth: { value: number };
  uRoadDoubleYellow: { value: number };
  uRoadDashedLanes: { value: number };
  uRoadCrosswalkPeriod: { value: number };
  uRoadCrosswalkOffset: { value: number };
  uRoadCrosswalkLength: { value: number };
  uRoadWear: { value: number };
  uRoadPatchStrength: { value: number };
  uRoadWhitePaint: { value: THREE.Color };
  uRoadYellowPaint: { value: THREE.Color };
};

export interface RoadUniformOptions {
  /** Total road width in metres (default 12). */
  width?: number;
  /** How uv.y maps across the road (default 'normalized'). */
  acrossMode?: RoadAcrossMode;
  /** Motor lanes per direction (default 2 → one dashed divider each side). */
  lanesPerSide?: number;
  /** Width of the non-motor vehicle lane on each side in metres (0 disables 机非分界实线). */
  bikeLaneWidth?: number;
  /** Draw the double yellow centre line (default true). */
  doubleYellow?: boolean;
  /** Draw dashed white lane dividers (default true). */
  dashedLaneLines?: boolean;
  /** Draw periodic zebra crossings + stop lines (default true). */
  crosswalks?: boolean;
  /** Distance between crosswalk starts along s in metres (default 160). */
  crosswalkPeriod?: number;
  /** s coordinate where the first crosswalk starts (default 120). */
  crosswalkOffset?: number;
  /** Crosswalk depth along s in metres (default 4). */
  crosswalkLength?: number;
  /** Paint wear strength 0..1 (default 0.35). */
  wear?: number;
  /** World-space repair-patch strength (default 1). */
  patchStrength?: number;
  whitePaintColor?: THREE.ColorRepresentation;
  yellowPaintColor?: THREE.ColorRepresentation;
}

export interface RoadTextureInput {
  diffuse?: THREE.Texture | null;
  normal?: THREE.Texture | null;
  arm?: THREE.Texture | null;
}

export interface RoadMaterialOptions extends RoadUniformOptions {
  /** Asphalt PBR textures (e.g. `pbrLibrary.getTextures('asphalt')`). */
  textures?: RoadTextureInput | null;
  /** World size in metres of one asphalt texture tile (default 4). */
  textureScaleMeters?: number;
  /** Base color tint (default dark asphalt grey when no texture, white with a texture). */
  color?: THREE.ColorRepresentation;
  roughness?: number;
  metalness?: number;
  normalScale?: number;
  envMapIntensity?: number;
  vertexColors?: boolean;
  side?: THREE.Side;
  polygonOffset?: boolean;
  name?: string;
  /** Shared fog uniforms (defaults to the process-wide default fog bundle). */
  fogUniforms?: FogUniforms;
  /** Apply directional height fog (default true). */
  applyFog?: boolean;
}

const DEFAULT_WHITE_PAINT = '#BFBCBB';
const DEFAULT_YELLOW_PAINT = '#C6AE83';

export function createRoadUniforms(options: RoadUniformOptions = {}): RoadUniforms {
  const acrossMode =
    options.acrossMode === 'centered-meters' ? 1 : options.acrossMode === 'left-meters' ? 2 : 0;
  return {
    uRoadWidth: { value: options.width ?? 12 },
    uRoadAcrossMode: { value: acrossMode },
    uRoadLaneCountPerSide: { value: Math.max(1, Math.round(options.lanesPerSide ?? 2)) },
    uRoadBikeLaneWidth: { value: options.bikeLaneWidth ?? 2.5 },
    uRoadDoubleYellow: { value: options.doubleYellow === false ? 0 : 1 },
    uRoadDashedLanes: { value: options.dashedLaneLines === false ? 0 : 1 },
    uRoadCrosswalkPeriod: {
      value: options.crosswalks === false ? 0 : (options.crosswalkPeriod ?? 160),
    },
    uRoadCrosswalkOffset: { value: options.crosswalkOffset ?? 120 },
    uRoadCrosswalkLength: { value: options.crosswalkLength ?? 4 },
    uRoadWear: { value: options.wear ?? 0.35 },
    uRoadPatchStrength: { value: options.patchStrength ?? 1 },
    uRoadWhitePaint: { value: new THREE.Color(options.whitePaintColor ?? DEFAULT_WHITE_PAINT) },
    uRoadYellowPaint: { value: new THREE.Color(options.yellowPaintColor ?? DEFAULT_YELLOW_PAINT) },
  };
}

export interface RoadUniformUpdate {
  width?: number;
  acrossMode?: RoadAcrossMode;
  lanesPerSide?: number;
  bikeLaneWidth?: number;
  doubleYellow?: boolean;
  dashedLaneLines?: boolean;
  crosswalkPeriod?: number;
  crosswalkOffset?: number;
  crosswalkLength?: number;
  wear?: number;
  patchStrength?: number;
}

/** Update road shader uniforms in place. */
export function updateRoadUniforms(uniforms: RoadUniforms, params: RoadUniformUpdate): RoadUniforms {
  if (params.width !== undefined) uniforms.uRoadWidth.value = params.width;
  if (params.acrossMode !== undefined) {
    uniforms.uRoadAcrossMode.value =
      params.acrossMode === 'centered-meters' ? 1 : params.acrossMode === 'left-meters' ? 2 : 0;
  }
  if (params.lanesPerSide !== undefined) {
    uniforms.uRoadLaneCountPerSide.value = Math.max(1, Math.round(params.lanesPerSide));
  }
  if (params.bikeLaneWidth !== undefined) uniforms.uRoadBikeLaneWidth.value = params.bikeLaneWidth;
  if (params.doubleYellow !== undefined) uniforms.uRoadDoubleYellow.value = params.doubleYellow ? 1 : 0;
  if (params.dashedLaneLines !== undefined) {
    uniforms.uRoadDashedLanes.value = params.dashedLaneLines ? 1 : 0;
  }
  if (params.crosswalkPeriod !== undefined) {
    uniforms.uRoadCrosswalkPeriod.value = params.crosswalkPeriod;
  }
  if (params.crosswalkOffset !== undefined) {
    uniforms.uRoadCrosswalkOffset.value = params.crosswalkOffset;
  }
  if (params.crosswalkLength !== undefined) {
    uniforms.uRoadCrosswalkLength.value = params.crosswalkLength;
  }
  if (params.wear !== undefined) uniforms.uRoadWear.value = params.wear;
  if (params.patchStrength !== undefined) uniforms.uRoadPatchStrength.value = params.patchStrength;
  return uniforms;
}

const ROAD_SHADER_MARKER = 'yutai-road-markings-v12';
const ROAD_VERTEX_DECL_MARKER = 'yutai-road-v12-vertex-decl';
const ROAD_VERTEX_BODY_MARKER = 'yutai-road-v12-vertex-body';
const ROAD_FRAGMENT_DECL_MARKER = 'yutai-road-v12-fragment-decl';
const ROAD_MAIN_MARKER = 'float yutaiRoadPaintMask = 0.0;';
const ROAD_COLOR_FRAGMENT_MARKER = 'yutai-road-v12-color';
const ROAD_ROUGHNESS_FRAGMENT_MARKER = 'yutai-road-v12-roughness';
const ROAD_NORMAL_FRAGMENT_MARKER = 'yutai-road-v12-normal';
const ROAD_SPECULAR_FRAGMENT_MARKER = 'yutai-road-v12-specular';
const ROAD_LIGHTS_MAPS_PRE_MARKER = 'yutai-road-v12-pre-lights-maps';
const ROAD_LIGHTS_MAPS_POST_MARKER = 'yutai-road-v12-ibl-contrast';

const ROAD_VERTEX_DECL = /* glsl */ `
// ${ROAD_VERTEX_DECL_MARKER}
varying vec2 vRoadUv;
varying vec3 vRoadWorldPos;
varying float vWorldY;
`;

const ROAD_VERTEX_BODY = /* glsl */ `
	// ${ROAD_VERTEX_BODY_MARKER}
	vRoadUv = uv;
	{
		vec4 yutaiRoadWorld = vec4( transformed, 1.0 );
		#ifdef USE_INSTANCING
			yutaiRoadWorld = instanceMatrix * yutaiRoadWorld;
		#endif
		yutaiRoadWorld = modelMatrix * yutaiRoadWorld;
		vRoadWorldPos = yutaiRoadWorld.xyz;
		vWorldY = yutaiRoadWorld.y;
	}
`;

const ROAD_FRAGMENT_DECL = /* glsl */ `
// ${ROAD_FRAGMENT_DECL_MARKER}
varying vec2 vRoadUv;
varying vec3 vRoadWorldPos;
varying float vWorldY;

uniform float uRoadWidth;
uniform float uRoadAcrossMode;
uniform float uRoadLaneCountPerSide;
uniform float uRoadBikeLaneWidth;
uniform float uRoadDoubleYellow;
uniform float uRoadDashedLanes;
uniform float uRoadCrosswalkPeriod;
uniform float uRoadCrosswalkOffset;
uniform float uRoadCrosswalkLength;
uniform float uRoadWear;
uniform float uRoadPatchStrength;
uniform vec3 uRoadWhitePaint;
uniform vec3 uRoadYellowPaint;
uniform vec3 uRoadSunDir;
uniform vec3 uRoadSunFogColor;

float roadHash12( vec2 p ) {
	p = fract( p * vec2( 123.34, 456.21 ) );
	p += dot( p, p + 45.32 );
	return fract( p.x * p.y );
}

float roadNoise( vec2 p ) {
	vec2 i = floor( p );
	vec2 f = fract( p );
	f = f * f * ( 3.0 - 2.0 * f );
	float a = roadHash12( i );
	float b = roadHash12( i + vec2( 1.0, 0.0 ) );
	float c = roadHash12( i + vec2( 0.0, 1.0 ) );
	float d = roadHash12( i + vec2( 1.0, 1.0 ) );
	return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}

float roadFbm( vec2 p ) {
	float sum = 0.0;
	float amp = 0.5;
	for ( int i = 0; i < 3; i ++ ) {
		sum += roadNoise( p ) * amp;
		p = p * 2.03 + vec2( 17.1, 9.4 );
		amp *= 0.5;
	}
	return sum / 0.875;
}

float roadBand( float x, float center, float halfWidth, float aa ) {
	return 1.0 - smoothstep( halfWidth - aa, halfWidth + aa, abs( x - center ) );
}

// 粗粒式沥青碎石骨料：抖动 Voronoi 单元格 + 细粒噪声明暗变化，近景可见碎石颗粒。
// mipFade：屏幕空间导数（dFdx/dFdy）mip 阻尼，1 = 完整近景骨料，0 = 亚骨料像素足迹下淡入平滑均值 0.30
// （与骨料统计均值一致，保持整体明度不变的同时消除 2× 白色盐粒闪烁）。
float roadAggregateMask( vec2 wp, float fade, float mipFade ) {
	vec2 g = wp * 34.0;
	vec2 cell = floor( g );
	vec2 f = fract( g ) - 0.5;
	float r1 = roadHash12( cell + vec2( 2.7, 8.3 ) );
	float r2 = roadHash12( cell + vec2( 11.9, 4.1 ) );
	vec2 jitter = ( vec2( r1, r2 ) - 0.5 ) * 0.62;
	float dist = length( f - jitter );
	float stone = 1.0 - smoothstep( 0.20, 0.46, dist );
	float bright = roadHash12( cell + vec2( 6.1, 1.4 ) );
	float fine = roadNoise( wp * 118.0 + vec2( 5.5, 9.1 ) );
	float agg = clamp( stone * ( 0.30 + 0.70 * bright ) + fine * 0.16, 0.0, 1.0 );
	float aggDetailed = mix( 0.42 + 0.20 * fine, agg, fade );
	return mix( aggDetailed, 0.30, 1.0 - mipFade );
}

// Wave 11：2–3 倍频细矿物骨料（细玄武岩砂粒 + 稀疏石英微闪）。
// 完全由顶层无条件像素足迹（dFdx/dFdy -> roadWpFootprint）带限：近景 1–4 m 更锐利细腻，
// 中远景平滑收敛到精确统计均值 0（零盐粒闪烁）。
// 返回 vec2( microTone, quartzFleck )：microTone 为已减均值 0.1714 的细骨料明暗，
// quartzFleck ≥ 0 为稀疏石英微闪遮罩。
vec2 roadMineralGrain( vec2 wp, float footprint ) {
	// Octave B：细玄武岩砂粒（~62 粒/米，约 1.6 cm 单元格）——约 1.5–3.8 m 近景可见
	vec2 gB = wp * 62.0;
	vec2 idB = floor( gB );
	vec2 fB = fract( gB ) - 0.5;
	float b1 = roadHash12( idB + vec2( 3.1, 17.7 ) );
	float b2 = roadHash12( idB + vec2( 13.4, 5.9 ) );
	float b3 = roadHash12( idB + vec2( 7.7, 11.3 ) );
	vec2 jB = ( vec2( b1, b2 ) - 0.5 ) * 0.70;
	float dB = length( fB - jB );
	float grainB = ( 1.0 - smoothstep( 0.16, 0.44, dB ) ) * ( 0.30 + 0.70 * b3 );
	float fadeB = 1.0 - smoothstep( 0.30, 1.05, footprint * 62.0 );
	// Octave C：稀疏石英微闪（~148 粒/米，约 6.8 mm）——仅 1–2.3 m 极近景，2.5 m 外完全带限归零
	vec2 gC = wp * 148.0;
	vec2 idC = floor( gC );
	vec2 fC = fract( gC ) - 0.5;
	float c1 = roadHash12( idC + vec2( 9.2, 4.4 ) );
	float c2 = roadHash12( idC + vec2( 2.1, 15.8 ) );
	float c3 = roadHash12( idC + vec2( 6.6, 1.9 ) );
	vec2 jC = ( vec2( c1, c2 ) - 0.5 ) * 0.80;
	float dC = length( fC - jC );
	float fleck = ( 1.0 - smoothstep( 0.05, 0.19, dC ) ) * step( 0.76, c3 );
	float fadeC = 1.0 - smoothstep( 0.30, 0.95, footprint * 148.0 );
	float microTone = ( grainB - 0.1714 ) * fadeB;
	float quartz = fleck * fadeC;
	return vec2( microTone, quartz );
}
`;

const ROAD_COLOR_FRAGMENT = /* glsl */ `
	// ${ROAD_COLOR_FRAGMENT_MARKER}
	{
		// 黄昏 / 入夜因子：由共享雾太阳方向仰角驱动（午后 26° → 0；黄昏 9° / 入夜 2.5° → 1）
		// 在基色重建之前计算，供白天/黄昏反射率曲线与后续光照阶段共用。
		float roadSunElev = clamp( normalize( uRoadSunDir ).y, 0.0, 1.0 );
		yutaiRoadEvening = smoothstep( 0.32, 0.16, roadSunElev );
		// 午后专属权重（golden/dusk 严格 0.0，所有 Wave 10 新增午后逻辑均由其门控）
		float roadDayMix = 1.0 - yutaiRoadEvening;

		// Wave 12.1：次级 / 老城 / 无标线车行道 ribbon 分类（仅由现有 uniform 推导，不改 uniform/attribute 名）：
		// - 仅 ribbon（uRoadAcrossMode < 0.5，排除路口补丁）
		// - 非主干（无黄色双线且无白色虚线车道线）
		// - lanesPerSide < 1.5（排除主干分幅的无标线拼接 ribbon，其 lanesPerSide = 2）
		// 覆盖 old_town_commercial / secondary_branch / riverside_trail_alley / custom 车行道。
		float roadRibbonMask = 1.0 - step( 0.5, uRoadAcrossMode );
		float roadPrimaryPaintMask = max( step( 0.5, uRoadDoubleYellow ), step( 0.5, uRoadDashedLanes ) );
		float roadMinorLaneMask = 1.0 - step( 1.5, uRoadLaneCountPerSide );
		float roadSecondaryMask = roadRibbonMask * ( 1.0 - roadPrimaryPaintMask ) * roadMinorLaneMask;

		// 中性炭板岩城市沥青校准（bikearoundnyc 色调）：剥离 PBR 贴图的暖棕/橙杂色与亮卵石尖峰，
		// 统一路面带与路口补丁（uRoadAcrossMode）的基色，无暖棕、无多余青蓝偏色。
		// Wave 12：午后 26° 阳光下恢复 2021 年玉台夏季氧化暖灰沥青（ACES 后亮部 sRGB p50 ~87–93、R−B ~+5）；
		// 黄昏/入夜（yutaiRoadEvening == 1）保持原曲线。
		float roadBaseLum = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
		float roadTamedLum = mix( roadBaseLum, clamp( roadBaseLum, 0.045, 0.145 ), 0.72 );
		float roadDayBase = 0.070 + roadTamedLum * 1.04;
		float roadEveBase = 0.040 + roadTamedLum * 0.84;
		diffuseColor.rgb = mix( vec3( 0.998, 0.995, 1.001 ) * roadDayBase, vec3( 0.98, 0.99, 1.01 ) * roadEveBase, yutaiRoadEvening );
		// Wave 12.1：老城 / 次级 / 无标线车行道 → 风化暖灰砂尘沥青（较主干道稍浅、更暖、更干涩：
		// 古亭老街 / 鱼新一路 2016 磨损无标线沥青）。午后 26° 阳光下 ACES 后约 sRGB p50 ~95–101、R−B ~+10..12；
		// 黄昏/入夜采用更轻的暖尘抬升（有界，不吹爆不压暗）。主干道 roadSecondaryMask == 0 完全不变。
		vec3 roadMinorDayTint = vec3( 1.19, 1.14, 1.08 );
		vec3 roadMinorEveTint = vec3( 1.07, 1.04, 0.99 );
		diffuseColor.rgb *= mix( vec3( 1.0 ), mix( roadMinorEveTint, roadMinorDayTint, roadDayMix ), roadSecondaryMask );

		float roadS = vRoadUv.x;
		float roadT = vRoadUv.y;
		float roadLateral;
		if ( uRoadAcrossMode < 0.5 ) {
			roadLateral = ( roadT - 0.5 ) * uRoadWidth;
		} else if ( uRoadAcrossMode < 1.5 ) {
			roadLateral = roadT;
		} else {
			roadLateral = roadT - uRoadWidth * 0.5;
		}
		float roadHalfW = uRoadWidth * 0.5;
		float roadAbsLat = abs( roadLateral );
		float roadAa = max( fwidth( roadLateral ), 0.0015 ) * 1.35;
		float roadPaintAa = max( fwidth( roadLateral ), 0.0015 ) * 1.02;
		float roadAaS = max( fwidth( roadS ), 0.0015 ) * 1.35;

		// 机非分界实线位置
		float roadMotorHalf = roadHalfW;
		float roadEdgeSolid = 0.0;
		float roadBikeEdgeLine = 0.0;
		if ( uRoadBikeLaneWidth > 0.1 ) {
			roadMotorHalf = max( roadHalfW - uRoadBikeLaneWidth, 0.75 );
			roadEdgeSolid = max(
				roadBand( roadLateral, roadMotorHalf, 0.075, roadPaintAa ),
				roadBand( roadLateral, -roadMotorHalf, 0.075, roadPaintAa )
			);
			// 非机动车道外缘线：紧贴路缘的清晰白色细实线
			float bikeEdgeLat = max( roadHalfW - 0.32, roadMotorHalf + 0.35 );
			roadBikeEdgeLine = max(
				roadBand( roadLateral, bikeEdgeLat, 0.048, roadPaintAa ),
				roadBand( roadLateral, -bikeEdgeLat, 0.048, roadPaintAa )
			);
		}
		float roadLaneW = roadMotorHalf / max( uRoadLaneCountPerSide, 1.0 );

		// 高架桥/引桥（世界高度 > 0.14 m）不绘制周期斑马线、停止线与车道方向箭头；
		// 平地面城市街道（y ≈ 0.00–0.02 m）完整保留所有标线。
		float flatRoadMask = 1.0 - smoothstep( 0.05, 0.14, vWorldY );

		// 路口斑马线 / 停止线区域（先在 roadLongMask 之前按高程抑制，确保桥上长实线不断裂）
		float roadInCw = 0.0;
		float roadStopBefore = 0.0;
		float roadStopAfter = 0.0;
		if ( uRoadCrosswalkPeriod > 0.5 ) {
			float cwLocal = mod( roadS - uRoadCrosswalkOffset, uRoadCrosswalkPeriod );
			roadInCw = smoothstep( -roadAaS, roadAaS, cwLocal ) *
				( 1.0 - smoothstep( uRoadCrosswalkLength - roadAaS, uRoadCrosswalkLength + roadAaS, cwLocal ) );
			roadStopBefore = smoothstep( -0.95 - roadAaS, -0.95 + roadAaS, cwLocal ) *
				( 1.0 - smoothstep( -0.50 - roadAaS, -0.50 + roadAaS, cwLocal ) );
			roadStopAfter = smoothstep( uRoadCrosswalkLength + 0.50 - roadAaS, uRoadCrosswalkLength + 0.50 + roadAaS, cwLocal ) *
				( 1.0 - smoothstep( uRoadCrosswalkLength + 0.95 - roadAaS, uRoadCrosswalkLength + 0.95 + roadAaS, cwLocal ) );
			roadInCw *= flatRoadMask;
			roadStopBefore *= flatRoadMask;
			roadStopAfter *= flatRoadMask;
		}
		float roadLongMask = 1.0 - clamp( max( roadInCw, roadStopBefore + roadStopAfter ), 0.0, 1.0 );

		float roadWhite = 0.0;
		float roadYellow = 0.0;
		float roadCrosswalkWhite = 0.0;

		// 双黄线
		if ( uRoadDoubleYellow > 0.5 ) {
			roadYellow = max(
				roadBand( roadLateral, 0.16, 0.075, roadPaintAa ),
				roadBand( roadLateral, -0.16, 0.075, roadPaintAa )
			) * roadLongMask;
		}

		// 机非分界实线 + 非机动车道外缘线
		roadWhite = max( roadWhite, max( roadEdgeSolid, roadBikeEdgeLine ) * roadLongMask );

		// 白色虚线车道线（4 m 实 + 6 m 空）
		if ( uRoadDashedLanes > 0.5 && uRoadLaneCountPerSide > 1.5 ) {
			float dashPhase = fract( roadS / 10.0 );
			float dashAa = clamp( roadAaS / 10.0, 0.0005, 0.1 );
			float dash = smoothstep( 0.0, dashAa, dashPhase ) *
				( 1.0 - smoothstep( 0.4 - dashAa, 0.4 + dashAa, dashPhase ) );
			for ( int i = 1; i <= 3; i ++ ) {
				if ( float( i ) < uRoadLaneCountPerSide - 0.01 ) {
					float laneLat = roadLaneW * float( i );
					float laneMask = max(
						roadBand( roadLateral, laneLat, 0.075, roadPaintAa ),
						roadBand( roadLateral, -laneLat, 0.075, roadPaintAa )
					);
					roadWhite = max( roadWhite, laneMask * dash * roadLongMask );
				}
			}
		}

		// 机动车道直行方向箭头（周期 64 m；右侧向 +s，左侧向 -s；高架桥/引桥不绘制）
		if ( uRoadDashedLanes > 0.5 ) {
			float roadArrowPeriod = 64.0;
			float roadArrowLen = 4.2;
			float roadArrowS = mod( roadS - 26.0, roadArrowPeriod );
			float roadArrowMaskS = smoothstep( -roadAaS, roadAaS, roadArrowS ) *
				( 1.0 - smoothstep( roadArrowLen - roadAaS, roadArrowLen + roadAaS, roadArrowS ) ) *
				flatRoadMask;
			float roadArrowDir = ( roadLateral >= 0.0 ) ? roadArrowS : ( roadArrowLen - roadArrowS );
			float roadArrowU = clamp( roadArrowDir / roadArrowLen, 0.0, 1.0 );
			float roadArrowHeadHalf = min( 0.40, roadLaneW * 0.42 );
			float roadArrowShaftHalf = min( 0.11, roadLaneW * 0.12 );
			float roadArrowHeadT = clamp( ( roadArrowU - 0.54 ) / 0.46, 0.0, 1.0 );
			float roadArrowHeadW = roadArrowHeadHalf * ( 1.0 - roadArrowHeadT );
			float roadArrowHalfW = mix( roadArrowShaftHalf, roadArrowHeadW, step( 0.54, roadArrowU ) );
			for ( int j = 0; j < 4; j ++ ) {
				if ( float( j ) < uRoadLaneCountPerSide - 0.01 ) {
					float arrowLaneCenter = roadLaneW * ( float( j ) + 0.5 );
					float arrowW = roadAbsLat - arrowLaneCenter;
					float arrowBody = ( 1.0 - smoothstep( roadArrowHalfW - roadPaintAa, roadArrowHalfW + roadPaintAa, abs( arrowW ) ) ) *
						roadArrowMaskS;
					roadWhite = max( roadWhite, arrowBody * roadLongMask );
				}
			}
		}

		// 斑马线 + 停止线（独立通道：屏幕空间导数抗锯齿 + 极远距子像素淡出，掠射角保持实心条带）
		if ( uRoadCrosswalkPeriod > 0.5 ) {
			float insideRoad = 1.0 - smoothstep( roadHalfW - 0.25, roadHalfW - 0.05, roadAbsLat );
			float cwCoord = roadLateral / 0.95;
			float cwPhase = fract( cwCoord + 0.5 ) - 0.5;
			float cwHalf = 0.225 / 0.95;
			float cwDeriv = fwidth( cwCoord );
			float cwAa = clamp( cwDeriv * 1.15, 0.002, 0.24 );
			float cwSubpixelFade = 1.0 - smoothstep( 0.42, 0.85, cwDeriv );
			float cwStripeSharp = 1.0 - smoothstep( cwHalf - cwAa, cwHalf + cwAa, abs( cwPhase ) );
			float cwStripe = mix( 2.0 * cwHalf, cwStripeSharp, cwSubpixelFade );

			float stopSpan = ( 1.0 - smoothstep( roadMotorHalf - 0.12, roadMotorHalf + 0.05, roadAbsLat ) ) *
				smoothstep( 0.25 - roadAa, 0.25 + roadAa, roadAbsLat );
			float rightHalf = smoothstep( -roadAa, roadAa, roadLateral );
			float leftHalf = 1.0 - rightHalf;
			float stopMask = roadStopBefore * rightHalf + roadStopAfter * leftHalf;
			roadCrosswalkWhite = max( cwStripe * roadInCw * insideRoad, stopMask * stopSpan );
		}

		// 机动车道双轮迹磨损带（沿每个车道中心 ± 约 0.26 车道宽）
		float roadTireMask = 0.0;
		if ( uRoadLaneCountPerSide > 0.5 ) {
			float roadLaneIdx = floor( roadAbsLat / max( roadLaneW, 0.01 ) );
			float roadLaneIn = step( roadLaneIdx, uRoadLaneCountPerSide - 0.01 );
			float roadLaneCenter = ( roadLaneIdx + 0.5 ) * roadLaneW;
			float roadTrackOff = roadLaneW * 0.26;
			float roadTrackHalf = roadLaneW * 0.075;
			float roadTrackAa = max( roadAa * 2.4, roadLaneW * 0.055 );
			float roadTrackA = roadBand( roadAbsLat - roadLaneCenter, roadTrackOff, roadTrackHalf, roadTrackAa );
			float roadTrackB = roadBand( roadAbsLat - roadLaneCenter, -roadTrackOff, roadTrackHalf, roadTrackAa );
			float roadTrackBreakup = 0.7 + 0.3 * roadNoise( vec2( roadS * 0.22, roadLateral * 0.9 ) + vec2( 4.3, 1.7 ) );
			roadTireMask = clamp( max( roadTrackA, roadTrackB ) * roadLaneIn * roadTrackBreakup, 0.0, 1.0 );
		}

		// 世界坐标磨损噪声（标线掉漆感）+ 高频微崩边（漆面画在粗糙沥青上）
		vec2 roadWp = vRoadWorldPos.xz;
		float roadViewDist = length( cameraPosition - vRoadWorldPos );
		// 中远景衰减高频侵蚀噪声，避免虚线/双黄线在掠射角下碎成点状
		float roadWearDetailFade = 1.0 - smoothstep( 12.0, 26.0, roadViewDist );
		float roadWearNoise = roadFbm( roadWp * 1.35 + vec2( 3.7, 1.9 ) );
		float roadChipFine = roadNoise( roadWp * 21.0 + vec2( 4.1, 7.7 ) ) * 0.6 +
			roadNoise( roadWp * 49.0 + vec2( 1.3, 2.9 ) ) * 0.4;
		float roadWearAmt = clamp( uRoadWear, 0.0, 1.0 );
		float roadPaintRaw = roadWhite * ( 1.24 - 0.36 * roadWearNoise ) -
			( roadChipFine - 0.42 ) * 0.5 * roadWearAmt * roadWearDetailFade;
		float roadWhiteCoverage = step( 0.001, roadWhite ) * smoothstep( 0.22, 0.68, roadPaintRaw );
		float roadYellowRaw = roadYellow * ( 1.24 - 0.36 * roadWearNoise ) -
			( roadChipFine - 0.42 ) * 0.46 * roadWearAmt * roadWearDetailFade;
		float roadYellowCoverage = step( 0.001, roadYellow ) * smoothstep( 0.22, 0.68, roadYellowRaw );
		// 斑马线 / 停止线独立覆盖：不做高频崩边、骨料透底或漆面颗粒侵蚀，保持实心锐利。
		float roadCrosswalkCoverage = clamp( roadCrosswalkWhite, 0.0, 1.0 );

		// 世界坐标低频修补噪声：大块色差 + 矩形沥青修补块 + 灌缝沥青裂缝
		float roadLow = roadFbm( roadWp * 0.045 + vec2( 5.2, 2.8 ) );
		float roadPatchMask = smoothstep( 0.56, 0.72, roadLow );
		vec2 roadCellSize = vec2( 17.0, 13.0 );
		vec2 roadCid = floor( roadWp / roadCellSize );
		vec2 roadCf = fract( roadWp / roadCellSize );
		float roadCellRnd = roadHash12( roadCid + vec2( 3.7, 9.1 ) );
		float roadRect = step( 0.74, roadCellRnd ) *
			smoothstep( 0.12, 0.16, roadCf.x ) * ( 1.0 - smoothstep( 0.84, 0.88, roadCf.x ) ) *
			smoothstep( 0.16, 0.20, roadCf.y ) * ( 1.0 - smoothstep( 0.80, 0.84, roadCf.y ) );
		// 灌缝沥青裂缝：域扭曲脊线 + 稀疏分区遮罩，近景可见深色发亮沥青条带
		float roadCrackField = roadNoise( roadWp * 1.85 + vec2( 7.3, 11.2 ) ) * 0.62 +
			roadNoise( roadWp * 4.3 + vec2( 1.9, 4.4 ) ) * 0.38;
		float roadCrackWarp = roadNoise( roadWp * 9.5 + vec2( 3.3, 6.1 ) ) - 0.5;
		float roadCrackWidth = 0.018 + 0.012 * roadNoise( roadWp * 3.1 + vec2( 8.2, 0.7 ) );
		float roadCrackLine = ( 1.0 - smoothstep( 0.0, roadCrackWidth, abs( roadCrackField - 0.5 + roadCrackWarp * 0.055 ) ) ) *
			smoothstep( 0.52, 0.66, roadNoise( roadWp * 0.11 + vec2( 2.2, 8.5 ) ) );
		float roadGrain = roadNoise( roadWp * 11.0 + vec2( 3.1, 6.7 ) );
		float roadAggFade = 1.0 - smoothstep( 9.0, 24.0, roadViewDist );
		// 屏幕空间导数 mip 阻尼：像素足迹接近/超过骨料单元尺度（34 单元/米）时淡入平滑均值 0.30，
		// 消除近/中景掠射角下的 2× 白色盐粒闪烁；保留 3 m 内完整粗粒质感与 11 Hz 中频 roadGrain。
		// 仅午后启用（roadDayMix == 1）；黄昏/入夜（roadDayMix == 0）roadAggMipFade 严格为 1.0，逐位不变。
		vec2 roadWpDx = dFdx( roadWp );
		vec2 roadWpDy = dFdy( roadWp );
		float roadWpFootprint = max( length( roadWpDx ), length( roadWpDy ) );
		float roadAggMipRaw = 1.0 - smoothstep( 0.32, 1.15, roadWpFootprint * 34.0 );
		float roadAggMipFade = mix( 1.0, roadAggMipRaw, roadDayMix );
		float roadAggregate = roadAggregateMask( roadWp, roadAggFade, roadAggMipFade );
		// Wave 11：2–3 倍频细矿物骨料（细玄武岩 + 稀疏石英微闪），顶层足迹带限、零均值
		vec2 roadMineral = roadMineralGrain( roadWp, roadWpFootprint );
		float roadPatchAmount = clamp( uRoadPatchStrength, 0.0, 2.0 );
		float roadTone = 1.0 - roadPatchAmount * ( roadPatchMask * 0.10 + roadRect * 0.14 + roadCrackLine * 0.30 );
		// 碎石骨料颗粒明暗（近景可见粗粒式沥青的矿物颗粒）
		// 白天轻柔收敛最亮骨料峰值（压低近/中景 2× 下的白色细碎亮点），保留近景粗粒质感；
		// 黄昏/入夜（roadDayMix == 0）逐位不变。
		float roadAggPeakTame = roadDayMix * smoothstep( 0.70, 1.0, roadAggregate );
		roadTone *= mix( 1.0, 0.74 + 0.50 * roadAggregate - roadAggPeakTame * 0.08, 0.50 );
		roadTone *= mix( 1.0, 0.97 + 0.05 * roadGrain, 0.55 );
		// 近景细矿物颗粒 + 石英微闪微调（均值 0，不改变整体明度）
		roadTone *= 1.0 + roadMineral.x * 0.075 + roadMineral.y * 0.075;
		// 轮迹磨损压暗（轻微抛光）+ 沿路向的抛光条带
		float roadPolishStreak = 0.55 + 0.45 * roadNoise( vec2( roadS * 0.16, roadLateral * 3.4 ) + vec2( 2.1, 5.6 ) );
		float roadPolishMask = roadTireMask * roadPolishStreak;
		roadTone *= 1.0 - roadPolishMask * 0.13;
		// Wave 11：双轮迹滚压微光带（roadRibbonMask 已在顶部由现有 uniform 推导）+ 极轻轮迹磨损色调（-2%）
		float roadRutMask = roadTireMask * roadRibbonMask;
		roadTone *= 1.0 - roadRutMask * 0.02;
		// Wave 12.1：老城/次级路面风化磨损与修补斑块色调（低频尘膜 mottling + 轻微修补暗斑；
		// 主干道 roadSecondaryMask == 0 时精确恒等不变）。
		float roadMinorMottle = ( roadWearNoise - 0.5 ) * 0.09 + ( roadLow - 0.5 ) * 0.10 + ( roadPatchMask - 0.30 ) * 0.06;
		roadTone *= 1.0 + roadMinorMottle * roadSecondaryMask - roadRect * 0.07 * roadSecondaryMask;
		// Wave 12：纵向灌缝沥青修复带（仅车行道 ribbon；约 4.6 cm 宽、沿 s 低频蜿蜒，多位于中/外车道接缝）。
		// 由顶层无可条件像素足迹 roadWpFootprint 带限：近/中景 1.5–15 m 清晰，远景平滑归零零混叠；
		// 午后渲染 luma 约 0.48× 周边沥青（黄昏/入夜收敛到约 0.58× 反照率，防止压暗）。
		float roadSeamFade = 1.0 - smoothstep( 0.05, 0.22, roadWpFootprint );
		float roadSeamMask = 0.0;
		if ( roadRibbonMask > 0.5 && roadSeamFade > 0.001 ) {
			float roadSeamHalf = 0.023;
			float roadSeamAa = max( roadPaintAa, 0.002 );
			float roadSeamOuter = min( max( roadMotorHalf - 0.55, roadLaneW + 0.45 ), max( roadMotorHalf - 0.15, 0.2 ) );
			for ( int si = 0; si < 4; si ++ ) {
				float sf = float( si );
				float side = ( sf < 1.5 ) ? -1.0 : 1.0;
				float inner = mod( sf, 2.0 );
				float baseLat = mix( roadSeamOuter, roadLaneW, inner );
				float seed = 11.7 + sf * 7.31;
				float meander = ( roadNoise( vec2( roadS * 0.10 + seed, seed * 3.7 ) ) - 0.5 ) * 0.30 +
					( roadNoise( vec2( roadS * 0.33 + seed * 1.7, seed ) ) - 0.5 ) * 0.10;
				float centerLat = side * baseLat + meander;
				float seamLine = 1.0 - smoothstep( roadSeamHalf - roadSeamAa, roadSeamHalf + roadSeamAa, abs( roadLateral - centerLat ) );
				float seamBreak = smoothstep( 0.34, 0.52, roadNoise( vec2( roadS * 0.085 + seed * 2.3, seed * 1.9 ) ) );
				roadSeamMask = max( roadSeamMask, seamLine * seamBreak );
			}
			roadSeamMask *= roadSeamFade;
		}
		roadTone *= 1.0 - roadSeamMask * mix( 0.60, 0.42, yutaiRoadEvening );
		// 路缘排水沟积尘压暗（v = 0 / v = 1 两侧）；Wave 12.1：老城/次级无硬质边沟路面收敛为浅砂尘路肩
		float roadEdgeDist = roadHalfW - roadAbsLat;
		float roadGutter = 1.0 - smoothstep( 0.0, 0.95, roadEdgeDist );
		roadTone *= mix( 1.0, 0.76, clamp( roadGutter, 0.0, 1.0 ) * 0.85 * mix( 1.0, 0.45, roadSecondaryMask ) );
		// 午后专属路缘根部微阴影：紧贴外缘 0–0.14 m 的清晰接触暗缝（约 -12%），把路缘/路牙交界压实；
		// 黄昏/入夜（roadDayMix == 0）不进入分支、零新增运算。老城砂土路肩减弱到 0.6×。
		if ( roadDayMix > 0.001 ) {
			float roadKerbContact = 1.0 - smoothstep( 0.0, 0.14, roadEdgeDist );
			roadTone *= 1.0 - clamp( roadKerbContact, 0.0, 1.0 ) * 0.12 * roadDayMix * roadRibbonMask * mix( 1.0, 0.60, roadSecondaryMask );
		}
		vec3 roadTint = mix( vec3( 1.0 ), vec3( 0.93, 0.94, 0.95 ), roadRect * 0.6 );
		// 沥青修补块内骨料略细、色调偏冷
		roadTint *= mix( vec3( 1.0 ), vec3( 0.96, 0.97, 0.99 ), roadPatchMask * 0.5 );
		diffuseColor.rgb *= roadTone * roadTint;
		// Wave 12：路缘浅灰暖尘过渡带（0.16–0.58 m，仅车行道 ribbon，路口补丁为零）：
		// 柔和约 +8% 亮度抬升 + 暖尘色偏（#B8ADA4 暖尘色相，R−B 约 +13..+15 sRGB），紧贴 0–0.14 m 路缘根暗缝外侧。
		float roadDustBand = smoothstep( 0.16, 0.22, roadEdgeDist ) * ( 1.0 - smoothstep( 0.52, 0.58, roadEdgeDist ) );
		roadDustBand *= roadRibbonMask * roadDayMix;
		diffuseColor.rgb *= mix( vec3( 1.0 ), vec3( 1.18, 1.11, 1.00 ), roadDustBand );
		// Wave 12.1：老城/次级无标线路面额外宽幅干爽暖灰砂尘路肩（内缘 0–1.15 m，仅午后、仅次级 ribbon；
		// 主干道 roadSecondaryMask == 0 精确恒等不变）。
		float roadMinorVerge = ( 1.0 - smoothstep( 0.25, 1.15, roadEdgeDist ) ) * roadSecondaryMask * roadDayMix;
		diffuseColor.rgb *= mix( vec3( 1.0 ), vec3( 1.14, 1.085, 0.985 ), roadMinorVerge );

		// 热熔标线边沿风化：局部崩边 + 骨料透底 + 漆面颗粒密度变化（纵向标线随视距衰减高频侵蚀）
		float roadEdgeNoise = roadFbm( roadWp * 7.5 + vec2( 11.3, 4.1 ) ) * 0.62 +
			roadNoise( roadWp * 58.0 + vec2( 4.7, 2.2 ) ) * 0.38;
		float roadWhiteEdge = 1.0 - smoothstep( 0.28, 0.94, roadWhite );
		float roadWhiteErode = smoothstep( 0.54, 0.74, roadEdgeNoise ) *
			( 0.30 + 0.70 * roadWhiteEdge ) * ( 0.40 + 0.60 * roadWearAmt ) * roadWearDetailFade;
		float roadPaintPits = smoothstep( 0.80, 0.94, roadAggregate ) * ( 0.22 + 0.48 * roadWearAmt ) * roadWearDetailFade;
		float roadPaintDensity = mix( 1.0, mix( 0.84, 1.0, roadAggregate * 0.55 + roadGrain * 0.45 ), roadWearDetailFade );
		roadWhiteCoverage *= ( 1.0 - roadWhiteErode * 0.9 ) * ( 1.0 - roadPaintPits * 0.55 ) * roadPaintDensity;
		float roadYellowEdge = 1.0 - smoothstep( 0.28, 0.94, roadYellow );
		float roadYellowErode = smoothstep( 0.50, 0.72, roadEdgeNoise ) *
			( 0.34 + 0.66 * roadYellowEdge ) * ( 0.42 + 0.58 * roadWearAmt ) * roadWearDetailFade;
		roadYellowCoverage *= ( 1.0 - roadYellowErode * 0.9 ) * ( 1.0 - roadPaintPits * 0.6 ) * roadPaintDensity;
		float roadLongWhiteCoverage = roadWhiteCoverage;
		roadWhiteCoverage = max( roadWhiteCoverage, roadCrosswalkCoverage );
		// Wave 12.1：老城/次级路面标线褪色软化（覆盖率 ×0.70 + 暖灰尘化色调，避免霓虹般新亮笔直白线）；
		// 主干道 roadSecondaryMask == 0 时乘数精确为 1.0、色偏为 vec3(1.0)，完全不变。
		float roadSecondaryPaintSoften = mix( 1.0, 0.70, roadSecondaryMask );
		roadWhiteCoverage *= roadSecondaryPaintSoften;
		roadYellowCoverage *= roadSecondaryPaintSoften;
		roadCrosswalkCoverage *= roadSecondaryPaintSoften;
		vec3 roadSecondaryPaintTint = mix( vec3( 1.0 ), vec3( 0.88, 0.84, 0.78 ), roadSecondaryMask );

		// 叠加标线（褪色热熔漆 + 风化崩边，黄线优先；斑马线/停止线仅保留低频色调，全程实心）
		// Wave 11：热熔标线撒布玻璃微珠（~210 珠/米）——顶层像素足迹带限，仅 ≤2 m 近景微闪，
		// 中远景归零无混叠；同时加入标线边缘微浮雕（内侧唇边微亮 + 外侧极窄接触暗线）与轮迹磨耗。
		// Wave 12.1：老城/次级标线玻璃珠磨损仅剩 40%（主干道 ×1.0 不变）。
		float roadBeadFade = 1.0 - smoothstep( 0.25, 0.95, roadWpFootprint * 210.0 );
		vec2 roadBeadP = roadWp * 210.0;
		vec2 roadBeadId = floor( roadBeadP );
		vec2 roadBeadF = fract( roadBeadP ) - 0.5;
		float roadBeadR1 = roadHash12( roadBeadId + vec2( 4.7, 2.3 ) );
		float roadBeadR2 = roadHash12( roadBeadId + vec2( 8.1, 6.4 ) );
		vec2 roadBeadJ = ( vec2( roadBeadR1, roadBeadR2 ) - 0.5 ) * 0.62;
		float roadBeadDot = 1.0 - smoothstep( 0.10, 0.30, length( roadBeadF - roadBeadJ ) );
		float roadBeadSparkle = roadBeadDot * step( 0.52, roadBeadR1 ) * roadBeadFade * ( 1.0 - 0.60 * roadSecondaryMask );
		float roadPaintCov = max( roadWhiteCoverage, roadYellowCoverage );
		float roadPaintEdgeSigned = clamp( ( roadPaintCov - 0.5 ) * 4.0, -1.0, 1.0 ) *
			clamp( roadPaintCov * ( 1.0 - roadPaintCov ) * 4.0, 0.0, 1.0 );
		float roadPaintScuff = roadTireMask * ( 0.40 + 0.60 * roadWearNoise ) *
			( 0.35 + 0.65 * roadWearAmt ) * roadWearDetailFade;

		vec3 roadWhiteFaded = ( uRoadWhitePaint * ( 0.80 + 0.20 * roadWearNoise ) + vec3( 0.09 ) * roadBeadSparkle ) * roadSecondaryPaintTint;
		vec3 roadCrosswalkFaded = ( uRoadWhitePaint * ( 0.90 + 0.10 * roadWearNoise ) + vec3( 0.09 ) * roadBeadSparkle ) * roadSecondaryPaintTint;
		vec3 roadYellowFaded = ( uRoadYellowPaint * ( 0.84 + 0.16 * roadWearNoise ) *
			mix( vec3( 1.0 ), vec3( 0.96, 0.93, 0.82 ), roadWearAmt * 0.6 ) + vec3( 0.07 ) * roadBeadSparkle ) * roadSecondaryPaintTint;
		diffuseColor.rgb = mix( diffuseColor.rgb, roadWhiteFaded, roadLongWhiteCoverage );
		diffuseColor.rgb = mix( diffuseColor.rgb, roadCrosswalkFaded, roadCrosswalkCoverage );
		diffuseColor.rgb = mix( diffuseColor.rgb, roadYellowFaded, roadYellowCoverage );
		// 标线微浮雕对比 + 轮迹压过标线的轻微磨耗
		diffuseColor.rgb *= 1.0 + roadPaintEdgeSigned * 0.07;
		diffuseColor.rgb *= 1.0 - roadPaintScuff * roadPaintCov * 0.14;
		yutaiRoadPaintMask = max( roadWhiteCoverage, roadYellowCoverage );
		yutaiRoadTireMask = roadTireMask;
		yutaiRoadTarMask = clamp( roadCrackLine * ( 1.0 - yutaiRoadPaintMask ) * min( roadPatchAmount, 1.0 ), 0.0, 1.0 );
		yutaiRoadPolish = clamp( roadPolishMask * ( 1.0 - yutaiRoadPaintMask ) +
			roadRutMask * 0.08 * ( 1.0 - yutaiRoadPaintMask ), 0.0, 1.0 );
		yutaiRoadPaintBead = roadBeadSparkle * roadPaintCov;
		yutaiRoadRut = roadRutMask;
		yutaiRoadGrit = roadMineral.x;
		yutaiRoadSeam = roadSeamMask;
		yutaiRoadSecondary = roadSecondaryMask;
		yutaiRoadAggregate = clamp( ( roadAggregate - 0.45 ) * 2.0, 0.0, 1.0 ) * ( 1.0 - yutaiRoadPaintMask );
	}
`;

const ROAD_ROUGHNESS_FRAGMENT = /* glsl */ `
	// ${ROAD_ROUGHNESS_FRAGMENT_MARKER}
	roughnessFactor = mix( roughnessFactor, 0.58, yutaiRoadPaintMask * 0.75 );
	roughnessFactor = mix( roughnessFactor, 0.34, yutaiRoadTarMask * 0.75 );
	roughnessFactor *= 1.0 - yutaiRoadPolish * 0.24;
	roughnessFactor *= 1.0 - yutaiRoadTireMask * 0.08;
	roughnessFactor += yutaiRoadAggregate * 0.10;
	// 白天沥青提高粗糙度下限，避免掠射角乳白环境反射盖住方向光阴影；黄昏/入夜回落保持原样
	roughnessFactor = max( roughnessFactor, mix( 0.78, 0.28, yutaiRoadEvening ) * ( 1.0 - yutaiRoadPaintMask * 0.25 ) );
	// Wave 11：双轮迹车辙滚压微光（仅 ribbon；午后 −0.045 / 黄昏入夜 −0.065 更顺滑）+ 热熔标线玻璃微珠微光
	roughnessFactor -= yutaiRoadRut * mix( 0.045, 0.065, yutaiRoadEvening ) * ( 1.0 - yutaiRoadPaintMask );
	roughnessFactor -= yutaiRoadPaintBead * 0.09;
	// 近景细矿物颗粒微粗糙度起伏（零均值，仅近景有效，中远景已带限归零）
	roughnessFactor += yutaiRoadGrit * 0.035 * ( 1.0 - yutaiRoadPaintMask );
	// Wave 12：灌缝沥青带略更光泽（午后 −0.16 / 黄昏入夜 −0.13）
	roughnessFactor -= yutaiRoadSeam * mix( 0.16, 0.13, yutaiRoadEvening ) * ( 1.0 - yutaiRoadPaintMask );
	// Wave 12.1：老城/次级砂尘风化路面略干涩哑光（+0.035，有界；主干道 yutaiRoadSecondary == 0 不变）
	roughnessFactor += yutaiRoadSecondary * 0.035 * ( 1.0 - yutaiRoadPaintMask );
	roughnessFactor = clamp( roughnessFactor, 0.08, 1.0 );
`;

const ROAD_NORMAL_FRAGMENT = /* glsl */ `
	// ${ROAD_NORMAL_FRAGMENT_MARKER}
	{
		// 碎石骨料微法线扰动（近景掠射光下的颗粒质感；中远景淡出避免高频高光白点闪烁）
		float roadBumpDistFade = 1.0 - smoothstep( 10.0, 28.0, length( cameraPosition - vRoadWorldPos ) );
		vec2 roadBumpP = vRoadWorldPos.xz * 72.0;
		float roadBumpC = roadNoise( roadBumpP );
		float roadBumpX = roadNoise( roadBumpP + vec2( 0.85, 0.0 ) );
		float roadBumpZ = roadNoise( roadBumpP + vec2( 0.0, 0.85 ) );
		float roadBumpStr = 0.22 * ( 1.0 - yutaiRoadPaintMask ) * ( 0.35 + 0.65 * yutaiRoadAggregate ) * roadBumpDistFade;
		vec3 roadBumpView = ( viewMatrix * vec4( roadBumpX - roadBumpC, 0.0, roadBumpZ - roadBumpC, 0.0 ) ).xyz * roadBumpStr;
		// Wave 11：第二级细矿物微法线（仅 1–8 m 近景，中远距离淡出，避免高频高光白点闪烁）
		float roadFineBumpDistFade = 1.0 - smoothstep( 4.0, 12.0, length( cameraPosition - vRoadWorldPos ) );
		vec2 roadBumpP2 = roadBumpP * 1.85 + vec2( 11.3, 4.7 );
		float roadBumpC2 = roadNoise( roadBumpP2 );
		float roadBumpX2 = roadNoise( roadBumpP2 + vec2( 0.85, 0.0 ) );
		float roadBumpZ2 = roadNoise( roadBumpP2 + vec2( 0.0, 0.85 ) );
		vec3 roadBumpView2 = ( viewMatrix * vec4( roadBumpX2 - roadBumpC2, 0.0, roadBumpZ2 - roadBumpC2, 0.0 ) ).xyz *
			0.11 * ( 1.0 - yutaiRoadPaintMask ) * roadFineBumpDistFade;
		normal = normalize( normal + roadBumpView + roadBumpView2 );
	}
`;

const ROAD_LIGHTS_MAPS_PRE = /* glsl */ `
	// ${ROAD_LIGHTS_MAPS_PRE_MARKER}
	#if defined( RE_IndirectDiffuse )
		vec3 roadPreMapIrradiance = irradiance;
	#endif
	#if defined( RE_IndirectSpecular )
		vec3 roadPreMapRadiance = radiance;
	#endif
`;

const ROAD_LIGHTS_MAPS_POST = /* glsl */ `
	// ${ROAD_LIGHTS_MAPS_POST_MARKER}
	{
		// Three.js 0.188 的 lights_fragment_maps 将无遮挡天空 IBL 直接累加到 irradiance / radiance；
		// 午后日光下压低 IBL 增量以突出 26° 方向光投影对比度，黄昏/入夜（yutaiRoadEvening -> 1）保持 100% 原样。
		float roadDayIblScale = mix( 0.54, 1.0, yutaiRoadEvening );
		#if defined( RE_IndirectDiffuse )
			vec3 roadIblDiffuse = max( irradiance - roadPreMapIrradiance, vec3( 0.0 ) );
			irradiance = roadPreMapIrradiance + roadIblDiffuse * roadDayIblScale;
		#endif
		#if defined( RE_IndirectSpecular )
			vec3 roadIblSpecular = max( radiance - roadPreMapRadiance, vec3( 0.0 ) );
			radiance = roadPreMapRadiance + roadIblSpecular * mix( 0.45, 1.0, yutaiRoadEvening );
		#endif
	}
`;

const ROAD_SPECULAR_FRAGMENT = /* glsl */ `
	// ${ROAD_SPECULAR_FRAGMENT_MARKER}
	{
		// 黄昏 / 入夜掠射角暖色高光：抛光轮迹上的自然环境反光，午后不开启
		if ( yutaiRoadEvening > 0.001 && yutaiRoadPolish > 0.001 ) {
			float roadNdotV = clamp( dot( normalize( vViewPosition ), normal ), 0.0, 1.0 );
			float roadGraze = pow( 1.0 - roadNdotV, 4.0 );
			vec3 roadSun = normalize( uRoadSunDir );
			vec3 roadV = normalize( cameraPosition - vRoadWorldPos );
			vec2 roadVFlat = normalize( roadV.xz + vec2( 0.0001 ) );
			vec2 roadSFlat = normalize( roadSun.xz + vec2( 0.0001 ) );
			float roadSunAlign = clamp( dot( roadVFlat, roadSFlat ) * 0.5 + 0.5, 0.0, 1.0 );
			float roadSunPower = smoothstep( 0.0, 0.16, roadSun.y ) * 0.55 + 0.45;
			vec3 roadWarm = mix( uRoadSunFogColor, vec3( 1.0, 0.72, 0.42 ), 0.35 );
			vec3 roadWarmSheen = roadWarm * ( 0.045 + 0.085 * roadSunAlign ) * roadGraze * yutaiRoadPolish * yutaiRoadEvening * roadSunPower;
			outgoingLight += roadWarmSheen;
		}
		// 白天专属：深阴影沥青的昼间出射辐射下限 + 冷蓝偏移收敛（26° 午后阴影落点 sRGB luma ~52–57）；
		// 黄昏/入夜（yutaiRoadEvening == 1）roadDayWeight 严格为 0，分支不执行、零新增运算，保持逐位一致。
		float roadDayWeight = 1.0 - yutaiRoadEvening;
		if ( roadDayWeight > 0.001 ) {
			float roadAlbedoLum = max( dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ), 0.0001 );
			float roadFloorRefLum = max( roadAlbedoLum, 0.088 );
			// 与 diffuseColor.rgb 成正比的出射辐射下限（仅对极暗骨料/沟槽做轻微下限托举，保留全部骨料/轮迹/路缘/标线微对比；
			// 最暗沟槽/裂缝阴影仍落在 sRGB ≥ 44–48，不会压入 luma 30 以下）
			vec3 roadFloorTarget = diffuseColor.rgb * ( roadFloorRefLum / roadAlbedoLum ) * vec3( 0.95, 1.03, 1.16 ) * 0.51;
			float roadOutLum = dot( outgoingLight, vec3( 0.2126, 0.7152, 0.0722 ) );
			float roadFloorLum = max( dot( roadFloorTarget, vec3( 0.2126, 0.7152, 0.0722 ) ), 0.0001 );
			float roadShadowW = 1.0 - smoothstep( roadFloorLum * 0.90, roadFloorLum * 1.95, roadOutLum );
			vec3 roadLifted = max( outgoingLight, roadFloorTarget );
			outgoingLight = mix( outgoingLight, roadLifted, roadDayWeight );
			// 深阴影冷蓝收敛：限制蓝通道相对 R/G 的冷板岩比例（B - R 约 8–10 sRGB），杜绝深海军蓝；满日照区域 shadowW 为 0 不受影响
			float roadBlueCap = max( roadFloorTarget.b, max( roadLifted.r, roadLifted.g ) * 1.16 );
			outgoingLight.b = mix( outgoingLight.b, min( outgoingLight.b, roadBlueCap ), roadDayWeight * roadShadowW );
		}
	}
`;

function cloneRoadTexture(
  texture: THREE.Texture,
  repeatX: number,
  repeatY: number,
): THREE.Texture {
  const clone = texture.clone();
  clone.colorSpace = texture.colorSpace;
  clone.channel = 0;
  clone.wrapS = THREE.RepeatWrapping;
  clone.wrapT = THREE.RepeatWrapping;
  clone.repeat.set(repeatX, repeatY);
  clone.needsUpdate = true;
  return clone;
}

/**
 * Create a MeshStandardMaterial-based road ribbon material with procedural
 * lane markings, world-space repair patches and directional height fog.
 */
export function createRoadMaterial(
  options: RoadMaterialOptions = {},
): THREE.MeshStandardMaterial {
  const uniforms = createRoadUniforms(options);
  const width = uniforms.uRoadWidth.value;
  const acrossModeValue = uniforms.uRoadAcrossMode.value;
  const tileSize = Math.max(0.5, options.textureScaleMeters ?? 4);
  const repeatX = 1 / tileSize;
  const repeatY = acrossModeValue < 0.5 ? width / tileSize : 1 / tileSize;

  const src = options.textures ?? null;
  const map = src?.diffuse ? cloneRoadTexture(src.diffuse, repeatX, repeatY) : null;
  const normalMap = src?.normal ? cloneRoadTexture(src.normal, repeatX, repeatY) : null;
  const armMap = src?.arm ? cloneRoadTexture(src.arm, repeatX, repeatY) : null;

  const material = new THREE.MeshStandardMaterial({
    name: options.name ?? 'yutai-road',
    color: new THREE.Color(options.color ?? (map ? '#FFFFFF' : '#55585D')),
    map,
    normalMap,
    roughnessMap: armMap,
    metalnessMap: armMap,
    aoMap: armMap,
    roughness: options.roughness ?? (map ? 0.92 : 0.96),
    metalness: options.metalness ?? 0,
    envMapIntensity: options.envMapIntensity ?? 0.8,
    vertexColors: options.vertexColors ?? false,
    side: options.side ?? THREE.FrontSide,
  });
  const normalScale = options.normalScale ?? 1;
  material.normalScale.set(normalScale, normalScale);
  if (options.polygonOffset) {
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -1;
  }

  const previous = material.onBeforeCompile;
  const previousCacheKey = material.customProgramCacheKey
    ? material.customProgramCacheKey.call(material)
    : '';
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);

    shader.uniforms.uRoadWidth = uniforms.uRoadWidth;
    shader.uniforms.uRoadAcrossMode = uniforms.uRoadAcrossMode;
    shader.uniforms.uRoadLaneCountPerSide = uniforms.uRoadLaneCountPerSide;
    shader.uniforms.uRoadBikeLaneWidth = uniforms.uRoadBikeLaneWidth;
    shader.uniforms.uRoadDoubleYellow = uniforms.uRoadDoubleYellow;
    shader.uniforms.uRoadDashedLanes = uniforms.uRoadDashedLanes;
    shader.uniforms.uRoadCrosswalkPeriod = uniforms.uRoadCrosswalkPeriod;
    shader.uniforms.uRoadCrosswalkOffset = uniforms.uRoadCrosswalkOffset;
    shader.uniforms.uRoadCrosswalkLength = uniforms.uRoadCrosswalkLength;
    shader.uniforms.uRoadWear = uniforms.uRoadWear;
    shader.uniforms.uRoadPatchStrength = uniforms.uRoadPatchStrength;
    shader.uniforms.uRoadWhitePaint = uniforms.uRoadWhitePaint;
    shader.uniforms.uRoadYellowPaint = uniforms.uRoadYellowPaint;
    const fogUniforms = options.fogUniforms ?? getDefaultFogUniforms();
    // 直接引用共享雾 uniform 对象，随 time-of-day 更新实时同步太阳方向与暖色
    shader.uniforms.uRoadSunDir = fogUniforms.uFogSunDir;
    shader.uniforms.uRoadSunFogColor = fogUniforms.uFogSunFogColor;

    if (!shader.vertexShader.includes(ROAD_VERTEX_DECL_MARKER)) {
      if (shader.vertexShader.includes('#include <common>')) {
        shader.vertexShader = shader.vertexShader.replace(
          '#include <common>',
          `#include <common>\n${ROAD_VERTEX_DECL}`,
        );
      }
    }
    if (!shader.vertexShader.includes(ROAD_VERTEX_BODY_MARKER)) {
      if (shader.vertexShader.includes('#include <project_vertex>')) {
        shader.vertexShader = shader.vertexShader.replace(
          '#include <project_vertex>',
          `#include <project_vertex>\n${ROAD_VERTEX_BODY}`,
        );
      }
    }

    if (!shader.fragmentShader.includes(ROAD_FRAGMENT_DECL_MARKER)) {
      if (shader.fragmentShader.includes('#include <common>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <common>',
          `#include <common>\n${ROAD_FRAGMENT_DECL}`,
        );
      }
    }
    if (
      !shader.fragmentShader.includes(ROAD_MAIN_MARKER) &&
      shader.fragmentShader.includes('void main() {')
    ) {
      shader.fragmentShader = shader.fragmentShader.replace(
        'void main() {',
        'void main() {\n\tfloat yutaiRoadPaintMask = 0.0;\n\tfloat yutaiRoadTireMask = 0.0;\n\tfloat yutaiRoadTarMask = 0.0;\n\tfloat yutaiRoadPolish = 0.0;\n\tfloat yutaiRoadAggregate = 0.0;\n\tfloat yutaiRoadEvening = 0.0;\n\tfloat yutaiRoadPaintBead = 0.0;\n\tfloat yutaiRoadRut = 0.0;\n\tfloat yutaiRoadGrit = 0.0;\n\tfloat yutaiRoadSeam = 0.0;\n\tfloat yutaiRoadSecondary = 0.0;',
      );
    }
    if (!shader.fragmentShader.includes(ROAD_COLOR_FRAGMENT_MARKER)) {
      if (shader.fragmentShader.includes('#include <color_fragment>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <color_fragment>',
          `#include <color_fragment>\n${ROAD_COLOR_FRAGMENT}`,
        );
      }
    }
    if (!shader.fragmentShader.includes(ROAD_ROUGHNESS_FRAGMENT_MARKER)) {
      if (shader.fragmentShader.includes('#include <roughnessmap_fragment>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>\n${ROAD_ROUGHNESS_FRAGMENT}`,
        );
      }
    }
    if (!shader.fragmentShader.includes(ROAD_NORMAL_FRAGMENT_MARKER)) {
      if (shader.fragmentShader.includes('#include <normal_fragment_maps>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>\n${ROAD_NORMAL_FRAGMENT}`,
        );
      }
    }
    if (!shader.fragmentShader.includes(ROAD_SPECULAR_FRAGMENT_MARKER)) {
      if (shader.fragmentShader.includes('#include <opaque_fragment>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <opaque_fragment>',
          `${ROAD_SPECULAR_FRAGMENT}\n#include <opaque_fragment>`,
        );
      }
    }
    if (!shader.fragmentShader.includes(ROAD_LIGHTS_MAPS_PRE_MARKER)) {
      if (shader.fragmentShader.includes('#include <lights_fragment_maps>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <lights_fragment_maps>',
          `${ROAD_LIGHTS_MAPS_PRE}\n#include <lights_fragment_maps>`,
        );
      }
    }
    if (!shader.fragmentShader.includes(ROAD_LIGHTS_MAPS_POST_MARKER)) {
      if (shader.fragmentShader.includes('#include <lights_fragment_maps>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <lights_fragment_maps>',
          `#include <lights_fragment_maps>\n${ROAD_LIGHTS_MAPS_POST}`,
        );
      }
    }
  };
  material.customProgramCacheKey = () =>
    previousCacheKey ? `${previousCacheKey}::${ROAD_SHADER_MARKER}` : ROAD_SHADER_MARKER;

  if (options.applyFog !== false) {
    applyDirectionalHeightFog(material, options.fogUniforms ?? getDefaultFogUniforms());
  }

  material.userData.roadUniforms = uniforms;
  return material;
}

/** Convenience: read the mutable road uniforms attached to a material. */
export function getRoadUniforms(material: THREE.Material): RoadUniforms | null {
  const uniforms = material.userData.roadUniforms as RoadUniforms | undefined;
  return uniforms ?? null;
}
