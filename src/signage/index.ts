/**
 * Yutai county signage module public API.
 *
 * Quick start:
 *   import { initSignage, getSlotUV } from './signage';
 *   const { atlas, font } = await initSignage(renderer, [
 *     { slotId: 116, name: '阿水大杯茶', tag: '湖陵路店' },
 *     '人民商场',
 *   ]);
 *   const uv = getSlotUV(0); // or atlas.getSlotUV(0)
 *   // Assign atlas.texture to a MeshBasicMaterial / MeshStandardMaterial and
 *   // map quads' UVs to the slot rectangle. uv.v0 is the TOP edge because
 *   // the atlas texture uses flipY = false.
 */

export {
  SIGN_SLOT_LAYOUT,
  SIGN_ATLAS_SIZE,
  SIGN_SLOT_WIDTH,
  SIGN_SLOT_HEIGHT,
  SIGN_SLOT_COLS,
  SIGN_SLOT_ROWS,
  SIGN_SLOT_COUNT,
  SIGN_SLOT_BLEED,
  SIGN_SLOT_VISIBLE_WIDTH,
  SIGN_SLOT_VISIBLE_HEIGHT,
  SIGN_EMISSIVE_ATLAS_SIZE,
  SIGN_EMISSIVE_SCALE,
  createSignAtlas,
  initSignage,
  loadSignFont,
  getSlotUV,
  getSignCorpusSummary,
} from './signAtlas';

export type {
  SignAtlas,
  SignAtlasRendererLike,
  SignFontLoadResult,
  SignSlotDescriptor,
  SignSlotKind,
  SignSlotSource,
  SlotUV,
  CustomSignInput,
  CustomRealNames,
  SignCorpusSummary,
} from './signAtlas';

export {
  SIGN_FONT_FAMILY,
  SIGN_FONT_STACK,
  SIGN_TEMPLATE_IDS,
  DEFAULT_CHAIN_PALETTE,
  drawSign,
  drawSignEmissive,
  hashString,
  mulberry32,
  pickLocalTemplate,
} from './signTemplates';

export type {
  BrandPalette,
  Canvas2D,
  SignCell,
  SignDrawSpec,
  SignStatus,
  SignTemplateId,
} from './signTemplates';
