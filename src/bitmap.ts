/** Monochrome bitmap validation and device-specific byte encoders. */

export type Bytes = Uint8Array<ArrayBuffer>;

/** A bitmap is malformed or out of range. */
export class BitmapError extends Error {}

/**
 * A top-to-bottom, MSB-first monochrome burn mask.
 *
 * A set bit means "burn this pixel". Unused low bits at the right edge must be
 * zero, which `create` enforces.
 */
export class MonoBitmap {
  constructor(readonly width: number, readonly height: number, readonly data: Bytes) {}

  get bytesPerRow(): number {
    return (this.width + 7) >> 3;
  }

  static create(
    width: number,
    height: number,
    pixels: Uint8Array,
    { maxWidth, maxHeight }: { maxWidth: number; maxHeight: number },
  ): MonoBitmap {
    if (!Number.isInteger(width) || !Number.isInteger(height)) {
      throw new BitmapError('width and height must be integers');
    }
    if (width < 1 || width > maxWidth || height < 1 || height > maxHeight) {
      throw new BitmapError(`bitmap must be between 1x1 and ${maxWidth}x${maxHeight} pixels`);
    }
    const rowBytes = (width + 7) >> 3;
    const expected = rowBytes * height;
    if (pixels.length !== expected) {
      throw new BitmapError(`expected ${expected} pixel bytes, received ${pixels.length}`);
    }
    if (width % 8) {
      const unusedMask = (1 << (8 - width % 8)) - 1;
      for (let row = 0; row < height; row++) {
        if (pixels[(row + 1) * rowBytes - 1] & unusedMask) {
          throw new BitmapError('unused row padding bits must be zero');
        }
      }
    }
    // Copy, so later edits in the preview cannot change a job in progress.
    return new MonoBitmap(width, height, new Uint8Array(pixels));
  }
}

export function reverseBits(value: number): number {
  value = ((value & 0xf0) >> 4) | ((value & 0x0f) << 4);
  value = ((value & 0xcc) >> 2) | ((value & 0x33) << 2);
  return ((value & 0xaa) >> 1) | ((value & 0x55) << 1);
}

/** Encode the later KZ firmware's alternating serpentine scan rows. */
export function encodeExtendedPixels(bitmap: MonoBitmap): Bytes {
  const rowBytes = bitmap.bytesPerRow;
  const output = new Uint8Array(rowBytes * bitmap.height);
  for (let row = 0; row < bitmap.height; row++) {
    const start = row * rowBytes;
    for (let column = 0; column < rowBytes; column++) {
      output[start + column] = row % 2
        ? reverseBits(bitmap.data[start + rowBytes - 1 - column])
        : bitmap.data[start + column];
    }
  }
  return output;
}

/**
 * Place artwork in the fixed framebuffer used by DK-8-KZ v4.0 mode 4.
 *
 * NEJE's application always uploads 576 x 552 bits (72 bytes per row), even
 * though the usable mode-4 work area is 550 x 550. Artwork is placed within
 * that work area and unused framebuffer pixels remain white/off.
 */
export function encodeDk8V40Mode4(bitmap: MonoBitmap, left?: number, top?: number): Bytes {
  const workSize = 550;
  const frameRowBytes = 576 / 8;
  const frameHeight = 552;
  if (bitmap.width > workSize || bitmap.height > workSize) {
    throw new BitmapError('DK-8-KZ mode 4 artwork must fit within 550x550 pixels');
  }
  const x0 = left ?? Math.floor((workSize - bitmap.width) / 2);
  const y0 = top ?? Math.floor((workSize - bitmap.height) / 2);
  if (x0 < 0 || y0 < 0 || x0 + bitmap.width > workSize || y0 + bitmap.height > workSize) {
    throw new BitmapError('DK-8-KZ mode 4 artwork position falls outside the 550x550 work area');
  }
  const frame = new Uint8Array(frameRowBytes * frameHeight);
  for (let y = 0; y < bitmap.height; y++) {
    const sourceStart = y * bitmap.bytesPerRow;
    const targetStart = (y0 + y) * frameRowBytes;
    for (let x = 0; x < bitmap.width; x++) {
      if (bitmap.data[sourceStart + (x >> 3)] & (0x80 >> (x % 8))) {
        const targetX = x0 + x;
        frame[targetStart + (targetX >> 3)] |= 0x80 >> (targetX % 8);
      }
    }
  }
  return frame;
}

const BMP_PIXEL_OFFSET = 14 + 40 + 8;

/** Build the exact 1-bit BMP layout used by the classic protocol. */
function bmpFile(bitmap: MonoBitmap): Bytes {
  if (bitmap.width !== 512 || bitmap.height !== 512) {
    throw new BitmapError('classic protocols require a 512x512 bitmap');
  }
  // 512 pixels are 64 bytes, already a multiple of the BMP row alignment.
  const pixelSize = bitmap.bytesPerRow * bitmap.height;
  const file = new Uint8Array(BMP_PIXEL_OFFSET + pixelSize);
  const view = new DataView(file.buffer);
  file.set([0x42, 0x4d]); // "BM"
  view.setUint32(2, file.length, true);
  view.setUint32(10, BMP_PIXEL_OFFSET, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, bitmap.width, true);
  view.setInt32(22, bitmap.height, true);
  view.setUint16(26, 1, true); // planes
  view.setUint16(28, 1, true); // bits per pixel
  view.setUint32(34, pixelSize, true);
  view.setInt32(38, 2835, true);
  view.setInt32(42, 2835, true);
  view.setUint32(46, 2, true);
  view.setUint32(50, 2, true);
  // The controller consumes pixel bits directly. Palette entry 1 is white to
  // mirror QImage's historic Mono BMP output after invertPixels().
  file.set([0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x00], 54);
  // QImage was vertically mirrored before saving a bottom-up BMP, resulting
  // in top-to-bottom source rows in the file payload.
  file.set(bitmap.data, BMP_PIXEL_OFFSET);
  return file;
}

export function encodeClassicUpload(bitmap: MonoBitmap, inverted: boolean): Bytes {
  const bmp = bmpFile(bitmap);
  // EzGraver's v3 implementation explicitly omits the pixel inversion used by
  // v1/v2 and sends no BMP header. QImage's monochrome convention is 0=black,
  // 1=white, while MonoBitmap deliberately uses 1=burn everywhere.
  return inverted ? bmp.slice(BMP_PIXEL_OFFSET).map(value => value ^ 0xff) : bmp;
}
