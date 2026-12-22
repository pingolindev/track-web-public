/*
 * Copyright (c) 2026 Pingolin LLC
 * This file is part of Pingolin Track.
 *
 * Pingolin Track is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * Pingolin Track is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with Pingolin Track. If not, see <https://www.gnu.org/licenses/>.
 */

import { describe, it, expect } from 'vitest';
import {
  KEY_MOVE, KEY_ZOOM, MAX_ZOOM, MIN_ZOOM,
  clampCrop, cropRect, keyCrop, moveCrop, pinchCrop, startCrop, wheelZoom, zoomCrop,
  type Crop, type PhotoSize,
} from './avatarCrop';

/**
 * The crop screen's arithmetic: whatever is dragged, pinched, turned or typed,
 * the frame stays on the picture, between 1x (its shorter side fills the frame)
 * and 4x.
 */

const WIDE: PhotoSize = { width: 2048, height: 1536 };
const TALL: PhotoSize = { width: 1200, height: 2048 };
const SQUARE: PhotoSize = { width: 900, height: 900 };
const TINY: PhotoSize = { width: 1, height: 1 };
const STRIP: PhotoSize = { width: 2048, height: 3 };
const SIZES = [WIDE, TALL, SQUARE, TINY, STRIP];
const FRAME = 280;

const close = (a: number, b: number) => expect(a).toBeCloseTo(b, 6);
const expectInside = (size: PhotoSize, crop: Crop) => {
  const r = cropRect(size, crop);
  expect(r.side).toBeGreaterThan(0);
  expect(r.x).toBeGreaterThanOrEqual(0);
  expect(r.y).toBeGreaterThanOrEqual(0);
  expect(r.x + r.side).toBeLessThanOrEqual(size.width + 1e-9);
  expect(r.y + r.side).toBeLessThanOrEqual(size.height + 1e-9);
};
/** The point of the picture under a point of the frame. */
const under = (size: PhotoSize, crop: Crop, at: { x: number; y: number }) => {
  const r = cropRect(size, crop);
  return { x: r.x + (at.x / FRAME) * r.side, y: r.y + (at.y / FRAME) * r.side };
};

describe('where a picture starts', () => {
  it('1x and centred: the largest square in the middle', () => {
    expect(cropRect(WIDE, startCrop(WIDE))).toEqual({ x: 256, y: 0, side: 1536 });
    expect(cropRect(TALL, startCrop(TALL))).toEqual({ x: 0, y: 424, side: 1200 });
    expect(cropRect(SQUARE, startCrop(SQUARE))).toEqual({ x: 0, y: 0, side: 900 });
    expect(cropRect(TINY, startCrop(TINY))).toEqual({ x: 0, y: 0, side: 1 });
    expect(cropRect(STRIP, startCrop(STRIP))).toEqual({ x: 1022.5, y: 0, side: 3 });
  });
});

describe('the limits', () => {
  it('a crop from anywhere is brought onto the picture, and between 1x and 4x', () => {
    for (const size of SIZES) {
      for (const zoom of [-5, 0, 0.5, 1, 2.5, 4, 40, Infinity, NaN]) {
        for (const cx of [-1e6, 0, size.width / 2, size.width, 1e6, NaN]) {
          for (const cy of [-1e6, 0, size.height / 2, size.height, 1e6, NaN]) {
            const crop = clampCrop(size, { zoom, cx, cy });
            expect(crop.zoom).toBeGreaterThanOrEqual(MIN_ZOOM);
            expect(crop.zoom).toBeLessThanOrEqual(MAX_ZOOM);
            expectInside(size, crop);
            // Already within them, it stays as it is.
            expect(clampCrop(size, crop)).toEqual(crop);
          }
        }
      }
    }
  });

  it('1x covers the frame, and 4x shows a quarter of the shorter side', () => {
    expect([MIN_ZOOM, MAX_ZOOM]).toEqual([1, 4]);
    expect(cropRect(WIDE, { ...startCrop(WIDE), zoom: 0.2 }).side).toBe(1536);
    expect(cropRect(WIDE, { ...startCrop(WIDE), zoom: 9 }).side).toBe(384);
  });
});

