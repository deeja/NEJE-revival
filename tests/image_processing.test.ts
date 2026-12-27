import { expect, test } from 'vitest';
import { adjustedLuma, buildBurnMask, textBlockGeometry, transformGeometry } from '../src/image_processing';

const image = (...pixels: number[][]) => ({ data: new Uint8ClampedArray(pixels.flat()) });
const midGray = image(...Array.from({ length: 16 }, () => [128, 128, 128, 255]));

test('threshold burns dark pixels, or light ones when inverted', () => {
  const blackWhite = image([0, 0, 0, 255], [255, 255, 255, 255]);
  expect([...buildBurnMask(blackWhite, 2, 1, { mode: 'threshold', threshold: 128 })]).toEqual([1, 0]);
  expect([...buildBurnMask(blackWhite, 2, 1, { mode: 'threshold', threshold: 128, inverted: true })]).toEqual([0, 1]);
});

test('brightness and contrast adjust tones', () => {
  const gray = image([96, 96, 96, 255], [160, 160, 160, 255]);
  const brighter = adjustedLuma(gray, 2, 1, { brightness: 20 });
  expect(brighter[0]).toBeGreaterThan(96);
  expect(brighter[1]).toBeGreaterThan(160);
  const contrast = adjustedLuma(gray, 2, 1, { contrast: 50 });
  expect(contrast[0]).toBeLessThan(96);
  expect(contrast[1]).toBeGreaterThan(160);
});

test('ordered dither burns half of middle gray', () => {
  const mask = buildBurnMask(midGray, 4, 4, { mode: 'dither', threshold: 128, dither: 'ordered' });
  expect(mask.reduce((sum, value) => sum + value, 0)).toBe(8);
});

test.each(['floyd-steinberg', 'atkinson', 'ordered'])('%s produces a binary mask', dither => {
  const mask = buildBurnMask(midGray, 4, 4, { mode: 'dither', threshold: 128, dither });
  expect(mask).toHaveLength(16);
  expect(mask.every(value => value === 0 || value === 1)).toBe(true);
});

test('transformGeometry crops, rotates and never collapses to nothing', () => {
  const crop = { left: 10, right: 20, top: 10, bottom: 20 };
  expect(transformGeometry(100, 50, crop, 0))
    .toEqual({ sx: 10, sy: 5, cropWidth: 70, cropHeight: 35, rotation: 0, width: 70, height: 35 });
  expect(transformGeometry(100, 50, crop, 90))
    .toEqual({ sx: 10, sy: 5, cropWidth: 70, cropHeight: 35, rotation: 90, width: 35, height: 70 });
  expect(transformGeometry(100, 100, { left: 80, right: 80, top: 98, bottom: 98 }, 0))
    .toEqual({ sx: 80, sy: 98, cropWidth: 1, cropHeight: 1, rotation: 0, width: 1, height: 1 });
});

test('textBlockGeometry positions aligned lines', () => {
  expect(textBlockGeometry([120, 60], 40, 1.25, 10, 'center')).toEqual({
    width: 140,
    height: 110,
    advance: 50,
    textAlign: 'center',
    positions: [{ x: 70, y: 10, width: 120 }, { x: 70, y: 60, width: 60 }],
  });
  expect(textBlockGeometry([100], 30, 1.2, 8, 'right').positions[0].x).toBe(108);
});
