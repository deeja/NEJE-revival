import { expect, test } from 'vitest';
import { encodeClassicUpload, encodeDk8V40Mode4, encodeExtendedPixels, MonoBitmap, reverseBits } from '../src/bitmap';

const limits = { maxWidth: 490, maxHeight: 490 };

test('create validates size, length and row padding, and copies the pixels', () => {
  const pixels = new Uint8Array([0x80]);
  const bitmap = MonoBitmap.create(1, 1, pixels, limits);
  pixels[0] = 0;
  expect([...bitmap.data]).toEqual([0x80]);
  expect(() => MonoBitmap.create(1, 1, new Uint8Array([0x81]), limits)).toThrow('padding');
  expect(() => MonoBitmap.create(8, 2, new Uint8Array(1), limits)).toThrow('expected 2');
  expect(() => MonoBitmap.create(491, 1, new Uint8Array(62), limits)).toThrow('between');
  expect(() => MonoBitmap.create(1.5, 1, new Uint8Array(1), limits)).toThrow('integers');
});

test('mode 4 uses a fixed 576 by 552 frame', () => {
  const encoded = encodeDk8V40Mode4(new MonoBitmap(8, 2, new Uint8Array([0x80, 0x01])), 0, 0);
  expect(encoded).toHaveLength(72 * 552);
  expect(encoded[0]).toBe(0x80);
  expect(encoded[72]).toBe(0x01);
  expect(encoded.slice(73).some(Boolean)).toBe(false);
});

test('serpentine rows reverse byte and bit order', () => {
  expect(reverseBits(0x12)).toBe(0x48);
  const bitmap = new MonoBitmap(16, 2, new Uint8Array([0x80, 0x01, 0x12, 0xa0]));
  expect([...encodeExtendedPixels(bitmap)]).toEqual([0x80, 0x01, 0x05, 0x48]);
});

test('classic uploads are a BMP, or bare inverted pixels for v3', () => {
  const data = new Uint8Array(64 * 512);
  data[0] = 0x80;
  const bitmap = new MonoBitmap(512, 512, data);
  const bmp = encodeClassicUpload(bitmap, false);
  expect(bmp).toHaveLength(62 + 512 * 64);
  expect(new TextDecoder().decode(bmp.slice(0, 2))).toBe('BM');
  expect(bmp[62]).toBe(0x80);
  const inverted = encodeClassicUpload(bitmap, true);
  expect(inverted).toHaveLength(512 * 64);
  expect([...inverted.slice(0, 2)]).toEqual([0x7f, 0xff]);
});
