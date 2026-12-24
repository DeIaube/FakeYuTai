import * as THREE from 'three';

/**
 * Sun-direction-aware directional height fog for the Yutai county-town scene.
 *
 * Key properties:
 * - Zero foreground haze below `uFogStart` (360 m; afternoon street-level
 *   onset pushed to `max(uFogStart, 580 m)`), followed by a gentle progressive
 *   aerial-perspective toe (`pow(smoothstep, 1.52)` in afternoon street-level,
 *   `1.28` in afternoon aerial, `1.15` in golden/dusk) so near-mid streets stay
 *   crisp and saturated while distant silhouettes settle softly into the sky.
 * - Ray-integrated exponential altitude attenuation using both `cameraPosition.y`
 *   and `worldPos.y` relative to `uFogHeightBase`, keeping ground-hugging
 *   distant silhouettes cohesive while tall roofs and upward sightlines stay
 *   clean. At the far horizon (`>= 2.1 km`, afternoon street-level from ~1.83 km)
 *   near-horizontal sightlines converge to 100% fog (`factor == 1.0`) so
 *   distant silhouettes dissolve seamlessly into the synced sky-horizon color.
 * - Afternoon street-level far-horizon convergence and horizon-ray falloff use
 *   C2 quintic smootherstep windows (zero first/second derivative at both edges)
 *   to eliminate the horizon row-step derivative kink while preserving exact
 *   `factor == 1.0` convergence at `>= 1.83 km`; golden/dusk keep the exact
 *   Wave 9 smoothstep windows (bit-identical).
 * - Afternoon high-altitude aerial view (`camera.y > 35–115 m` C2 ramp):
 *   effective fog range pushes out to `1.1–3.8 km` and pitch-aware downward
 *   rays compress the horizon radiance toward a clean sky-blue aerial tint
 *   (`0.31, 0.49, 0.76`, ~sRGB 178/199/218, B-R ~+40) so `65–130 m` oblique
 *   aerial views and high-altitude frames stay clean blue instead of chalky
 *   grey-white. All street-level views (`camera.y <= 32 m`) and golden/dusk
 *   presets are unaffected by the aerial path.
 * - Afternoon street-level distant skyline depth (`300–1100 m`, C2 ramp, cap
 *   `0.12`, fading back to calibrated sky color before `1.6 km`) uses a
 *   real-Yutai summer afternoon haze tint (`0.39, 0.538, 0.83`, 85 % mix →
 *   ~sRGB 195/205/220, Y' ~204, B-R ~+25, S ~0.11, CCT ~7840 K matching
 *   measured 2021-07 horizon `#cdd5e6` / ~7820 K) so Shot 03's far skyline
 *   melts naturally into the summer sky while Shots 01/19 stay razor-crisp
 *   inside `0–300 m` and Shot 16's `>= 1.85 km` sky convergence stays exact
 *   (`factor == 1.0`).
 * - High-altitude afternoon (`camera.y >= 120–140 m`) peripheral depth gradient
 *   (`dist > 230–470 m`, cap `0.22`, clean sky-blue tint) gives Shot 22 / 14
 *   subtle aerial perspective separation while the center town stays crisp;
 *   strictly zero for street-level cameras (`<= 120 m`) and golden/dusk
 *   (`afternoonWeight == 0`).
 * - Solar-elevation-driven scattering transition encoded purely through
 *   `uFogSunDir.y`: clear afternoon hemisphere gradient + tight Mie sun glow →
 *   golden-hour widened horizon halo → dusk/blue-hour narrow western afterglow
 *   belt with gentler mid-range opacity. Looking away from the sun
 *   (`sunAlign <= 0`) converges exactly to `uFogBackColor`.
 * - The uniforms object is shared live across every patched material: calling
 *   `updateFogUniforms` in place updates the whole scene without touching
 *   individual materials, and re-calling `applyDirectionalHeightFog` simply
 *   re-binds to the supplied bundle with zero shader recompilation.
 */

