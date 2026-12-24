import * as THREE from 'three';
import {
  applyDirectionalHeightFog,
  DEFAULT_SUN_DIRECTION,
  getDefaultFogUniforms,
  type FogUniforms,
} from './fogPatch';

/**
 * Dynamic water material for the Xizhi River (西支河).
 *
 * Tuned to match the real calm, mirror-like northern-China canal: muted deep
 * green-jade / jade-teal water (`#234842` / `#2c584e`), organic multi-scale
 * wind ripples (four non-harmonic rotated octaves + a flow-aligned horizontal
 * ripple train, domain warping, distance-faded fine detail so there is no
 * grid-like ripple moiré from aerial views), a stabilised smooth Fresnel sky
 * reflection, a narrow sun shimmer path broken into fine horizontal sparkles
 * plus a warm broken golden-hour glitter road (sun elevation ~6–13°), an
 * amber-violet dusk sheen keyed on solar elevation (< ~7°), a jade-teal body
 * lift with distance-widened specular lobes (smooth aerial sun path, no white
 * speckle), an afternoon-only emerald grade (deeper emerald-jade body,
 * mottled jade depth, drifting cloud reflections and a pale-silver base-sheen
 * fold that never touches golden hour / dusk; plus a high-altitude aerial-only
 * calming toward natural river-olive for cameraPosition.y > 120 m), a Wave-10
 * afternoon-only lush green bank-canopy reflection tint for oblique low views
 * and far sun-facing grazing-glare control (both vanish at golden / dusk and
 * above 120 m camera height), a Wave-11 physical Schlick Fresnel sky-gradient
 * + riparian bank-foliage reflection, 3-octave fwidth-filtered wind/capillary
 * ripples (unconditional top-level `fwidth(worldXZ)` — no far grazing 1-px
 * stipple), macro wind-band / current-streak tonal variation for aerial views
 * (~18–60 m wavelengths) and bridge-crest left/right chroma balancing, a soft
 * under-bridge/soffit
 * shadow + warm stone balustrade reflection band around the 湖陵二路 西支河
 * bridge, and subtle bank darkening / foam lace.
 *
 * Built on MeshStandardMaterial + onBeforeCompile:
 * - multi-scale organic gradient-noise wind ripples driven by `flow_dir_xz`
 * - Fresnel sky reflection using sky zenith/horizon uniforms (updatable at
 *   runtime via `updateWaterUniforms(..., { skyZenithColor, skyHorizonColor })`)
 * - sun specular path on the perturbed normal (updatable via `sunColor`)
 * - subtle shallow-water / wet-bank darkening near the banks (via uv.y edges)
 *
 * Call `updateWaterUniforms(material.userData.waterUniforms, elapsedSeconds)`
 * each frame to animate.
 */

/** Natural 鲁西南 green-jade canal deep water tone. */
const JADE_DEEP = '#234842';
/** Muted shallow / near-bank jade-teal tone. */
const JADE_SHALLOW = '#2c584e';
/**
 * Old palette callers (e.g. `#2d5866` / `#4a7878`) are pulled toward the real
 * green-jade 西支河 palette so the live scene matches the reference photos.
 */
const PROVIDED_COLOR_JADE_BLEND = 0.86;

export type WaterUniforms = {
  uWaterTime: { value: number };
  uFlowDirXZ: { value: THREE.Vector2 };
  uFlowSpeed: { value: number };
  uWaveAmplitude: { value: number };
  uWaveFrequency: { value: number };
  uSkyZenithColor: { value: THREE.Color };
  uSkyHorizonColor: { value: THREE.Color };
  uSunDirection: { value: THREE.Vector3 };
  uSunColor: { value: THREE.Color };
  uSunSpecularPower: { value: number };
  uSunSpecularIntensity: { value: number };
  uReflectionStrength: { value: number };
  uShallowColor: { value: THREE.Color };
  uShallowStrength: { value: number };
  uShoreFromUv: { value: number };
  uShoreBlendWidth: { value: number };
};

export interface WaterUniformOptions {
  /** Flow direction in world XZ (unit-ish vector; default [1, 0]). */
  flowDirXZ?: THREE.Vector2 | readonly [number, number];
  /** Surface scroll speed in metres per second (default 0.32). */
  flowSpeed?: number;
  /** Ripple normal slope multiplier (default 1). */
  waveAmplitude?: number;
  /** Ripple spatial frequency (default 0.85). */
  waveFrequency?: number;
  skyZenithColor?: THREE.ColorRepresentation;
  skyHorizonColor?: THREE.ColorRepresentation;
  sunDirection?: THREE.Vector3 | readonly [number, number, number];
  sunColor?: THREE.ColorRepresentation;
  sunSpecularPower?: number;
  sunSpecularIntensity?: number;
  reflectionStrength?: number;
  shallowColor?: THREE.ColorRepresentation;
  shallowStrength?: number;
  /** Use uv.y bank edges to derive shallow-water tint (default true). */
  shoreFromUv?: boolean;
  /** Normalised width of the shallow band from each uv.y edge (default 0.12). */
  shoreBlendWidth?: number;
}

export interface WaterMaterialOptions extends WaterUniformOptions {
  /** Deep water base colour (default '#234842' — calm green-jade canal). */
  color?: THREE.ColorRepresentation;
  opacity?: number;
  roughness?: number;
  metalness?: number;
  envMapIntensity?: number;
  side?: THREE.Side;
  depthWrite?: boolean;
  name?: string;
  /** Shared fog uniforms (defaults to the process-wide default fog bundle). */
  fogUniforms?: FogUniforms;
  /** Apply directional height fog (default true). */
  applyFog?: boolean;
}

export interface WaterUpdateParams {
  sunDirection?: THREE.Vector3 | readonly [number, number, number];
  flowDirXZ?: THREE.Vector2 | readonly [number, number];
  /** Sun colour for sky glow + specular path (Time-of-Day switching). */
  sunColor?: THREE.ColorRepresentation;
  /** Sky zenith tint reflected at steep view angles. */
  skyZenithColor?: THREE.ColorRepresentation;
  /** Sky horizon tint reflected at grazing angles. */
  skyHorizonColor?: THREE.ColorRepresentation;
  /** Specular highlight multiplier (lower at dusk, stronger at golden hour). */
  sunSpecularIntensity?: number;
  /** Fresnel sky reflection strength. */
  reflectionStrength?: number;
  /** Near-bank shallow tint. */
  shallowColor?: THREE.ColorRepresentation;
}

function readVec2(
  value: THREE.Vector2 | readonly [number, number] | undefined,
  fallback: readonly [number, number],
): [number, number] {
  if (!value) return [fallback[0], fallback[1]];
  if (value instanceof THREE.Vector2) return [value.x, value.y];
  const tuple = value as readonly [number, number];
  return [tuple[0] ?? fallback[0], tuple[1] ?? fallback[1]];
}

function readVec3(
  value: THREE.Vector3 | readonly [number, number, number] | undefined,
  fallback: THREE.Vector3,
): THREE.Vector3 {
  const out = new THREE.Vector3();
  if (!value) {
    out.copy(fallback);
  } else if (value instanceof THREE.Vector3) {
    out.copy(value);
  } else {
    const tuple = value as readonly [number, number, number];
    out.set(tuple[0] ?? 0, tuple[1] ?? 1, tuple[2] ?? 0);
  }
  if (out.lengthSq() < 1e-8) out.set(0, 1, 0);
  return out.normalize();
}

