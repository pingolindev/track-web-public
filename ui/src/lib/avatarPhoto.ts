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
 * From the file a person chose to the picture that is saved: what it is (by its
 * bytes, never its name), decoded reduced and upright, the square cut out, and
 * encoded again as a small JPEG with nothing of the file in it but pixels (no
 * place, no camera, no time). All of it on this device.
 *
 * The browser's own parts (measuring, decoding, drawing, encoding) are passed
 * in, so the rest runs without one.
 */

import { MAX_PICTURE_BYTES, PICTURE_SIDE, isSavedPicture } from './jpeg';
import type { CropRect, PhotoSize } from './avatarCrop';

/** The file picker's filter; what is accepted is decided by the bytes. */
export const PHOTO_ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif,image/gif';

/** The largest file taken. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** A picture with a longer side than this is decoded reduced to it. */
export const MAX_DECODED_SIDE = 2048;

/** Tried in this order, until the JPEG is small enough. */
export const JPEG_QUALITIES: readonly number[] = [0.85, 0.8, 0.7, 0.6, 0.5];

/** Why a photo wasn't taken: it is over 50 MB, or it can't be used (not a picture, or one this browser can't open). */
export type PhotoProblem = 'too-large' | 'unusable';

export class PhotoError extends Error {
  constructor(readonly problem: PhotoProblem) {
    super(problem);
    this.name = 'PhotoError';
  }
}

export type PhotoFormat = 'jpeg' | 'png' | 'webp' | 'gif' | 'heif';

/** How much of the file says what it is. */
const SNIFF_BYTES = 512;

/** A HEIF file's brands. An AVIF one shares the box and some of the brands, and isn't taken. */
const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);

const ascii = (bytes: Uint8Array, from: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(from, from + length));

/** What a file is by its first bytes, or null for anything not taken (SVG, video, anything else). */
export function sniffPhoto(head: Uint8Array): PhotoFormat | null {
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head[0] === 0x89 && ascii(head, 1, 7) === 'PNG\r\n\x1a\n') return 'png';
  if (ascii(head, 0, 6) === 'GIF87a' || ascii(head, 0, 6) === 'GIF89a') return 'gif';
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WEBP') return 'webp';
  if (head.length >= 16 && ascii(head, 4, 4) === 'ftyp') {
    const box = Math.min(((head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]) >>> 0, head.length);
    const brands = [ascii(head, 8, 4)];
    for (let at = 16; at + 4 <= box; at += 4) brands.push(ascii(head, at, 4));
    if (brands.some((b) => AVIF_BRANDS.has(b))) return null;
    if (brands.some((b) => HEIF_BRANDS.has(b))) return 'heif';
  }
  return null;
}

/** What a picture with a side over 2048 is decoded to, or null for one decoded as it is. */
export function reducedSize(size: PhotoSize): PhotoSize | null {
  const longer = Math.max(size.width, size.height);
  if (longer <= MAX_DECODED_SIDE) return null;
  const by = MAX_DECODED_SIDE / longer;
  return { width: Math.max(1, Math.round(size.width * by)), height: Math.max(1, Math.round(size.height * by)) };
}

/** A decoded photo, upright: what the crop screen draws. Closed when it is done with. */
export type DecodedPhoto = Pick<ImageBitmap, 'width' | 'height' | 'close'>;

export interface PhotoTools<P extends DecodedPhoto = DecodedPhoto> {
  /** The size the photo is drawn at, its orientation taken into account; rejects when this browser can't open it. */
  measure(file: Blob): Promise<PhotoSize>;
  /** The photo, decoded and upright; with a size, reduced to it. A GIF's first frame. */
  decode(file: Blob, to: PhotoSize | null): Promise<P>;
  /** The square `rect` of the photo drawn `side` wide and high, on white (a JPEG has no transparency), as a JPEG at `quality`. */
  jpeg(photo: P, rect: CropRect, side: number, quality: number): Promise<Uint8Array>;
}

/** Whether a reduced photo kept its shape: a browser that reduces before it turns the picture would stretch it. */
const sameShape = (a: PhotoSize, b: PhotoSize): boolean => {
  const x = a.width / a.height;
  const y = b.width / b.height;
  return Math.abs(x - y) <= 0.02 * Math.max(x, y);
};

/** The chosen file as a photo to crop. Throws a PhotoError and nothing else. */
export async function openPhoto<P extends DecodedPhoto>(file: Blob, tools: PhotoTools<P>): Promise<P> {
  if (file.size > MAX_FILE_BYTES) throw new PhotoError('too-large');
  try {
    const head = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
    if (sniffPhoto(head) === null) throw new PhotoError('unusable');
    const size = await tools.measure(file);
    if (!(size.width >= 1 && size.height >= 1)) throw new PhotoError('unusable');
    const reduced = reducedSize(size);
    if (reduced) {
      // A browser that doesn't reduce while it decodes, or gets the shape wrong, decodes it as it is.
      const photo = await tools.decode(file, reduced).catch(() => null);
      if (photo && sameShape(photo, size)) return photo;
      photo?.close();
    }
    return await tools.decode(file, null);
  } catch (e) {
    throw e instanceof PhotoError ? e : new PhotoError('unusable');
  }
}

/** The square cut out, as the JPEG that is saved. Throws a PhotoError and nothing else. */
export async function cutPicture<P extends DecodedPhoto>(photo: P, rect: CropRect, tools: PhotoTools<P>): Promise<Uint8Array> {
  try {
    for (const quality of JPEG_QUALITIES) {
      const bytes = await tools.jpeg(photo, rect, PICTURE_SIDE, quality);
      if (bytes.length > MAX_PICTURE_BYTES) continue;
      // A browser that writes no JPEG answers with another format; nothing but a JPEG is saved.
      if (!isSavedPicture(bytes)) break;
      return bytes;
    }
  } catch { /* can't be drawn or encoded here: below */ }
  throw new PhotoError('unusable');
}

/** The browser's parts. */
export const browserPhotoTools: PhotoTools<ImageBitmap> = {
  // An <img> knows the size of every format the browser opens from its header,
  // turned as its orientation says, before any of it is decoded.
  measure: (file) =>
    new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      const done = (settle: () => void) => {
        URL.revokeObjectURL(url);
        settle();
      };
      img.onload = () => done(() => resolve({ width: img.naturalWidth, height: img.naturalHeight }));
      img.onerror = () => done(() => reject(new Error('not opened here')));
      img.src = url;
    }),
  decode: (file, to) =>
    to
      ? createImageBitmap(file, { imageOrientation: 'from-image', resizeWidth: to.width, resizeHeight: to.height, resizeQuality: 'high' })
      : createImageBitmap(file),
  jpeg: async (photo, rect, side, quality) => {
    const canvas = document.createElement('canvas');
    canvas.width = side;
    canvas.height = side;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, side, side);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(photo, rect.x, rect.y, rect.side, rect.side, 0, 0, side, side);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob) throw new Error('not encoded');
    return new Uint8Array(await blob.arrayBuffer());
  },
};