export const FOG_HEIGHT_START = 360;
export const FOG_HEIGHT_END = 2100;
export const FOG_HEIGHT_MAX_FACTOR = 1.0;
export const FOG_HEIGHT_FALLOFF = 0.012;

/** Default sun direction: afternoon sun over Yutai (azimuth 245°, elevation 26°, pointing *toward* the sun). */
export const DEFAULT_SUN_DIRECTION = new THREE.Vector3(-0.814584, 0.438371, 0.379847).normalize();

/** Calm warm grey seen when looking toward the afternoon sun. */
export const DEFAULT_FOG_SUN_COLOR = new THREE.Color('#CFC3B4');
/** Calm cool blue-grey seen when looking away from the afternoon sun. */
export const DEFAULT_FOG_BACK_COLOR = new THREE.Color('#AEBFD2');

/** Backward-compatible time-of-day selector for fog presets. */
export type FogTimeOfDay = 'afternoon' | 'golden' | 'dusk';

export interface FogTimeOfDayPreset {
  /** Direction pointing *toward* the sun (world space), normalised on apply. */
  readonly sunDirection: readonly [number, number, number];
  /** Fog colour when looking toward the sun (warm solar scattering). */
  readonly sunColor: string;
  /** Fog colour when looking away from the sun (cool sky fill). */
  readonly backColor: string;
}

/**
 * Built-in fog palettes mirroring `TIME_OF_DAY_PRESETS` in
 * `src/environment/skyAndLighting.ts`, so callers can switch the shared bundle
 * directly or keep using `updateFogUniforms` with the same values.
 */
export const FOG_TOD_PRESETS: Readonly<Record<FogTimeOfDay, FogTimeOfDayPreset>> = Object.freeze({
  afternoon: Object.freeze({
    // Azimuth 245°, elevation 26° — sunDir.y ≈ +0.438371.
    sunDirection: Object.freeze([-0.814584, 0.438371, 0.379847] as const),
    sunColor: '#cfc3b4',
    backColor: '#aebfd2',
  }),
  golden: Object.freeze({
    // Azimuth 250°, elevation 9° — sunDir.y ≈ +0.156.
    sunDirection: Object.freeze([-0.928123, 0.156434, 0.337809] as const),
    sunColor: '#e4a86e',
    backColor: '#887f9a',
  }),
  dusk: Object.freeze({
    // Azimuth 258°, elevation 2.5° — sunDir.y ≈ +0.044 (blue hour).
    sunDirection: Object.freeze([-0.977217, 0.043619, 0.207714] as const),
    sunColor: '#c47b5f',
    backColor: '#17203f',
  }),
});

export type FogUniforms = {
  uFogSunDir: { value: THREE.Vector3 };
  uFogSunFogColor: { value: THREE.Color };
  uFogBackColor: { value: THREE.Color };
  uFogStart: { value: number };
  uFogEnd: { value: number };
  uFogMaxFactor: { value: number };
  uFogHeightFalloff: { value: number };
  uFogHeightBase: { value: number };
};

export interface FogUniformOptions {
  /** Direction pointing *toward* the sun (world space). Normalised on update. */
  sunDirection?: THREE.Vector3 | readonly [number, number, number];
  /** Fog colour when looking toward the sun (warm apricot-gold grey). */
  sunColor?: THREE.ColorRepresentation;
  /** Fog colour when looking away from the sun (warm blue-grey). */
  backColor?: THREE.ColorRepresentation;
  start?: number;
  end?: number;
  maxFactor?: number;
  heightFalloff?: number;
  heightBase?: number;
}

export interface FogUpdateParams extends FogUniformOptions {}

function setVector3(target: THREE.Vector3, value: THREE.Vector3 | readonly [number, number, number]): void {
  if (Array.isArray(value)) {
    target.set(value[0] ?? 0, value[1] ?? 0, value[2] ?? 0);
  } else {
    target.copy(value as THREE.Vector3);
  }
  if (target.lengthSq() < 1e-8) target.set(0, 1, 0);
  target.normalize();
}