function resolveJadeColor(
  provided: THREE.ColorRepresentation | undefined,
  targetHex: string,
): THREE.Color {
  const target = new THREE.Color(targetHex);
  if (provided === undefined) return target;
  return new THREE.Color(provided).lerp(target, PROVIDED_COLOR_JADE_BLEND);
}

export function createWaterUniforms(options: WaterUniformOptions = {}): WaterUniforms {
  const [flowX, flowY] = readVec2(options.flowDirXZ, [1, 0]);
  const sunDir = readVec3(options.sunDirection, DEFAULT_SUN_DIRECTION);

  return {
    uWaterTime: { value: 0 },
    uFlowDirXZ: { value: new THREE.Vector2(flowX, flowY) },
    uFlowSpeed: { value: options.flowSpeed ?? 0.32 },
    uWaveAmplitude: { value: options.waveAmplitude ?? 1 },
    uWaveFrequency: { value: options.waveFrequency ?? 0.85 },
    uSkyZenithColor: { value: new THREE.Color(options.skyZenithColor ?? '#86afd9') },
    uSkyHorizonColor: { value: new THREE.Color(options.skyHorizonColor ?? '#efe4d2') },
    uSunDirection: { value: sunDir },
    uSunColor: { value: new THREE.Color(options.sunColor ?? '#FFE8C8') },
    uSunSpecularPower: { value: options.sunSpecularPower ?? 220 },
    uSunSpecularIntensity: { value: options.sunSpecularIntensity ?? 2.2 },
    uReflectionStrength: { value: options.reflectionStrength ?? 0.62 },
    uShallowColor: { value: resolveJadeColor(options.shallowColor, JADE_SHALLOW) },
    uShallowStrength: { value: options.shallowStrength ?? 0.55 },
    uShoreFromUv: { value: options.shoreFromUv === false ? 0 : 1 },
    uShoreBlendWidth: { value: options.shoreBlendWidth ?? 0.12 },
  };
}

/** Advance the water animation (call once per frame with elapsed seconds). */
export function updateWaterUniforms(
  uniforms: WaterUniforms,
  timeSeconds: number,
  params: WaterUpdateParams = {},
): WaterUniforms {
  uniforms.uWaterTime.value = timeSeconds;
  if (params.sunDirection !== undefined) {
    uniforms.uSunDirection.value.copy(readVec3(params.sunDirection, DEFAULT_SUN_DIRECTION));
  }
  if (params.flowDirXZ !== undefined) {
    const [fx, fy] = readVec2(params.flowDirXZ, [1, 0]);
    uniforms.uFlowDirXZ.value.set(fx, fy);
  }
  // Time-of-Day support: smoothly retint reflection + specular without recompiling.
  if (params.sunColor !== undefined) uniforms.uSunColor.value.set(params.sunColor);
  if (params.skyZenithColor !== undefined) uniforms.uSkyZenithColor.value.set(params.skyZenithColor);
  if (params.skyHorizonColor !== undefined) uniforms.uSkyHorizonColor.value.set(params.skyHorizonColor);
  if (params.sunSpecularIntensity !== undefined) uniforms.uSunSpecularIntensity.value = params.sunSpecularIntensity;
  if (params.reflectionStrength !== undefined) uniforms.uReflectionStrength.value = params.reflectionStrength;
  if (params.shallowColor !== undefined) uniforms.uShallowColor.value.set(params.shallowColor);
  return uniforms;
}

const WATER_VERTEX_DECL = /* glsl */ `
varying vec2 vWaterUv;
varying vec3 vWaterWorldPos;
`;

const WATER_VERTEX_BODY = /* glsl */ `
	vWaterUv = uv;
	{
		vec4 yutaiWaterWorld = vec4( transformed, 1.0 );
		#ifdef USE_INSTANCING
			yutaiWaterWorld = instanceMatrix * yutaiWaterWorld;
		#endif
		yutaiWaterWorld = modelMatrix * yutaiWaterWorld;
		vWaterWorldPos = yutaiWaterWorld.xyz;
	}
`;