describe('dragging', () => {
  it('moves the picture with the pointer: the crop goes the other way, by as much as it shows', () => {
    // At 1x the 280 px frame shows 1536 of the picture's pixels.
    const crop = moveCrop(WIDE, startCrop(WIDE), 10, 0, FRAME);
    close(crop.cx, 1024 - (10 * 1536) / 280);
    close(crop.cy, 768);
    // Zoomed in, the same drag is fewer of them.
    const near = moveCrop(WIDE, { ...startCrop(WIDE), zoom: 4 }, 10, -20, FRAME);
    close(near.cx, 1024 - (10 * 384) / 280);
    close(near.cy, 768 + (20 * 384) / 280);
  });

  it('keeps the same point of the picture under the pointer', () => {
    const crop: Crop = { zoom: 2, cx: 1000, cy: 700 };
    const before = under(WIDE, crop, { x: 100, y: 120 });
    const after = under(WIDE, moveCrop(WIDE, crop, 30, -25, FRAME), { x: 130, y: 95 });
    close(after.x, before.x);
    close(after.y, before.y);
  });

  it('stops at the picture\'s edges, whole', () => {
    expect(cropRect(WIDE, moveCrop(WIDE, startCrop(WIDE), 1e5, 1e5, FRAME))).toEqual({ x: 0, y: 0, side: 1536 });
    expect(cropRect(WIDE, moveCrop(WIDE, startCrop(WIDE), -1e5, -1e5, FRAME))).toEqual({ x: 512, y: 0, side: 1536 });
    for (const size of SIZES) for (const zoom of [1, 2.2, 4]) expectInside(size, moveCrop(size, { zoom, cx: 0, cy: 0 }, -77, 991, FRAME));
  });

  it('with no frame on screen, it moves nothing', () => {
    expect(moveCrop(WIDE, startCrop(WIDE), 50, 50, 0)).toEqual(startCrop(WIDE));
  });
});

describe('zooming', () => {
  it('about the middle when no point is given', () => {
    const crop = zoomCrop(WIDE, startCrop(WIDE), 2, FRAME);
    expect(crop).toEqual({ zoom: 2, cx: 1024, cy: 768 });
  });

  it('keeps the point under the pointer where it is, in and out', () => {
    const at = { x: 210, y: 70 };
    let crop: Crop = { zoom: 1.5, cx: 1100, cy: 800 };
    for (const zoom of [2, 3.5, 4, 2.5]) {
      const before = under(WIDE, crop, at);
      crop = zoomCrop(WIDE, crop, zoom, FRAME, at);
      const after = under(WIDE, crop, at);
      expect(crop.zoom).toBe(zoom);
      close(after.x, before.x);
      close(after.y, before.y);
    }
  });

  it('out to 1x from a corner, the frame stays on the picture', () => {
    let crop = zoomCrop(WIDE, startCrop(WIDE), 4, FRAME, { x: 0, y: 0 });
    expectInside(WIDE, crop);
    crop = zoomCrop(WIDE, crop, 1, FRAME, { x: 280, y: 280 });
    expectInside(WIDE, crop);
    expect(crop.zoom).toBe(1);
  });

  it('past a limit it stops there, and the point still holds', () => {
    const at = { x: 60, y: 200 };
    const crop: Crop = { zoom: 3, cx: 1024, cy: 768 };
    const before = under(WIDE, crop, at);
    const after = zoomCrop(WIDE, crop, 99, FRAME, at);
    expect(after.zoom).toBe(4);
    close(under(WIDE, after, at).x, before.x);
    close(under(WIDE, after, at).y, before.y);
  });
});