/** Create a fresh, shared set of fog uniforms with the county-town defaults. */
export function createFogUniforms(options: FogUniformOptions = {}): FogUniforms {
  const uniforms: FogUniforms = {
    uFogSunDir: { value: DEFAULT_SUN_DIRECTION.clone() },
    uFogSunFogColor: { value: DEFAULT_FOG_SUN_COLOR.clone() },
    uFogBackColor: { value: DEFAULT_FOG_BACK_COLOR.clone() },
    uFogStart: { value: FOG_HEIGHT_START },
    uFogEnd: { value: FOG_HEIGHT_END },
    uFogMaxFactor: { value: FOG_HEIGHT_MAX_FACTOR },
    uFogHeightFalloff: { value: FOG_HEIGHT_FALLOFF },
    uFogHeightBase: { value: 0 },
  };
  updateFogUniforms(uniforms, options);
  return uniforms;
}

/** Update the shared fog uniforms in place (avoids recompiling materials). */
export function updateFogUniforms(uniforms: FogUniforms, params: FogUpdateParams = {}): FogUniforms {
  if (params.sunDirection !== undefined) setVector3(uniforms.uFogSunDir.value, params.sunDirection);
  if (params.sunColor !== undefined) uniforms.uFogSunFogColor.value.set(params.sunColor);
  if (params.backColor !== undefined) uniforms.uFogBackColor.value.set(params.backColor);
  if (params.start !== undefined) uniforms.uFogStart.value = params.start;
  if (params.end !== undefined) uniforms.uFogEnd.value = params.end;
  if (params.maxFactor !== undefined) uniforms.uFogMaxFactor.value = params.maxFactor;
  if (params.heightFalloff !== undefined) uniforms.uFogHeightFalloff.value = params.heightFalloff;
  if (params.heightBase !== undefined) uniforms.uFogHeightBase.value = params.heightBase;
  return uniforms;
}

/** Apply a built-in time-of-day fog preset (`afternoon` / `golden` / `dusk`) in place. */
export function applyFogTimeOfDay(uniforms: FogUniforms, tod: FogTimeOfDay): FogUniforms {
  const preset = FOG_TOD_PRESETS[tod];
  return updateFogUniforms(uniforms, {
    sunDirection: preset.sunDirection,
    sunColor: preset.sunColor,
    backColor: preset.backColor,
  });
}

let sharedDefaultFog: FogUniforms | null = null;

/** Lazily created process-wide default fog uniforms shared by all materials. */
export function getDefaultFogUniforms(): FogUniforms {
  if (!sharedDefaultFog) sharedDefaultFog = createFogUniforms();
  return sharedDefaultFog;
}

/** Convenience: derive the fog sun direction from a directional/point light. */
export function updateFogSunFromLight(
  uniforms: FogUniforms,
  light: THREE.Object3D,
  worldTarget?: THREE.Vector3,
): FogUniforms {
  const dir = new THREE.Vector3();
  if (light instanceof THREE.DirectionalLight) {
    dir.copy(light.position).sub(light.target.position);
  } else {
    dir.copy(light.position);
  }
  if (worldTarget) dir.sub(worldTarget);
  return updateFogUniforms(uniforms, { sunDirection: dir });
}

const FOG_VERTEX_DECL = /* glsl */ `// yutai-height-fog-v9-vertex-decl
varying vec3 vFogWorldPos;`;

const FOG_VERTEX_BODY = /* glsl */ `
	{
		// yutai-height-fog-v9-vertex-body
		vec4 yutaiFogWorld = vec4( transformed, 1.0 );
		#ifdef USE_INSTANCING
			yutaiFogWorld = instanceMatrix * yutaiFogWorld;
		#endif
		yutaiFogWorld = modelMatrix * yutaiFogWorld;
		vFogWorldPos = yutaiFogWorld.xyz;
	}
`;

