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
 * What this app reads in a JPEG before anything decodes it: the size its frame
 * header declares. A picture a member shares can hold anything, so it is
 * checked here first; nothing is decoded on its word alone.
 */

/** A saved picture: exactly this wide and high, and at most this many bytes. */
export const PICTURE_SIDE = 512;
export const MAX_PICTURE_BYTES = 96 * 1024;

/** A received one: at most this wide and high, and at most this many bytes. */
export const MAX_RECEIVED_SIDE = 1024;
export const MAX_RECEIVED_BYTES = 131_072;

export interface PictureSize {
  width: number;
  height: number;
}

/** Whether the bytes start as a JPEG does. */
export function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/** Start of frame, any kind: C0 to CF but DHT (C4), JPG (C8) and DAC (CC). */
const isFrame = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/** Markers that stand alone, with no length after them: TEM and the restarts. */
const standsAlone = (marker: number): boolean => marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);

/** The next marker in a scan's data: past stuffed bytes (FF 00), restarts and fill bytes. */
function afterScan(bytes: Uint8Array, from: number): number {
  let at = from;
  while (at < bytes.length) {
    if (bytes[at] !== 0xff) {
      at++;
      continue;
    }
    const next = bytes[at + 1];
    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) at += 2;
    else if (next === 0xff) at++;
    else return at;
  }
  return at;
}

/**
 * The size a JPEG declares, or null for bytes that aren't one or don't hold
 * together. Null too where two decoders could read two sizes: a second frame
 * header, a height left to a later marker (DNL, or 0), a hierarchical file.
 */
export function jpegDimensions(bytes: Uint8Array): PictureSize | null {
  if (!isJpeg(bytes)) return null;
  let size: PictureSize | null = null;
  let at = 2;
  while (at < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    while (bytes[at] === 0xff) at++;
    if (at >= bytes.length) return size;
    const marker = bytes[at++];
    if (marker === 0xd9) return size;
    if (standsAlone(marker)) continue;
    // FF 00 outside a scan, a second start, a height set later (DNL), a hierarchy (DHP).
    if (marker === 0x00 || marker === 0xd8 || marker === 0xdc || marker === 0xde) return null;
    const length = at + 1 < bytes.length ? (bytes[at] << 8) | bytes[at + 1] : 0;
    if (length < 2 || at + length > bytes.length) return null;
    if (isFrame(marker)) {
      const components = length >= 8 ? bytes[at + 7] : 0;
      if (size || components < 1 || length !== 8 + 3 * components) return null;
      const height = (bytes[at + 3] << 8) | bytes[at + 4];
      const width = (bytes[at + 5] << 8) | bytes[at + 6];
      if (width === 0 || height === 0) return null;
      size = { width, height };
    }
    at += length;
    if (marker === 0xda) {
      if (!size) return null;
      at = afterScan(bytes, at);
    }
  }
  return size;
}

/** Whether a received picture may be decoded and shown: a JPEG within the received limits. */
export function isReceivablePicture(bytes: Uint8Array): boolean {
  if (bytes.length > MAX_RECEIVED_BYTES) return false;
  const size = jpegDimensions(bytes);
  return size !== null && size.width <= MAX_RECEIVED_SIDE && size.height <= MAX_RECEIVED_SIDE;
}

/** Whether the bytes are a picture as this app saves one: a JPEG, exactly 512 by 512, at most 96 KB. */
export function isSavedPicture(bytes: Uint8Array): boolean {
  if (bytes.length > MAX_PICTURE_BYTES) return false;
  const size = jpegDimensions(bytes);
  return size !== null && size.width === PICTURE_SIDE && size.height === PICTURE_SIDE;
}