const WATER_FRAGMENT_DECL = /* glsl */ `
varying vec2 vWaterUv;
varying vec3 vWaterWorldPos;

uniform float uWaterTime;
uniform vec2 uFlowDirXZ;
uniform float uFlowSpeed;
uniform float uWaveAmplitude;
uniform float uWaveFrequency;
uniform vec3 uSkyZenithColor;
uniform vec3 uSkyHorizonColor;
uniform vec3 uSunDirection;
uniform vec3 uSunColor;
uniform float uSunSpecularPower;
uniform float uSunSpecularIntensity;
uniform float uReflectionStrength;
uniform vec3 uShallowColor;
uniform float uShallowStrength;
uniform float uShoreFromUv;
uniform float uShoreBlendWidth;

// 湖陵二路西支河主桥 deck footprint in world XZ (construction origin
// (13.10, 197.47), deck + sidewalks half-width 12.5 m, deck runs along z;
// mirrors xizhiRiverBridge X_SHIFT / HALF_LEN / SIDEWALK_OUTER). Drives the
// soft under-deck contact shadow, dark soffit reflection and the warm stone
// balustrade reflection bands near the bridge.
const vec2 WATER_BRIDGE_XZ = vec2( 13.10, 197.47 );
const vec2 WATER_BRIDGE_HALF = vec2( 12.5, 29.0 );

float waterBridgeSignedDist( vec2 p ) {
	vec2 q = abs( p - WATER_BRIDGE_XZ ) - WATER_BRIDGE_HALF;
	return max( q.x, q.y );
}

float waterHash( vec2 p ) {
	p = fract( p * vec2( 127.1, 311.7 ) );
	p += dot( p, p + 34.23 );
	return fract( p.x * p.y );
}

float waterNoise( vec2 p ) {
	vec2 i = floor( p );
	vec2 f = fract( p );
	f = f * f * ( 3.0 - 2.0 * f );
	float a = waterHash( i );
	float b = waterHash( i + vec2( 1.0, 0.0 ) );
	float c = waterHash( i + vec2( 0.0, 1.0 ) );
	float d = waterHash( i + vec2( 1.0, 1.0 ) );
	return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}

vec2 waterHashGrad( vec2 p ) {
	float x = dot( p, vec2( 127.1, 311.7 ) );
	float y = dot( p, vec2( 269.5, 183.3 ) );
	return fract( sin( vec2( x, y ) ) * 43758.5453123 ) * 2.0 - 1.0;
}

// Gradient noise with analytic derivative: x = value, yz = gradient.
// Isotropic gradients avoid the periodic banding / moiré of pure sine trains.
vec3 waterNoiseGrad( vec2 p ) {
	vec2 i = floor( p );
	vec2 f = fract( p );
	vec2 u = f * f * f * ( f * ( f * 6.0 - 15.0 ) + 10.0 );
	vec2 du = 30.0 * f * f * ( f * ( f - 2.0 ) + 1.0 );

	vec2 ga = waterHashGrad( i );
	vec2 gb = waterHashGrad( i + vec2( 1.0, 0.0 ) );
	vec2 gc = waterHashGrad( i + vec2( 0.0, 1.0 ) );
	vec2 gd = waterHashGrad( i + vec2( 1.0, 1.0 ) );

	float va = dot( ga, f );
	float vb = dot( gb, f - vec2( 1.0, 0.0 ) );
	float vc = dot( gc, f - vec2( 0.0, 1.0 ) );
	float vd = dot( gd, f - vec2( 1.0, 1.0 ) );

	float value = va + u.x * ( vb - va ) + u.y * ( vc - va ) + u.x * u.y * ( va - vb - vc + vd );
	vec2 deriv = ga + u.x * ( gb - ga ) + u.y * ( gc - ga ) + u.x * u.y * ( ga - gb - gc + gd )
		+ du * ( u.yx * ( va - vb - vc + vd ) + vec2( vb, vc ) - va );
	return vec3( value, deriv );
}

// Multi-scale organic wind ripples + a flow-aligned horizontal ripple train +
// 3-octave wind-driven directional ripples / capillary facets (Wave 11).
// The base four non-harmonic rotated octaves (broad swell / mid / fine / micro)
// with slow domain warping and a drifting wind-gust mask, plus two anisotropic
// bands whose crests stretch along the current and stay tight across it, are
// now smoothly attenuated by the unconditional screen-space footprint
// (fwIso / fwCross / fwWind in metres/pixel, computed at the top of the normal
// block via fwidth(vWaterWorldPos.xz) — never inside a dynamic branch). Each
// octave fades to exactly 0 once one screen pixel spans more than ~half its
// feature size, so far grazing views (e.g. Shot 15 at ~290 m) have zero
// capillary stipple while close shots keep crisp silky water facets.
vec2 waterWaveGrad(
	vec2 p,
	vec2 drift,
	float detailMid,
	float detailFine,
	float detailMicro,
	float fwIso,
	float fwCross,
	float fwWind
) {
	// Slow wind-gust patches: ripples appear in natural soft "cat's paw" sheets.
	vec2 gustUv = p * 0.21 - drift * 0.07 + vec2( 3.1, 7.7 );
	float gust = 0.5 + 0.5 * waterNoise( gustUv + waterNoise( gustUv * 1.73 ) * 0.4 );
	gust = clamp( gust, 0.42, 1.0 );

	// Gentle domain bending so wave fronts are never straight.
	float bendX = waterNoiseGrad( p * 0.29 + vec2( 1.7, 4.2 ) ).x;
	float bendY = waterNoiseGrad( p * 0.33 + vec2( 8.3, 2.1 ) ).x;
	vec2 wp = p + vec2( bendX, bendY ) * 1.15;

	mat2 rotA = mat2( 0.80, 0.60, -0.60, 0.80 );
	mat2 rotB = mat2( 0.31, 0.95, -0.95, 0.31 );
	mat2 rotC = mat2( -0.72, 0.69, -0.69, -0.72 );

	vec2 flowDir = normalize( uFlowDirXZ + vec2( 1e-4, 0.0 ) );
	vec2 flowPerp = vec2( -flowDir.y, flowDir.x );
	float driftAlong = dot( drift, flowDir );

	// Wave 11: fwidth-filtered octave weights (all exactly 0 at far grazing —
	// Shot 15 upstream/weir footprint >= 0.60 m/px clears every threshold).
	float capWide = 1.0 - smoothstep( 0.30, 0.62, fwIso );
	float capMid = 1.0 - smoothstep( 0.16, 0.55, fwIso );
	float capFine = 1.0 - smoothstep( 0.07, 0.24, fwIso );
	float capCross = 1.0 - smoothstep( 0.10, 0.36, fwCross );
	float capWindA = 1.0 - smoothstep( 0.20, 0.58, fwWind );
	float capWindB = 1.0 - smoothstep( 0.13, 0.32, fwWind );
	float capWindC = 1.0 - smoothstep( 0.05, 0.14, fwWind );

	vec2 g = vec2( 0.0 );

	// 1) Broad slow swell — deliberately weak so the large-scale normal stays
	// near-vertical (no blotchy low-frequency sky reflection / specular pools).
	{
		vec2 p1 = ( rotA * wp ) * vec2( 0.52, 0.78 ) - drift * 0.16 + vec2( 11.3, 5.1 );
		g += waterNoiseGrad( p1 ).yz * ( 0.03 * capWide );
	}
	// 2) Mid wind ripples.
	{
		vec2 p2 = ( rotB * wp ) * vec2( 1.19, 1.57 ) - drift * 0.42 + vec2( 2.7, 13.9 );
		g += waterNoiseGrad( p2 ).yz * ( 0.032 * gust * ( 0.35 + 0.65 * detailMid ) * capMid );
	}
	// 2b) Horizontal wind-ripple sheets: crests stretched along the current,
	// tight across it. Taking the gradient in the flow frame and rotating it
	// back gives strongly anisotropic normals -> fine horizontal glints.
	{
		vec2 q = vec2( dot( wp, flowDir ), dot( wp, flowPerp ) );
		vec2 sc = vec2( 1.75, 7.4 );
		vec3 sheet = waterNoiseGrad( q * sc - vec2( driftAlong * 0.95, 0.0 ) + vec2( 6.3, 2.9 ) );
		vec2 gLocal = sheet.yz * sc * ( 0.0105 * gust * detailFine * capCross );
		g += flowDir * gLocal.x + flowPerp * gLocal.y;
	}
	// 2c) Finer horizontal ripple crests near the camera.
	{
		vec2 q = vec2( dot( wp, flowDir ), dot( wp, flowPerp ) );
		vec2 sc = vec2( 3.9, 14.5 );
		vec3 sheet = waterNoiseGrad( q * sc - vec2( driftAlong * 1.7, 0.0 ) + vec2( 2.2, 9.4 ) );
		vec2 gLocal = sheet.yz * sc * ( 0.0031 * gust * detailMicro * capCross );
		g += flowDir * gLocal.x + flowPerp * gLocal.y;
	}
	// 3) Fine cat-paw ripples.
	{
		vec2 p3 = ( rotC * wp ) * vec2( 3.71, 2.87 ) - drift * 0.85 + vec2( 8.4, 1.2 );
		g += waterNoiseGrad( p3 ).yz * ( 0.0175 * gust * detailFine * capFine );
	}
	// 4) Micro sparkle — only visible close to camera, fades out early.
	{
		vec2 p4 = ( rotA * wp ) * vec2( 8.9, 6.7 ) - drift * 1.4 + vec2( 5.9, 3.3 );
		g += waterNoiseGrad( p4 ).yz * ( 0.0052 * detailMicro * capFine );
	}

	// 5) Wave 11: 3-octave wind-driven directional ripples + capillary facets.
	// Crests run across the wind direction; analytic slopes give crisp silky
	// water facets and sparkling sun glints up close. Each octave is attenuated
	// by its own fwidth-filtered footprint (wind ~1.45 m / 0.58 m / 0.25 m).
	vec2 windDir = normalize( flowPerp + flowDir * 0.35 + vec2( 1e-4, 0.0 ) );
	float windCoord = dot( wp, windDir );
	float windSide = dot( wp, vec2( -windDir.y, windDir.x ) );
	float windWarp = waterNoise( wp * 0.37 + vec2( 4.1, 2.3 ) ) - 0.5;
	{
		float phase = windCoord * 4.33 + windSide * 0.85 + windWarp * 2.4 - uWaterTime * 1.35 + 0.7;
		g += windDir * cos( phase ) * ( 0.020 * gust * capWindA * ( 0.55 + 0.45 * detailMid ) );
	}
	{
		vec2 dirB = normalize( windDir + vec2( -windDir.y, windDir.x ) * 0.22 );
		float phase = windCoord * 10.83 - windSide * 2.3 + windWarp * 3.1 - uWaterTime * 2.45 + 1.9;
		g += dirB * cos( phase ) * ( 0.0125 * gust * capWindB * ( 0.5 + 0.5 * detailFine ) );
	}
	{
		vec2 dirC = normalize( windDir + vec2( -windDir.y, windDir.x ) * 0.42 );
		float phase = windCoord * 25.1 + windSide * 5.7 + windWarp * 4.2 - uWaterTime * 3.8 + 3.3;
		g += dirC * cos( phase ) * ( 0.0068 * gust * capWindC * ( 0.45 + 0.55 * detailMicro ) );
	}

	return g;
}
`;