describe('pinching', () => {
  it('two fingers apart to twice the distance: twice the zoom, about their middle', () => {
    const crop: Crop = { zoom: 1, cx: 1024, cy: 768 };
    const middle = { x: 140, y: 140 };
    const before = under(WIDE, crop, middle);
    const after = pinchCrop(WIDE, crop, [{ x: 100, y: 140 }, { x: 180, y: 140 }], [{ x: 60, y: 140 }, { x: 220, y: 140 }], FRAME);
    close(after.zoom, 2);
    close(under(WIDE, after, middle).x, before.x);
    close(under(WIDE, after, middle).y, before.y);
  });

  it('both moved the same way: the picture follows, the zoom stays', () => {
    const crop: Crop = { zoom: 2, cx: 1000, cy: 700 };
    const after = pinchCrop(WIDE, crop, [{ x: 100, y: 100 }, { x: 200, y: 160 }], [{ x: 130, y: 80 }, { x: 230, y: 140 }], FRAME);
    close(after.zoom, 2);
    expect(after).toEqual(moveCrop(WIDE, crop, 30, -20, FRAME));
  });

  it('one finger still, the other moving: the picture under their middle stays under it', () => {
    const crop: Crop = { zoom: 1.6, cx: 1000, cy: 760 };
    const before = under(WIDE, crop, { x: 150, y: 140 });
    const after = pinchCrop(WIDE, crop, [{ x: 100, y: 140 }, { x: 200, y: 140 }], [{ x: 100, y: 140 }, { x: 240, y: 140 }], FRAME);
    close(after.zoom, 1.6 * 1.4);
    close(under(WIDE, after, { x: 170, y: 140 }).x, before.x);
  });

  it('two fingers on one point zoom nothing, and nothing leaves the picture', () => {
    const at = { x: 100, y: 100 };
    for (const zoom of [1, 2.5]) {
      expect(pinchCrop(WIDE, { ...startCrop(WIDE), zoom }, [at, at], [at, { x: 250, y: 250 }], FRAME).zoom).toBe(zoom);
    }
    for (const size of SIZES) {
      expectInside(size, pinchCrop(size, startCrop(size), [{ x: 0, y: 0 }, { x: 10, y: 10 }], [{ x: -500, y: 0 }, { x: 900, y: 10 }], FRAME));
    }
  });
});

describe('the wheel', () => {
  const turn = (deltaY: number, deltaMode = 0, ctrlKey = false) => wheelZoom(2, { deltaY, deltaMode, ctrlKey });
  it('up zooms in, down zooms out, by the same factor back', () => {
    expect(turn(-100)).toBeGreaterThan(2);
    expect(turn(100)).toBeLessThan(2);
    close(wheelZoom(turn(-100), { deltaY: 100, deltaMode: 0, ctrlKey: false }), 2);
    expect(turn(0)).toBe(2);
  });

  it('lines and pages count as pixels do; a trackpad\'s pinch (ctrl) counts for more', () => {
    close(turn(-3, 1), turn(-48));
    close(turn(-1, 2), turn(-200));
    expect(turn(-10, 0, true)).toBeGreaterThan(turn(-10));
  });

  it('never past the limits', () => {
    expect(turn(-1e6)).toBe(MAX_ZOOM);
    expect(turn(1e6)).toBe(MIN_ZOOM);
  });
});

describe('the keyboard', () => {
  const crop: Crop = { zoom: 2, cx: 1000, cy: 700 };
  const shown = 1536 / 2;

  it('an arrow moves the picture its way, by a twentieth of what shows', () => {
    close(keyCrop(WIDE, crop, 'ArrowRight')!.cx, 1000 - KEY_MOVE * shown);
    close(keyCrop(WIDE, crop, 'ArrowLeft')!.cx, 1000 + KEY_MOVE * shown);
    close(keyCrop(WIDE, crop, 'ArrowDown')!.cy, 700 - KEY_MOVE * shown);
    close(keyCrop(WIDE, crop, 'ArrowUp')!.cy, 700 + KEY_MOVE * shown);
  });

  it('+ and - zoom about the middle, on a keyboard where + needs Shift too', () => {
    for (const key of ['+', '=']) expect(keyCrop(WIDE, crop, key)).toEqual({ ...crop, zoom: 2 * KEY_ZOOM });
    for (const key of ['-', '_']) expect(keyCrop(WIDE, crop, key)).toEqual({ ...crop, zoom: 2 / KEY_ZOOM });
  });

  it('every point and both limits are reached by keys alone', () => {
    const press = (from: Crop, key: string, times: number) => Array.from({ length: times }).reduce((c: Crop) => keyCrop(WIDE, c, key)!, from);
    expect(press(startCrop(WIDE), '+', 40).zoom).toBe(MAX_ZOOM);
    expect(press(crop, '-', 40).zoom).toBe(MIN_ZOOM);
    const corner = press(press(press(startCrop(WIDE), '+', 40), 'ArrowRight', 200), 'ArrowDown', 200);
    expect(cropRect(WIDE, corner)).toEqual({ x: 0, y: 0, side: 384 });
  });

  it('any other key is not the crop\'s', () => {
    for (const key of ['Tab', 'Escape', 'Enter', ' ', 'a', 'PageDown', 'Home']) expect(keyCrop(WIDE, crop, key), key).toBeNull();
  });
});
