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

/**
 * The crop screen's arithmetic: a square frame over a picture, the picture
 * moved and zoomed under it, never turned. Pure; components/AvatarCropModal
 * draws it and the picture is cut out with the same `cropRect`.
 *
 * At zoom 1 the picture just covers the frame, so its shorter side fills it.
 */

export interface PhotoSize {
  width: number;
  height: number;
}

/** What the frame shows: the zoom, and the point of the picture (in its own pixels) at the frame's centre. */
export interface Crop {
  zoom: number;
  cx: number;
  cy: number;
}

/** The square the frame covers, in the picture's own pixels. */
export interface CropRect {
  x: number;
  y: number;
  side: number;
}

/** A point on screen, from the frame's top left corner. */
export interface FramePoint {
  x: number;
  y: number;
}

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 4;

/** An arrow key moves the picture this much of the frame; + and - zoom by this factor. */
export const KEY_MOVE = 0.05;
export const KEY_ZOOM = 1.1;

const between = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), high);

const shorterSide = (size: PhotoSize): number => Math.min(size.width, size.height);

/** The frame's side in the picture's pixels, at a zoom within its limits. */
const sideAt = (size: PhotoSize, zoom: number): number => shorterSide(size) / zoom;

/** The crop within its limits: the zoom between 1 and 4, the frame nowhere off the picture. */
export function clampCrop(size: PhotoSize, crop: Crop): Crop {
  const zoom = Number.isFinite(crop.zoom) ? between(crop.zoom, MIN_ZOOM, MAX_ZOOM) : MIN_ZOOM;
  const half = sideAt(size, zoom) / 2;
  const inside = (value: number, length: number) => between(Number.isFinite(value) ? value : length / 2, half, length - half);
  return { zoom, cx: inside(crop.cx, size.width), cy: inside(crop.cy, size.height) };
}

/** Where a picture starts: zoom 1, centred. */
export function startCrop(size: PhotoSize): Crop {
  return clampCrop(size, { zoom: MIN_ZOOM, cx: size.width / 2, cy: size.height / 2 });
}

/** What to cut out of the picture. */
export function cropRect(size: PhotoSize, crop: Crop): CropRect {
  const { zoom, cx, cy } = clampCrop(size, crop);
  const side = sideAt(size, zoom);
  return { x: between(cx - side / 2, 0, size.width - side), y: between(cy - side / 2, 0, size.height - side), side };
}

/** The picture moved by (dx, dy) on screen, under a frame `frame` wide there. */
export function moveCrop(size: PhotoSize, crop: Crop, dx: number, dy: number, frame: number): Crop {
  const now = clampCrop(size, crop);
  const perPixel = frame > 0 ? sideAt(size, now.zoom) / frame : 0;
  return clampCrop(size, { ...now, cx: now.cx - dx * perPixel, cy: now.cy - dy * perPixel });
}

/** Zoomed to `zoom`, the point of the picture under `at` staying there (the frame's centre when not given). */
export function zoomCrop(size: PhotoSize, crop: Crop, zoom: number, frame: number, at?: FramePoint): Crop {
  const now = clampCrop(size, crop);
  const to = clampCrop(size, { ...now, zoom }).zoom;
  if (!at || frame <= 0) return clampCrop(size, { ...now, zoom: to });
  // The point's distance from the centre, as a part of the frame, shrinks with the frame's side.
  const shrink = sideAt(size, now.zoom) - sideAt(size, to);
  return clampCrop(size, {
    zoom: to,
    cx: now.cx + (at.x / frame - 0.5) * shrink,
    cy: now.cy + (at.y / frame - 0.5) * shrink,
  });
}

/** Two fingers moved: the picture follows their middle, and zooms with their distance. */
export function pinchCrop(
  size: PhotoSize,
  crop: Crop,
  before: readonly [FramePoint, FramePoint],
  after: readonly [FramePoint, FramePoint],
  frame: number,
): Crop {
  const middle = (p: readonly [FramePoint, FramePoint]) => ({ x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 });
  const distance = (p: readonly [FramePoint, FramePoint]) => Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
  const from = middle(before);
  const to = middle(after);
  const moved = moveCrop(size, crop, to.x - from.x, to.y - from.y, frame);
  const was = distance(before);
  return was < 1 ? moved : zoomCrop(size, moved, (moved.zoom * distance(after)) / was, frame, to);
}

/** The zoom a turn of the wheel asks for (a trackpad's pinch arrives as one, with ctrlKey). */
export function wheelZoom(zoom: number, wheel: { deltaY: number; deltaMode: number; ctrlKey: boolean }): number {
  // Lines (1) and pages (2) as about as many pixels.
  const pixels = wheel.deltaY * (wheel.deltaMode === 1 ? 16 : wheel.deltaMode === 2 ? 200 : 1);
  return between(zoom * Math.exp(-pixels * (wheel.ctrlKey ? 0.01 : 0.0015)), MIN_ZOOM, MAX_ZOOM);
}

/** What a key does to the crop, or null for a key that does nothing here: the arrows move the picture, + and - zoom. */
export function keyCrop(size: PhotoSize, crop: Crop, key: string): Crop | null {
  switch (key) {
    case 'ArrowLeft': return moveCrop(size, crop, -KEY_MOVE, 0, 1);
    case 'ArrowRight': return moveCrop(size, crop, KEY_MOVE, 0, 1);
    case 'ArrowUp': return moveCrop(size, crop, 0, -KEY_MOVE, 1);
    case 'ArrowDown': return moveCrop(size, crop, 0, KEY_MOVE, 1);
    case '+':
    case '=': return zoomCrop(size, crop, crop.zoom * KEY_ZOOM, 1);
    case '-':
    case '_': return zoomCrop(size, crop, crop.zoom / KEY_ZOOM, 1);
    default: return null;
  }
}