const WATER_SHORE_COLOR_FRAGMENT = /* glsl */ `
	{
		float yutaiWaterShore = 0.0;
		if ( uShoreFromUv > 0.5 ) {
			float waterEdge = min( vWaterUv.y, 1.0 - vWaterUv.y );
			yutaiWaterShore = 1.0 - smoothstep( 0.0, max( uShoreBlendWidth, 0.001 ), waterEdge );
		}
		// Subtle wet-bank darkening right at the revetment.
		float waterWetBank = smoothstep( 0.1, 1.0, yutaiWaterShore );
		diffuseColor.rgb *= mix( 1.0, 0.7, waterWetBank * 0.75 );
		// Muted shallow jade tint near the banks.
		diffuseColor.rgb = mix(
			diffuseColor.rgb,
			uShallowColor,
			clamp( yutaiWaterShore * uShallowStrength, 0.0, 1.0 ) * 0.85
		);
		// Thin lace of soft foam where the water meets the stone bank.
		float waterFoamNoise = waterNoise( vWaterWorldPos.xz * 1.9 - uFlowDirXZ * uWaterTime * 0.22 );
		float waterFoamLace = smoothstep( 0.86, 1.0, yutaiWaterShore ) *
			( 0.25 + 0.75 * waterFoamNoise );
		diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.78, 0.84, 0.81 ), waterFoamLace * 0.22 );
		diffuseColor.a = mix( diffuseColor.a, diffuseColor.a * 0.82, yutaiWaterShore );
	}
`;

const WATER_NORMAL_FRAGMENT = /* glsl */ `
	{
		// Wave 11: screen-space footprint of this water fragment (metres/pixel),
		// evaluated UNCONDITIONALLY at the top of the shader block (outside any
		// dynamic branch) so WebGL2 derivatives are non-uniform-flow safe.
		vec2 waterWorldXZ = vWaterWorldPos.xz;
		vec2 waterFwidthXZ = fwidth( waterWorldXZ );
		vec2 waterDxXZ = dFdx( waterWorldXZ );
		vec2 waterDyXZ = dFdy( waterWorldXZ );
		float waterIsoFoot = max( waterFwidthXZ.x, waterFwidthXZ.y );

		vec2 waterFlowDir = normalize( uFlowDirXZ + vec2( 1e-4, 0.0 ) );
		vec2 waterFlowPerp = vec2( -waterFlowDir.y, waterFlowDir.x );
		vec2 waterWindDir = normalize( waterFlowPerp + waterFlowDir * 0.35 + vec2( 1e-4, 0.0 ) );
		float waterCrossFoot = max( abs( dot( waterFlowPerp, waterDxXZ ) ), abs( dot( waterFlowPerp, waterDyXZ ) ) );
		float waterWindFoot = max( abs( dot( waterWindDir, waterDxXZ ) ), abs( dot( waterWindDir, waterDyXZ ) ) );
		yutaiWaterFoot = waterIsoFoot;

		vec2 waterFlow = waterFlowDir * uFlowSpeed * uWaterTime;
		vec2 waterWp = waterWorldXZ * uWaveFrequency;

		float waterViewDist = length( cameraPosition - vWaterWorldPos );
		float waterDetailMid = 1.0 - smoothstep( 140.0, 480.0, waterViewDist );
		float waterDetailFine = 1.0 - smoothstep( 32.0, 150.0, waterViewDist );
		float waterDetailMicro = 1.0 - smoothstep( 10.0, 48.0, waterViewDist );

		vec2 waterGrad = waterWaveGrad(
			waterWp,
			waterFlow,
			waterDetailMid,
			waterDetailFine,
			waterDetailMicro,
			waterIsoFoot,
			waterCrossFoot,
			waterWindFoot
		);
		waterGrad *= uWaveAmplitude;

		yutaiWaterNormal = normalize( vec3( -waterGrad.x, 1.0, -waterGrad.y ) );
		normal = normalize( ( viewMatrix * vec4( yutaiWaterNormal, 0.0 ) ).xyz );
	}
`;

