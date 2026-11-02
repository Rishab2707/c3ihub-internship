// Default format; createBlockFormat supplies the format selected at runtime.
export const BLOCK_BITS = 1024;
export const BLOCK_BYTES = BLOCK_BITS / 8;
export const MAX_TEXT_BYTES = BLOCK_BYTES - 2;
export const DEFAULT_DB_SIZE = 1024;
export const PREPROCESSING_CAPACITY = 100;
export const SLOT_BIT_OPTIONS = [256, 512, 1024, 2048];
export const DATABASE_BIT_EXPONENTS = [14, 15, 16, 17, 18, 19, 20];

export function blockToHex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function createBlockFormat(blockBits = BLOCK_BITS) {
  if (!SLOT_BIT_OPTIONS.includes(blockBits)) throw new RangeError('Slot size must be 256, 512, 1024 or 2048 bits');
  const blockBytes = blockBits / 8, maxTextBytes = blockBytes - 2;
  function isBlockHex(value) {
    return typeof value === 'string' && /^[0-9a-f]+$/.test(value) && value.length === blockBytes * 2;
  }
  function blockFromHex(value) {
    if (!isBlockHex(value)) throw new TypeError('Expected a fixed-size hexadecimal block share');
    return Uint8Array.from({ length: blockBytes }, (_, i) => parseInt(value.slice(i * 2, i * 2 + 2), 16));
  }
  function encodeTextBlock(text) {
    if (typeof text !== 'string' || text.length > maxTextBytes || /[^\x00-\x7f]/.test(text)) {
      throw new TypeError(`Use at most ${maxTextBytes} ASCII characters`);
    }
    const block = new Uint8Array(blockBytes);
    block[0] = 1; block[1] = text.length;
    for (let i = 0; i < text.length; i++) block[i + 2] = text.charCodeAt(i);
    return block;
  }
  function decodeTextBlock(block) {
    if (!(block instanceof Uint8Array) || block.length !== blockBytes || block[0] > 1 || block[1] > maxTextBytes) throw new TypeError('Invalid text block');
    if (!block[0]) {
      if (block.some(byte => byte !== 0)) throw new TypeError('Invalid empty block');
      return { occupied: false, text: '' };
    }
    const payload = block.subarray(2, 2 + block[1]);
    if (payload.some(byte => byte > 127) || block.subarray(2 + block[1]).some(byte => byte !== 0)) throw new TypeError('Invalid ASCII block');
    return { occupied: true, text: String.fromCharCode(...payload) };
  }
  return { blockBits, blockBytes, maxTextBytes, zeroBlockHex: '00'.repeat(blockBytes),
    isBlockHex, blockFromHex, encodeTextBlock, decodeTextBlock };
}

const defaultFormat = createBlockFormat();
export const ZERO_BLOCK_HEX = defaultFormat.zeroBlockHex;
export const { isBlockHex, blockFromHex, encodeTextBlock, decodeTextBlock } = defaultFormat;