const FOG_FRAGMENT_DECL = /* glsl */ `
// yutai-height-fog-v9-fragment-decl
varying vec3 vFogWorldPos;
uniform vec3 uFogSunDir;
uniform vec3 uFogSunFogColor;
uniform vec3 uFogBackColor;
uniform float uFogStart;
uniform float uFogEnd;
uniform float uFogMaxFactor;
uniform float uFogHeightFalloff;
uniform float uFogHeightBase;

vec3 yutaiSafeFogSunDir() {
	float lenSq = dot( uFogSunDir, uFogSunDir );
	return lenSq > 0.00000001 ? uFogSunDir * inversesqrt( lenSq ) : vec3( 0.0, 1.0, 0.0 );
}

// Quintic C2-continuous smoothstep: zero first and second derivatives at both
// edges, used to eliminate far-horizon blend derivative kinks.
float yutaiSmootherStep( float edge0, float edge1, float x ) {
	float t = clamp( ( x - edge0 ) / ( edge1 - edge0 ), 0.0, 1.0 );
	return t * t * t * ( t * ( t * 6.0 - 15.0 ) + 10.0 );
}

// uFogSunDir.y encodes the active solar elevation:
// afternoon (high sun) → golden hour (~0.04..0.20) → dusk / blue hour (<= 0.04).
float yutaiFogGoldenWeight( float sunElevation ) {
	return smoothstep( 0.04, 0.10, sunElevation ) * ( 1.0 - smoothstep( 0.20, 0.34, sunElevation ) );
}

float yutaiFogDuskWeight( float sunElevation ) {
	return 1.0 - smoothstep( 0.04, 0.14, sunElevation );
}

vec3 yutaiDirectionalFogColor( vec3 worldPos ) {
	vec3 viewDir = normalize( worldPos - cameraPosition );
	vec3 sunDir = yutaiSafeFogSunDir();
	float sunAlign = clamp( dot( viewDir, sunDir ), -1.0, 1.0 );
	float forwardAlign = max( sunAlign, 0.0 );
	float sunElevation = clamp( sunDir.y, -1.0, 1.0 );
	float goldenWeight = yutaiFogGoldenWeight( sunElevation );
	float duskWeight = yutaiFogDuskWeight( sunElevation );
	float afternoonWeight = ( 1.0 - goldenWeight ) * ( 1.0 - duskWeight ) * step( 0.20, sunElevation );

	// Afternoon: broad clear-sky hemisphere gradient + tight forward Mie sun glow.
	// Blends and glow are strictly zero for sunAlign <= 0 → exact uFogBackColor away from sun.
	float afternoonBlend = smoothstep( 0.0, 0.85, sunAlign );
	vec3 afternoonColor = mix( uFogBackColor, uFogSunFogColor, afternoonBlend );
	afternoonColor += uFogSunFogColor * ( pow( forwardAlign, 6.0 ) * 0.02 );

	// Afternoon altitude- & pitch-aware clean sky-blue aerial tint: ramps in by
	// ~65–80 m so oblique aerial views stay clean sky-blue instead of chalky
	// grey-white; strictly zero for street-level cameras (< 25 m) and golden/dusk.
	float camHeight = max( 0.0, cameraPosition.y - uFogHeightBase );
	vec3 cleanSkyBlue = vec3( 0.31, 0.49, 0.76 );
	float aerialTintGate = yutaiSmootherStep( 25.0, 80.0, camHeight ) * afternoonWeight;
	float aerialDownTone = aerialTintGate * yutaiSmootherStep( 0.018, 0.035, -viewDir.y );
	afternoonColor = mix( afternoonColor, cleanSkyBlue, aerialDownTone );

	// Street-level afternoon distant skyline tint (~300–1600 m window) calibrated
	// to the measured 2021-07 Yutai summer afternoon horizon haze (#cdd5e6):
	// 85 % mix lands ~sRGB 195/205/220, Y' ~204, B-R ~+25, S ~0.11, CCT ~7840 K.
	// Zero inside 0–300 m (Shots 01/19 crisp) and fades fully back to calibrated
	// afternoonColor before Shot 16's >= 1.85 km sky-sync horizon.
	float viewDist = length( worldPos - cameraPosition );
	float lowStreetGate = afternoonWeight * ( 1.0 - yutaiSmootherStep( 32.0, 70.0, camHeight ) );
	float skylineTint = yutaiSmootherStep( 300.0, 650.0, viewDist )
		* ( 1.0 - yutaiSmootherStep( 1150.0, 1600.0, viewDist ) );
	vec3 yutaiSummerHaze = vec3( 0.39, 0.538, 0.83 );
	afternoonColor = mix( afternoonColor, yutaiSummerHaze, lowStreetGate * skylineTint * 0.85 );

	// Golden hour: widened, warmer solar azimuth halo grazing the western horizon.
	float goldenBlend = smoothstep( 0.0, 0.84, sunAlign );
	vec3 goldenColor = mix( uFogBackColor, uFogSunFogColor, goldenBlend );
	float horizonGrazing = exp( -max( viewDir.y, 0.0 ) * 5.5 );
	float goldenHalo = pow( forwardAlign, 3.5 ) * horizonGrazing;
	goldenColor += uFogSunFogColor * ( goldenHalo * 0.20 );

	// Dusk / blue hour: compress the salmon-amber afterglow into a narrow western horizon belt.
	float duskBelt = smoothstep( 0.0, 0.92, sunAlign ) * exp( -abs( viewDir.y ) * 7.5 );
	vec3 duskColor = mix( uFogBackColor, uFogSunFogColor, clamp( duskBelt, 0.0, 1.0 ) );

	vec3 color = mix( afternoonColor, goldenColor, goldenWeight );
	return mix( color, duskColor, duskWeight );
}

float yutaiDirectionalFogFactor( vec3 worldPos ) {
	vec3 ray = worldPos - cameraPosition;
	float dist = length( ray );
	vec3 viewDir = ray / max( dist, 0.0001 );

	vec3 sunDir = yutaiSafeFogSunDir();
	float sunElevation = clamp( sunDir.y, -1.0, 1.0 );
	float goldenWeight = yutaiFogGoldenWeight( sunElevation );
	float duskWeight = yutaiFogDuskWeight( sunElevation );
	float afternoonWeight = ( 1.0 - goldenWeight ) * ( 1.0 - duskWeight ) * step( 0.20, sunElevation );

	// Afternoon high-altitude aerial view (camera.y > 40 m): push the effective fog
	// range out to 1.1–3.8 km so foreground/midground city blocks stay haze-free.
	// Afternoon street-level views push onset out to >= 580 m so 0–580 m stays
	// completely haze-free and 600–900 m corridor blocks stay crisp and saturated.
	float camHeight = max( 0.0, cameraPosition.y - uFogHeightBase );
	float fragHeight = max( 0.0, worldPos.y - uFogHeightBase );
	// C2 altitude ramp: reaches full aerial handling by ~115 m so 65–130 m oblique
	// aerial views suppress chalky wash while street cameras (<= 32 m) stay exact 0.
	float aerialFactor = yutaiSmootherStep( 35.0, 115.0, camHeight ) * afternoonWeight;
	float streetAfternoon = afternoonWeight * ( 1.0 - aerialFactor );
	float effStart = mix( mix( uFogStart, max( uFogStart, 580.0 ), streetAfternoon ), 1100.0, aerialFactor );
	float effEnd = mix( uFogEnd, 3800.0, aerialFactor );

	// High-altitude afternoon peripheral depth gradient (Shot 22 / 14 / 15):
	// center town stays razor-crisp inside ~230 m while far periphery (230–470 m+)
	// gains subtle clean-sky-blue aerial separation capped at 0.22 weight.
	float highAltitudeGate = yutaiSmootherStep( 120.0, 140.0, cameraPosition.y ) * afternoonWeight;
	float peripheralRamp = yutaiSmootherStep( 230.0, 470.0, dist );
	float aerialDepthCue = 0.22 * highAltitudeGate * peripheralRamp;

	// Street-level afternoon distant skyline depth (Shot 03; Shots 01/19 stay crisp
	// inside 0–300 m): C2 ramp across 300–1100 m, capped at 0.12 weight; strictly
	// afternoon + low-altitude only.
	float lowStreetGate = afternoonWeight * ( 1.0 - yutaiSmootherStep( 32.0, 70.0, camHeight ) );
	float skylineRamp = yutaiSmootherStep( 300.0, 1100.0, dist );
	float skylineDepthCue = 0.12 * lowStreetGate * skylineRamp;

	float rawRange = ( dist - effStart ) / max( effEnd - effStart, 0.001 );
	// Hard zero below effStart → crisp foreground streets, shopfronts, trees, bridges.
	// Afternoon skyline / peripheral depth cues still apply in their distance bands.
	if ( rawRange <= 0.0 ) return mix( skylineDepthCue, 1.0, aerialDepthCue );

	// Afternoon tightens the mid-ground onset toe (1.52 street-level, 1.28 aerial)
	// so 360–900 m buildings and poplar belts stay crisp; golden / dusk keep the
	// exact 1.15 curve.
	float rangeExp = mix( mix( 1.28, 1.52, streetAfternoon ), 1.15, clamp( goldenWeight + duskWeight, 0.0, 1.0 ) );
	float range = pow( smoothstep( 0.0, 1.0, clamp( rawRange, 0.0, 1.0 ) ), rangeExp );

	// Exponential altitude attenuation integrated along the camera→fragment ray:
	// ground-hugging distant silhouettes stay cohesive in horizon aerial perspective,
	// while tall roofs and upward skyward sightlines attenuate cleanly (no grey milk).
	float k = max( uFogHeightFalloff, 0.0 );
	float kDelta = k * ( fragHeight - camHeight );
	float rayDensity;
	if ( abs( kDelta ) > 0.0001 ) {
		rayDensity = ( exp( -k * camHeight ) - exp( -k * fragHeight ) ) / kDelta;
	} else {
		rayDensity = exp( -k * camHeight );
	}
	float upwardFade = exp( -max( viewDir.y, 0.0 ) * 0.9 );
	float heightFade = clamp( rayDensity * upwardFade, 0.0, 1.0 );

	// Near-horizontal horizon sightlines converge to a seamless 100% blend at the far horizon.
	// Afternoon street-level views tighten inside uFogEnd (rawRange 0.32–0.82 of
	// effStart–effEnd = 580–2100 m → ~1.07–1.83 km) so the first far silhouette band
	// already reaches calibrated fog color; golden / dusk and aerial views retain the
	// exact Wave 9 smoothstep 0.45–1.0 convergence window.
	float horizonBandInner = mix( 0.028, 0.036, streetAfternoon );
	float horizonBandOuter = mix( 0.085, 0.098, streetAfternoon );
	float convStart = mix( 0.45, 0.32, streetAfternoon );
	float convEnd = mix( 1.0, 0.82, streetAfternoon );
	float clampedRange = clamp( rawRange, 0.0, 1.0 );
	float horizonRay = 1.0 - smoothstep( horizonBandInner, horizonBandOuter, abs( viewDir.y ) );
	float farHorizonConvergence = horizonRay * smoothstep( convStart, convEnd, clampedRange );
	// Street-level afternoon alone uses C2 quintic smootherstep windows so the
	// Shot 16 far-horizon blend has no row-step derivative kink while still hitting
	// exact factor 1.0 at >= 1.83 km. mix(..., 0.0) keeps golden/dusk/aerial
	// bit-identical to Wave 9.
	float horizonRaySmooth = 1.0 - yutaiSmootherStep( horizonBandInner, horizonBandOuter, abs( viewDir.y ) );
	float convSmooth = yutaiSmootherStep( convStart, convEnd, clampedRange );
	float farHorizonSmooth = horizonRaySmooth * convSmooth;
	farHorizonConvergence = mix( farHorizonConvergence, farHorizonSmooth, streetAfternoon );
	range = mix( range, 1.0, farHorizonConvergence * streetAfternoon );
	heightFade = mix( heightFade, 1.0, farHorizonConvergence );

	// Dusk / blue hour stays gentler at mid-range so lamps and shopfronts remain vivid,
	// then lifts smoothly back to uFogMaxFactor at the far horizon for seamless sky match.
	float duskAtten = mix( 0.85, 1.0, farHorizonConvergence );
	float effectiveMaxFactor = uFogMaxFactor * mix( 1.0, duskAtten, duskWeight );

	// High-altitude downward-looking afternoon rays: attenuate haze opacity while
	// preserving true viewDir.y ≈ 0 far-horizon convergence at >= 3.8 km.
	float aerialDownRay = smoothstep( 0.022, 0.085, -viewDir.y );
	effectiveMaxFactor *= mix( 1.0, 0.44, aerialFactor * aerialDownRay );

	float fogFactor = clamp( range * heightFade * effectiveMaxFactor, 0.0, 1.0 );
	// Early-out preserves exact 1.0 for Shot 16's >= 1.85 km horizon convergence.
	if ( fogFactor >= 1.0 ) return 1.0;
	// Afternoon skyline / peripheral depth cues blend toward clean sky-blue; both
	// cues are exactly 0 for golden/dusk (afternoonWeight == 0 → bit-identical).
	fogFactor = mix( fogFactor, 1.0, skylineDepthCue );
	return mix( fogFactor, 1.0, aerialDepthCue );
}
`;