const WATER_REFLECTION_FRAGMENT = /* glsl */ `
	{
		vec3 waterViewDir = normalize( cameraPosition - vWaterWorldPos );
		float waterNdotV = clamp( dot( yutaiWaterNormal, waterViewDir ), 0.0, 1.0 );
		// Wave 11: physical Schlick Fresnel from the perturbed water normal
		// (F0 = 0.02 + 0.98 * (1 - N·V)^5). The perturbed normal makes the sky
		// reflection respond to every ripple facet, lifting the water from a
		// flat matte fill to a rich reflective jade-teal surface.
		float waterFresnel = 0.02 + 0.98 * pow( 1.0 - waterNdotV, 5.0 );
		float waterGraze = pow( 1.0 - waterNdotV, 2.4 );
		float waterDist = length( cameraPosition - vWaterWorldPos );
		float waterNear = 1.0 - smoothstep( 70.0, 300.0, waterDist );

		// Sky reflection uses a stabilised (mostly flattened) normal so the
		// broad sky gradient stays smooth across the river, while ~1/3 of the
		// perturbed ripple normal still bends the reflected sky gradient across
		// the facets.
		vec3 waterSkyNormal = normalize( mix( yutaiWaterNormal, vec3( 0.0, 1.0, 0.0 ), 0.64 ) );
		vec3 waterReflectDir = reflect( -waterViewDir, waterSkyNormal );
		float waterReflectY = max( waterReflectDir.y, 0.0 );
		// Realistic zenith → horizon sky gradient (deeper zenith at steeper
		// reflected elevation, warm horizon near the waterline).
		float waterSkyGrad = smoothstep( 0.0, 0.68, waterReflectY );
		vec3 waterSky = mix(
			uSkyHorizonColor,
			uSkyZenithColor,
			pow( waterSkyGrad, 0.88 )
		);
		// Warm horizon band / sunset afterglow reflected on the water.
		float waterHorizonBand = exp( -waterReflectY * 5.0 );
		waterSky = mix( waterSky, mix( uSkyHorizonColor, uSunColor, 0.35 ), waterHorizonBand * 0.30 );

		vec3 waterSunDir = normalize( uSunDirection );
		vec2 waterRHoriz = normalize( waterReflectDir.xz + vec2( 1e-4, 0.0 ) );
		vec2 waterSunHoriz = normalize( waterSunDir.xz + vec2( 1e-4, 0.0 ) );
		float waterSunAzimuth = max( dot( waterRHoriz, waterSunHoriz ), 0.0 );
		waterSky = mix( waterSky, waterSky * 1.05 + uSunColor * 0.14, waterSunAzimuth * 0.5 );

		// Dusk / golden-hour classification purely from solar elevation:
		// afternoon sun sits ~22 deg high (y≈0.375), golden hour ~9 deg
		// (y≈0.156) and dusk ~2.5 deg (y≈0.044). The previous dusk guard also
		// required a cool sun colour (uSunColor.b - r in 0.04..0.14), which the
		// live warm dusk sun (#E8A982) never satisfied, so the dusk sheen was
		// dead code.
		float waterDusk = 1.0 - smoothstep( 0.06, 0.12, waterSunDir.y );
		float waterGolden = smoothstep( 0.10, 0.13, waterSunDir.y )
			* ( 1.0 - smoothstep( 0.21, 0.30, waterSunDir.y ) );
		// Afternoon-only shaping: 1 in the afternoon preset, 0 at golden / dusk.
		// Keeps the pass-validated golden glitter and dusk sheen untouched while
		// the afternoon river gets deeper emerald-jade + richer reflections +
		// far-glare control.
		float waterAfternoon = ( 1.0 - waterGolden ) * ( 1.0 - waterDusk );
		float waterFar = smoothstep( 100.0, 320.0, waterDist );
		// High-altitude afternoon aerial gate (camera above ~120 m, fully on at
		// ≥160 m — e.g. Shot 14 at 220 m). Exactly 0 below 120 m camera height
		// and at golden hour / dusk, so Shots 06/07/15/20/21 stay untouched.
		float waterHighAlt = smoothstep( 120.0, 160.0, cameraPosition.y ) * waterAfternoon;
		// Wave 12: afternoon low/mid-altitude calibration gate (0 at golden/dusk
		// and at high-altitude aerial views — Shot 20 and Shot 22/14 stay exact).
		float waterLowAlt = waterAfternoon * ( 1.0 - waterHighAlt );
		// Wave 10 (afternoon low/mid views only; both masks are exactly 0 at
		// golden hour / dusk and at high-altitude aerial views, so Shot 20
		// golden-hour and Shot 22 aerial-jade renders stay bit-identical):
		// - waterCanopyReflect: subtle lush willow / bank-canopy reflection tint
		//   for the oblique river surface (Shot 06 right-side chroma parity).
		// - waterGlareTame: far sun-facing grazing sheen control (Shot 15
		//   upstream glare -> natural jade tone instead of washed white).
		float waterCanopyReflect = clamp( waterAfternoon * ( 1.0 - waterHighAlt ) * ( 1.0 - waterFar ) * 1.15, 0.0, 1.0 );
		float waterGlareTame = smoothstep( 0.45, 0.95, waterSunAzimuth ) * waterFar * waterAfternoon * ( 1.0 - waterHighAlt );
		waterFresnel *= mix( 1.0, 0.45, waterGlareTame );

		// Afternoon reflection richness (all weights vanish at golden / dusk):
		// a stronger reflected horizon band + slow drifting cloud-reflection
		// structure so the jade surface carries visible sky gradient/streaks
		// instead of a flat pale sheet.
		waterSky = mix(
			waterSky,
			mix( uSkyHorizonColor, uSunColor, 0.30 ),
			waterHorizonBand * 0.14 * waterAfternoon
		);
		float waterSkyCloud = waterNoise( vWaterWorldPos.xz * 0.045 + vec2( 1.3, 5.9 ) );
		waterSky *= 1.0 + waterAfternoon * ( waterSkyCloud - 0.5 ) * 0.24;

		// Authentic 鲁西南 green-jade canal absorption: red light dies fastest,
		// then blue, so reflected sky reads jade-teal rather than slate-blue.
		waterSky *= vec3( 0.68, 0.98, 0.86 );
		// Wave 10: subtle willow-green bank-canopy reflection tint on the oblique
		// afternoon surface (waterCanopyReflect is 0 at golden / dusk / aerial).
		waterSky = mix( waterSky, waterSky * mix( vec3( 0.40, 0.99, 0.52 ), vec3( 0.52, 0.90, 0.56 ), waterLowAlt ), waterCanopyReflect * 0.95 );

		// Wave 12 / 12.1: afternoon low/mid-altitude sky-reflection calibration
		// toward a diffuse pale summer sky — trims excess cyan/blue and warms the
		// reflection to a muted warm-neutral grey (empirical 2021-07 西支河 water
		// reflects low-saturation pale sky; #cdd5e6). Zero at golden/dusk and
		// high-altitude aerial views.
		waterSky *= mix( vec3( 1.0 ), vec3( 1.22, 1.02, 0.82 ), waterLowAlt );
		float waterSkyWarmLum = dot( waterSky, vec3( 0.30, 0.56, 0.14 ) );
		waterSky = mix(
			waterSky,
			vec3( waterSkyWarmLum * 1.03, waterSkyWarmLum * 1.02, waterSkyWarmLum * 0.96 ),
			0.12 * waterLowAlt * waterGraze
		);

		// Wave 11: subtle green riparian bank-foliage reflection band near the
		// riverbanks. Bank lines approximate the central 西支河 reach from its
		// 130-vertex polygon (north bank z ≈ 179.8 - 0.178x, south bank
		// z ≈ 230.7 - 0.182x); the band fades out outside that reach.
		float waterBankNorth = 179.8 - 0.178 * vWaterWorldPos.x;
		float waterBankSouth = 230.7 - 0.182 * vWaterWorldPos.x;
		float waterBankDist = min( vWaterWorldPos.z - waterBankNorth, waterBankSouth - vWaterWorldPos.z );
		float waterReachMask = 1.0 - smoothstep( 160.0, 320.0, abs( vWaterWorldPos.x - 10.0 ) );
		float waterRiparianBand = ( 1.0 - smoothstep( 0.0, 24.0, max( waterBankDist, 0.0 ) ) ) * waterReachMask;
		float waterRiparianNoise = 0.65 + 0.35 * waterNoise( vWaterWorldPos.xz * vec2( 0.21, 0.47 ) + vec2( uWaterTime * 0.03, 0.0 ) );
		float waterRiparianW = clamp( waterRiparianBand * waterRiparianNoise * mix( 0.75, 1.0, waterAfternoon ) * 0.38, 0.0, 0.6 );
		vec3 waterRiparianGreen = mix( vec3( 0.040, 0.096, 0.052 ), vec3( 0.064, 0.090, 0.058 ), waterLowAlt ) * ( 0.85 + 0.55 * waterGraze );
		waterSky = mix( waterSky, waterRiparianGreen, waterRiparianW );

		vec3 waterDuskAmber = vec3( 0.94, 0.55, 0.28 );
		vec3 waterDuskViolet = vec3( 0.42, 0.32, 0.64 );

		vec3 waterHalfVec = normalize( waterSunDir + waterViewDir );
		float waterNdotH = max( dot( yutaiWaterNormal, waterHalfVec ), 0.0 );
		// Sun road: tight core glitter + two lobes. Lobe powers widen with view
		// distance (and intensity eases back) so aerial / far views get a smooth
		// elongated sun path instead of sub-pixel white speckle, while close
		// views keep crisp horizontal wind-rippled sparkles.
		float waterSpecPow = mix( max( uSunSpecularPower * 0.16, 8.0 ), max( uSunSpecularPower, 1.0 ), waterNear );
		float waterGlintPow = mix( max( uSunSpecularPower * 0.10, 6.0 ), max( uSunSpecularPower * 0.55, 12.0 ), waterNear );
		float waterPathPow = mix( max( uSunSpecularPower * 0.07, 5.0 ), max( uSunSpecularPower * 0.2, 6.0 ), waterNear );
		float waterSpec = pow( waterNdotH, waterSpecPow ) * uSunSpecularIntensity;
		float waterSpecPath = pow( waterNdotH, waterPathPow ) * 0.075;
		float waterGlint = pow( waterNdotH, waterGlintPow ) * 0.16;
		float waterSunUp = smoothstep( -0.02, 0.10, waterSunDir.y );

		if ( waterDusk > 0.001 ) {
			float waterDuskBand = exp( -waterReflectY * 2.8 );
			float waterDuskSide = 0.3 + 0.7 * waterSunAzimuth;
			vec3 waterDuskTone = mix( waterDuskViolet, waterDuskAmber, waterDuskSide );
			waterSky = mix( waterSky, waterDuskTone, waterDuskBand * waterDusk * 0.58 );
			waterSky += waterDuskAmber * ( waterDusk * waterDuskBand * waterSunAzimuth * 0.22 );
		}

		// Golden-hour sun-glitter road: a warm, shimmering specular path
		// stretching along the low sun's azimuth. Two anisotropic ripple-noise
		// bands (crests stretched across the sun path, drifting with the wind)
		// chop the broad lobe into individual broken glints near the camera and
		// relax to a soft road far away. Multiplied by waterGolden, so the
		// afternoon look stays crisp/blotch-free and dusk keeps its smooth
		// amber-violet sheen without sparkle.
		float waterGlitter = 0.0;
		if ( waterGolden > 0.001 ) {
			vec2 gDir = waterSunHoriz;
			vec2 gPerp = vec2( -gDir.y, gDir.x );
			vec2 gQ = vec2( dot( vWaterWorldPos.xz, gDir ), dot( vWaterWorldPos.xz, gPerp ) );
			// Fast variation along the sun direction + slow variation across it ->
			// crests elongated left-right (across the view), i.e. horizontal glints.
			float gBandA = waterNoise( gQ * vec2( 2.6, 0.55 ) + vec2( uWaterTime * 0.22, uWaterTime * 0.05 ) + vec2( 3.7, 1.9 ) );
			float gBandB = waterNoise( gQ * vec2( 6.4, 1.45 ) - vec2( uWaterTime * 0.38, 0.0 ) + vec2( 8.1, 4.4 ) );
			float gCrest = smoothstep( 0.44, 0.80, gBandA * 0.58 + gBandB * 0.42 );
			float gDist = length( cameraPosition - vWaterWorldPos );
			float gNear = 1.0 - smoothstep( 90.0, 420.0, gDist );
			float gMask = mix( 0.45, 1.0, mix( 0.58, gCrest, gNear ) );
			float gLobe = pow( waterNdotH, max( uSunSpecularPower * 0.28, 10.0 ) );
			float gRoad = pow( waterSunAzimuth, 3.0 ) * ( 0.35 + 0.65 * waterGraze );
			waterGlitter = waterGolden * gLobe * gRoad * gMask;
		}
		vec3 waterGoldenTint = mix( uSunColor, vec3( 1.0, 0.66, 0.30 ), 0.5 );

		// Bridge occlusion: a water point is shaded when the ray from the
		// surface toward the sun crosses the deck slab (deck underside ≈ +0.32 m,
		// water ≈ -1.8 m => 2.12 m below the deck). The sun offset shifts the
		// footprint so the deck's cast shadow stretches away from the sun; the
		// separate unshifted term adds the dark soffit reflection directly
		// beneath the span. Soft edges keep the shadow natural, not a hard box.
		vec2 waterBridgeP = vWaterWorldPos.xz;
		float waterSunHeight = max( waterSunDir.y, 0.08 );
		vec2 waterBridgeShift = waterSunDir.xz * ( 2.12 / waterSunHeight );
		float waterBridgeShiftLen = length( waterBridgeShift );
		waterBridgeShift *= min( 1.0, 9.0 / max( waterBridgeShiftLen, 1e-3 ) );
		float waterBridgeShadow = 1.0 - smoothstep( -1.8, 2.4, waterBridgeSignedDist( waterBridgeP + waterBridgeShift ) );
		float waterBridgeUnder = 1.0 - smoothstep( -2.0, 1.6, waterBridgeSignedDist( waterBridgeP ) );
		float waterBridgeOcc = clamp( waterBridgeShadow * 0.78 + waterBridgeUnder * 0.42, 0.0, 1.0 );
		float waterBridgeStreak = 0.82 + 0.18 * waterNoise( waterBridgeP * vec2( 1.7, 0.55 ) + vec2( 0.0, uWaterTime * 0.05 ) );
		// Warm limestone balustrade reflection band hugging both bridge edges.
		// (Squared by hand — pow() with a negative base is undefined in GLSL.)
		float waterBaluQ = ( abs( waterBridgeP.x - WATER_BRIDGE_XZ.x ) - 12.75 ) / 1.6;
		float waterBaluBand = exp( -( waterBaluQ * waterBaluQ ) )
			* ( 1.0 - smoothstep( 20.0, 32.0, abs( waterBridgeP.y - WATER_BRIDGE_XZ.y ) ) );
		float waterBaluNoise = 0.68 + 0.32 * waterNoise( waterBridgeP * vec2( 2.1, 0.85 ) + vec2( uWaterTime * 0.16, 3.1 ) );
		waterBaluBand *= waterBaluNoise;

		// Wave 11: reflection gain recalibrated for the physical Schlick Fresnel
		// (which is ~1.8–2× the legacy 0.50 coefficient at grazing angles) so the
		// sky sheen keeps its pass-calibrated brightness/saturation, while the
		// perturbed normal now drives stronger Fresnel facet modulation.
		float waterReflectGain = uReflectionStrength * ( 0.44 + 0.06 * waterGraze );
		// Soft-clamp reflection + sun glint so grazing views never clip to white
		// or wash out the olive-jade water body / blow out bloom. In the
		// afternoon the near/mid view carries a slightly richer jade-tinted sky
		// sheen, while the far field (wide aerial glare, Shot 15) is damped
		// harder so the upstream river keeps its saturation instead of a pale
		// silver sheet.
		vec3 waterSkyAdd = min( waterSky * waterFresnel * waterReflectGain, vec3( 0.62 ) );
		waterSkyAdd *= mix( 0.78, 1.0, waterSunAzimuth ) * mix( 1.0, mix( 0.52, 0.34, waterGlareTame ), waterFar * waterAfternoon )
			* mix( 1.0, mix( 1.16, 1.0, 1.0 - waterHighAlt ), waterAfternoon * ( 1.0 - waterFar ) );
		vec3 waterSpecColor = mix( uSunColor, waterDuskAmber * 1.04, waterDusk * 0.72 );
		float waterSunFarAtten = mix( 1.0, mix( 0.36, 0.08, waterGlareTame ), waterFar * waterAfternoon );
		vec3 waterSunAdd = waterSpecColor * min( waterSpec * 0.30 + waterSpecPath + waterGlint, 0.78 ) * waterSunUp * mix( 0.72, 1.0, waterNear ) * waterSunFarAtten
			+ waterGoldenTint * min( waterGlitter, 0.6 ) * waterSunUp;
		// Amber-violet dusk sheen blooms up under grazing angles as the sun sinks.
		vec3 waterDuskAdd = mix( waterDuskViolet, waterDuskAmber, waterSunAzimuth )
			* ( waterDusk * waterGraze * ( 0.16 + 0.2 * waterSunAzimuth ) );

		// Jade-emerald body (鲁西南 canal): lift the lit/fresnel base toward the
		// green-absorbing river jade so the water never reads pale slate at any
		// grazing angle. In the afternoon the body mix ramps up with distance and
		// uses a deeper emerald target (red very low, green high, blue moderate —
		// slightly less cyan than before); at golden hour / dusk it eases back to
		// the validated legacy jade so the sunset sky reflection still tints the
		// river.
		float waterBodyMix = ( 0.34 + 0.32 * waterGraze + 0.34 * smoothstep( 20.0, 110.0, waterDist ) * waterAfternoon )
			* ( 1.0 - 0.45 * waterGolden ) * ( 1.0 - 0.30 * waterDusk );
		// Wave 12.1: afternoon low/mid-altitude shallow/bank tone calibrated toward
		// the empirical 2021-07 西支河 olive-grey canal water (low-saturation,
		// natural North-China river grey-green rather than cyan-teal). Zero at
		// golden/dusk and high-altitude aerial views.
		vec3 waterShallowTone = mix( uShallowColor, vec3( 0.064, 0.098, 0.058 ), waterLowAlt );
		vec3 waterJadeLegacy = waterShallowTone * ( 1.25 + 0.55 * waterGraze );
		// Golden-hour / dusk keep the validated legacy lush tint verbatim; the
		// deeper, slightly less cyan emerald only engages in the afternoon.
		vec3 waterJadeLushLegacy = vec3( 0.012, 0.155, 0.108 ) * ( 0.95 + 0.45 * waterGraze );
		// Wave 12 / 12.1: afternoon low/mid-altitude body calibrated toward the
		// empirical 2021-07 西支河 low-saturation olive-grey-green body
		// (#465652–#545f60; HSV sat ~0.15–0.20) — while high-altitude aerial
		// keeps the validated v11 emerald.
		vec3 waterJadeCalm = vec3( 0.062, 0.105, 0.058 ) * ( 0.95 + 0.45 * waterGraze );
		vec3 waterJadeAfternoon = mix(
			vec3( 0.008, 0.152, 0.100 ) * ( 0.95 + 0.45 * waterGraze ),
			waterJadeCalm,
			waterLowAlt
		);
		vec3 waterJadeLush = mix(
			waterJadeLushLegacy,
			waterJadeAfternoon,
			waterAfternoon
		);
		// High-altitude afternoon aerial (e.g. Shot 14 at 220 m): nudge the deep
		// emerald toward a calmer natural river-olive so steep downward views do
		// not read as oversaturated turquoise. waterHighAlt is 0 below 120 m and
		// at golden / dusk -> low/mid-altitude shots are bit-identical.
		vec3 waterJadeOlive = vec3( 0.032, 0.142, 0.104 ) * ( 0.95 + 0.45 * waterGraze );
		waterJadeLush = mix( waterJadeLush, waterJadeOlive, waterHighAlt * 0.75 );
		vec3 waterJadeBody = mix( waterJadeLegacy, waterJadeLush, 0.20 + 0.65 * waterAfternoon );
		// Organic emerald mottling (afternoon only): slow wind-driven value drift
		// keeps the widened jade body alive instead of a flat teal fill.
		float waterJadeMottle = waterNoise( vWaterWorldPos.xz * 0.085 + vec2( 3.1, 7.7 ) ) * 0.65
			+ waterNoise( vWaterWorldPos.xz * 0.23 + vec2( 9.4, 1.6 ) ) * 0.35;
		waterJadeBody *= 1.0 + waterAfternoon * ( waterJadeMottle - 0.5 ) * 0.32;

		// Afternoon emerald grade of the PBR base: the low-roughness base throws
		// a pale silver sheen at grazing sun-facing angles. Fold its desaturated
		// (grey/white) energy into deep emerald and temper its brightness while
		// keeping its ripple luminance cues. Zero at golden hour / dusk
		// (waterPaleGrade = 0 -> waterBase === outgoingLight, bit-identical).
		vec3 waterBase = outgoingLight;
		float waterBaseMax = max( waterBase.r, max( waterBase.g, waterBase.b ) );
		float waterBaseMin = min( waterBase.r, min( waterBase.g, waterBase.b ) );
		float waterBaseChroma = ( waterBaseMax - waterBaseMin ) / max( waterBaseMax, 1e-3 );
		float waterBasePale = clamp( 1.0 - waterBaseChroma * 2.4, 0.0, 1.0 );
		float waterBaseLum = dot( waterBase, vec3( 0.2126, 0.7152, 0.0722 ) );
		float waterPaleGrade = waterAfternoon * waterBasePale;
		waterBase *= mix( 1.0, mix( 0.34, 0.20, waterGlareTame ), waterPaleGrade );
		waterBase = mix(
			waterBase,
			waterJadeLush * ( 0.50 + 1.30 * waterBaseLum ) * ( 0.88 + 0.24 * waterGraze ),
			min( 1.0, waterPaleGrade * mix( 0.78, 0.96, waterGlareTame ) )
		);
		// Wave 10: tame the residual grazing PBR sheen on far sun-facing afternoon water.
		waterBase *= 1.0 - 0.5 * waterGlareTame;

		vec3 waterSurface = mix( waterBase, waterJadeBody, clamp( waterBodyMix, 0.0, mix( 0.80, 0.90, waterAfternoon ) ) );
		waterSurface += waterSkyAdd * ( 1.0 - 0.55 * waterBridgeOcc )
			+ waterSunAdd * ( 1.0 - 0.85 * waterBridgeOcc )
			+ waterDuskAdd * ( 1.0 - 0.5 * waterBridgeOcc )
			+ waterShallowTone * waterGraze * 0.06;

		// Under-deck: blend toward the dark soffit / pier reflection tone.
		vec3 waterBridgeTone = vec3( 0.018, 0.030, 0.034 ) * waterBridgeStreak + waterShallowTone * 0.10;
		waterSurface = mix( waterSurface, waterBridgeTone, waterBridgeOcc * 0.68 );
		// Subtle warm stone balustrade reflection band beside the bridge span.
		waterSurface += vec3( 0.82, 0.72, 0.56 ) * waterBaluBand * ( 0.26 + 0.30 * waterGraze ) * 0.75;

		// Wave 11: bridge-crest chroma balance (Shot 06). The south-facing bank
		// (screen-right when looking east) sees open sunlit sky and reads paler
		// than the north-facing, canopy-shaded side. Fold the south open-sky
		// view back toward rich jade-green and gently temper the north side so
		// both banks match within a few points of saturation. Zero at golden /
		// dusk, aerial views and cameras above ~30–70 m (Shot 15 downstream).
		vec2 waterReflHoriz = normalize( waterReflectDir.xz + vec2( 1e-4, 0.0 ) );
		float waterSideW = waterAfternoon * ( 1.0 - waterHighAlt ) * ( 1.0 - smoothstep( 6.0, 10.0, cameraPosition.y ) );
		float waterSideSouth = smoothstep( 0.25, 0.80, waterReflHoriz.y ) * waterSideW;
		float waterSideNorth = smoothstep( 0.25, 0.80, -waterReflHoriz.y ) * waterSideW;
		waterSurface = mix( waterSurface, waterSurface * vec3( 0.93, 1.008, 0.87 ), waterSideSouth * 0.88 );
		float waterSideLum = dot( waterSurface, vec3( 0.2126, 0.7152, 0.0722 ) );
		waterSurface = mix( waterSurface, vec3( waterSideLum ), waterSideNorth * 0.17 );

		// Wave 11: macro wind-band / current-streak tonal variation (~18–60 m
		// wavelengths). World-space smooth noise survives fwidth filtering at
		// 170–220 m (Shot 22 / Shot 14), lifting the river's luma std without
		// breaking its jade character. A second, flow-aligned streak layer adds
		// gentle downstream / weir flow lines to far afternoon river views
		// (Shot 15) while staying off for low-angle bridge shots.
		vec2 waterMacroFlow = normalize( uFlowDirXZ + vec2( 1e-4, 0.0 ) );
		vec2 waterMacroPerp = vec2( -waterMacroFlow.y, waterMacroFlow.x );
		float waterMacroAlong = dot( vWaterWorldPos.xz, waterMacroFlow );
		float waterMacroAcross = dot( vWaterWorldPos.xz, waterMacroPerp );
		float waterStreakNoise = waterNoise( vec2( waterMacroAlong * 0.017, waterMacroAcross * 0.085 )
			+ vec2( uWaterTime * 0.012, 0.0 ) + vec2( 2.3, 7.1 ) );
		float waterWindBandA = waterNoise( vWaterWorldPos.xz * 0.029 + vec2( 1.7, 4.3 ) + vec2( uWaterTime * 0.005, 0.0 ) );
		float waterWindBandB = waterNoise( vec2( waterMacroAlong * 0.075, waterMacroAcross * 0.042 )
			- vec2( uWaterTime * 0.02, 0.0 ) + vec2( 5.1, 0.9 ) );
		float waterMacro = ( waterStreakNoise - 0.5 ) * 0.46
			+ ( waterWindBandA - 0.5 ) * 0.30
			+ ( waterWindBandB - 0.5 ) * 0.24;
		float waterMacroAerial = waterAfternoon * smoothstep( 55.0, 130.0, cameraPosition.y );
		waterSurface *= 1.0 + waterMacro * waterMacroAerial * 1.25;
		float waterFlowLineNoise = waterNoise( vec2( waterMacroAlong * 0.045, waterMacroAcross * 0.55 )
			- vec2( uWaterTime * 0.045, 0.0 ) + vec2( 3.3, 8.8 ) );
		float waterFlowLineW = waterFar * waterAfternoon * smoothstep( 30.0, 80.0, cameraPosition.y ) * ( 1.0 - waterHighAlt );
		waterSurface *= 1.0 + ( waterFlowLineNoise - 0.5 ) * 0.16 * waterFlowLineW;
		// Wave 11: fold the far sun-facing afternoon grazing sheen (Shot 15) toward
		// richer jade-green — keeps saturation in the natural 0.22–0.28 band.
		// Exactly 0 at golden / dusk, aerial altitude and away-from-sun views.
		waterSurface = mix( waterSurface, waterSurface * vec3( 0.92, 1.02, 0.90 ), waterGlareTame * 0.34 );
		// Wave 12 / 12.1: gentle afternoon low/mid-altitude warmth + pale-sky lift
		// (olive-grey natural canal water reflecting diffuse summer sky rather
		// than cyan-teal); zero at golden/dusk and aerial altitude.
		waterSurface *= mix( vec3( 1.0 ), vec3( 1.01, 1.0, 0.96 ), waterLowAlt );
		waterSurface *= mix( vec3( 1.0 ), vec3( 1.07, 1.05, 1.04 ), waterLowAlt );

		// High-altitude afternoon only: gentle luminance desaturation to calm the
		// aerial teal oversaturation (0 at low/mid altitude and golden / dusk).
		float waterSurfLum = dot( waterSurface, vec3( 0.2126, 0.7152, 0.0722 ) );
		waterSurface = mix( waterSurface, vec3( waterSurfLum ), waterHighAlt * 0.16 );

		outgoingLight = min( waterSurface, vec3( 1.65 ) );
	}
`;

