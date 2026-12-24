/**
 * 鱼台县城 3D 骑行 —— 音频模块统一出口
 *
 * 纯 Web Audio API 实时程序化合成，无任何外部音频资源：
 * ```
 * import { createSoundscape } from './audio';
 * const soundscape = createSoundscape();
 * // 每帧 update({ speed, isCoasting, surface, nearWater })
 * ```
 */
export * from './soundscape';