const FOG_FRAGMENT_BODY = /* glsl */ `
	{
		// yutai-height-fog-v9-fragment-body
		float yutaiFogFactor = yutaiDirectionalFogFactor( vFogWorldPos );
		if ( yutaiFogFactor > 0.0001 ) {
			vec3 yutaiFogColor = yutaiDirectionalFogColor( vFogWorldPos );
			gl_FragColor.rgb = mix( gl_FragColor.rgb, yutaiFogColor, yutaiFogFactor );
		}
	}
`;

const FOG_PATCHED_KEY = 'yutai-directional-height-fog-v9';
const PATCH_FLAG = '__yutaiDirectionalHeightFog';
const VERTEX_DECL_MARKER = 'yutai-height-fog-v9-vertex-decl';
const VERTEX_BODY_MARKER = 'yutai-height-fog-v9-vertex-body';
const FRAGMENT_DECL_MARKER = 'yutai-height-fog-v9-fragment-decl';
const FRAGMENT_BODY_MARKER = 'yutai-height-fog-v9-fragment-body';

interface PatchedMaterialData {
  /** Shared uniform bundle currently bound to this material's shader. */
  uniforms: FogUniforms;
  /** Live `shader.uniforms` maps captured on compile, for zero-recompile re-binding. */
  shaderUniformMaps: Set<Record<string, THREE.IUniform>>;
}

