import { createBlockFormat } from '../../shared/block-format.js';
export { DEFAULT_DB_SIZE, PREPROCESSING_CAPACITY } from '../../shared/block-format.js';
const format = createBlockFormat(Number(process.env.SLOT_BITS || 1024));
export const BLOCK_BITS = format.blockBits;
export const BLOCK_BYTES = format.blockBytes;
export const MAX_TEXT_BYTES = format.maxTextBytes;
export const ZERO_BLOCK_HEX = format.zeroBlockHex;
export const isBlockHex = format.isBlockHex;