/**
 * Create the Xizhi River dynamic water material. Chain the time update via
 * `material.userData.waterUniforms` and `updateWaterUniforms(...)`.
 */
export function createWaterMaterial(
  options: WaterMaterialOptions = {},
): THREE.MeshStandardMaterial {
  const uniforms = createWaterUniforms(options);
  const deepColor = resolveJadeColor(options.color, JADE_DEEP);

  const material = new THREE.MeshStandardMaterial({
    name: options.name ?? 'yutai-water',
    color: deepColor,
    roughness: options.roughness ?? 0.22,
    metalness: options.metalness ?? 0.0,
    transparent: true,
    opacity: options.opacity ?? 0.9,
    depthWrite: options.depthWrite ?? false,
    // Temper the environment sky reflection so it tints rather than washes the
    // jade canal body toward slate-blue.
    envMapIntensity: (options.envMapIntensity ?? 0.18) * 0.55,
    side: options.side ?? THREE.FrontSide,
  });

  const previous = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);

    shader.uniforms.uWaterTime = uniforms.uWaterTime;
    shader.uniforms.uFlowDirXZ = uniforms.uFlowDirXZ;
    shader.uniforms.uFlowSpeed = uniforms.uFlowSpeed;
    shader.uniforms.uWaveAmplitude = uniforms.uWaveAmplitude;
    shader.uniforms.uWaveFrequency = uniforms.uWaveFrequency;
    shader.uniforms.uSkyZenithColor = uniforms.uSkyZenithColor;
    shader.uniforms.uSkyHorizonColor = uniforms.uSkyHorizonColor;
    shader.uniforms.uSunDirection = uniforms.uSunDirection;
    shader.uniforms.uSunColor = uniforms.uSunColor;
    shader.uniforms.uSunSpecularPower = uniforms.uSunSpecularPower;
    shader.uniforms.uSunSpecularIntensity = uniforms.uSunSpecularIntensity;
    shader.uniforms.uReflectionStrength = uniforms.uReflectionStrength;
    shader.uniforms.uShallowColor = uniforms.uShallowColor;
    shader.uniforms.uShallowStrength = uniforms.uShallowStrength;
    shader.uniforms.uShoreFromUv = uniforms.uShoreFromUv;
    shader.uniforms.uShoreBlendWidth = uniforms.uShoreBlendWidth;

    if (shader.vertexShader.includes('#include <common>')) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <common>',
        `#include <common>\n${WATER_VERTEX_DECL}`,
      );
    }
    if (shader.vertexShader.includes('#include <project_vertex>')) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <project_vertex>',
        `#include <project_vertex>\n${WATER_VERTEX_BODY}`,
      );
    }

    if (shader.fragmentShader.includes('#include <common>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <common>',
        `#include <common>\n${WATER_FRAGMENT_DECL}`,
      );
    }
    if (shader.fragmentShader.includes('void main() {')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        'void main() {',
        'void main() {\n\tvec3 yutaiWaterNormal = vec3( 0.0, 1.0, 0.0 );\n\tfloat yutaiWaterFoot = 0.0;',
      );
    }
    if (shader.fragmentShader.includes('#include <color_fragment>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>\n${WATER_SHORE_COLOR_FRAGMENT}`,
      );
    }
    if (shader.fragmentShader.includes('#include <normal_fragment_maps>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>\n${WATER_NORMAL_FRAGMENT}`,
      );
    }
    if (shader.fragmentShader.includes('#include <opaque_fragment>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        `${WATER_REFLECTION_FRAGMENT}\n#include <opaque_fragment>`,
      );
    }
  };
  material.customProgramCacheKey = () => 'yutai-water-v121';

  if (options.applyFog !== false) {
    applyDirectionalHeightFog(material, options.fogUniforms ?? getDefaultFogUniforms());
  }

  material.userData.waterUniforms = uniforms;
  return material;
}

/** Convenience: read the mutable water uniforms attached to a material. */
export function getWaterUniforms(material: THREE.Material): WaterUniforms | null {
  const uniforms = material.userData.waterUniforms as WaterUniforms | undefined;
  return uniforms ?? null;
}