/**
 * Bind the material's shader uniform entries directly to the shared bundle's
 * `{ value }` objects. In-place `updateFogUniforms` calls then propagate
 * immediately without touching individual materials.
 */
function bindUniformBundle(target: Record<string, THREE.IUniform>, source: FogUniforms): void {
  target.uFogSunDir = source.uFogSunDir;
  target.uFogSunFogColor = source.uFogSunFogColor;
  target.uFogBackColor = source.uFogBackColor;
  target.uFogStart = source.uFogStart;
  target.uFogEnd = source.uFogEnd;
  target.uFogMaxFactor = source.uFogMaxFactor;
  target.uFogHeightFalloff = source.uFogHeightFalloff;
  target.uFogHeightBase = source.uFogHeightBase;
}

/**
 * Inject the directional height fog into any built-in Three.js material that
 * uses the standard shader chunks (MeshStandardMaterial, MeshPhysicalMaterial,
 * MeshLambertMaterial, MeshBasicMaterial, …). Chainable: any existing
 * `onBeforeCompile` handler is preserved and runs first.
 *
 * Idempotent: calling again on an already-patched material re-binds it to the
 * supplied shared `fogUniforms` bundle in place with zero shader recompilation.
 */
export function applyDirectionalHeightFog<T extends THREE.Material>(
  material: T,
  fogUniforms: FogUniforms,
): T {
  const data = (material.userData as Record<string, unknown>)[PATCH_FLAG] as
    | PatchedMaterialData
    | undefined;

  if (data) {
    // Already patched: keep the compiled shader/program, just re-bind to the
    // newly supplied shared uniform bundle (same bundle → pure no-op).
    if (data.uniforms !== fogUniforms) {
      data.uniforms = fogUniforms;
      for (const shaderUniforms of data.shaderUniformMaps) {
        bindUniformBundle(shaderUniforms, fogUniforms);
      }
    }
    return material;
  }

  // Built-in scene fog would double-fog the materials; disable it.
  (material as THREE.Material & { fog?: boolean }).fog = false;

  const previousOnBeforeCompile = material.onBeforeCompile;
  const previousCacheKey = material.customProgramCacheKey
    ? material.customProgramCacheKey.call(material)
    : '';

  const patchedData: PatchedMaterialData = {
    uniforms: fogUniforms,
    shaderUniformMaps: new Set(),
  };

  material.onBeforeCompile = (shader, renderer) => {
    if (typeof previousOnBeforeCompile === 'function') {
      previousOnBeforeCompile.call(material, shader, renderer);
    }

    // Direct live binding to the shared uniform bundle captured in `patchedData`.
    patchedData.shaderUniformMaps.add(shader.uniforms);
    bindUniformBundle(shader.uniforms, patchedData.uniforms);

    // Vertex: world position varying (guarded against duplicate injection).
    if (!shader.vertexShader.includes(VERTEX_DECL_MARKER)) {
      if (shader.vertexShader.includes('#include <common>')) {
        shader.vertexShader = shader.vertexShader.replace(
          '#include <common>',
          `#include <common>\n${FOG_VERTEX_DECL}`,
        );
      } else if (shader.vertexShader.includes('void main() {')) {
        shader.vertexShader = shader.vertexShader.replace(
          'void main() {',
          `${FOG_VERTEX_DECL}\nvoid main() {`,
        );
      }
    }
    if (!shader.vertexShader.includes(VERTEX_BODY_MARKER)) {
      if (shader.vertexShader.includes('#include <project_vertex>')) {
        shader.vertexShader = shader.vertexShader.replace(
          '#include <project_vertex>',
          `#include <project_vertex>\n${FOG_VERTEX_BODY}`,
        );
      }
    }

    // Fragment: declarations + helper functions (guarded against duplicate injection).
    if (!shader.fragmentShader.includes(FRAGMENT_DECL_MARKER)) {
      if (shader.fragmentShader.includes('#include <common>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <common>',
          `#include <common>\n${FOG_FRAGMENT_DECL}`,
        );
      } else if (shader.fragmentShader.includes('void main() {')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          'void main() {',
          `${FOG_FRAGMENT_DECL}\nvoid main() {`,
        );
      }
    }
    // Fragment: blend after the opaque output has been written (linear space,
    // before tone mapping / colour-space conversion, matching Three's fog).
    if (!shader.fragmentShader.includes(FRAGMENT_BODY_MARKER)) {
      if (shader.fragmentShader.includes('#include <opaque_fragment>')) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <opaque_fragment>',
          `#include <opaque_fragment>\n${FOG_FRAGMENT_BODY}`,
        );
      }
    }
  };

  material.customProgramCacheKey = () => `${previousCacheKey}::${FOG_PATCHED_KEY}`;

  (material.userData as Record<string, unknown>)[PATCH_FLAG] = patchedData;

  material.needsUpdate = true;
  return material;
}

/** Read back the shared uniform bundle a patched material is bound to. */
export function getMaterialFogUniforms(material: THREE.Material): FogUniforms | null {
  const data = (material.userData as Record<string, unknown>)[PATCH_FLAG] as
    | PatchedMaterialData
    | undefined;
  return data ? data.uniforms : null;
}
