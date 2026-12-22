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

import { describe, it, expect, vi } from 'vitest';
import {
  JPEG_QUALITIES, MAX_DECODED_SIDE, MAX_FILE_BYTES, PHOTO_ACCEPT, PhotoError,
  cutPicture, openPhoto, reducedSize, sniffPhoto,
  type DecodedPhoto, type PhotoTools,
} from './avatarPhoto';
import { MAX_PICTURE_BYTES, PICTURE_SIDE } from './jpeg';

/**
 * From the chosen file to the saved JPEG. The browser's own steps (measure,
 * decode, draw, encode) are stand-ins here; what is pinned is what is accepted
 * (by its bytes, at most 50 MB), what is decoded reduced, what happens where a
 * browser can't, and that only a 512 px JPEG of at most 96 KB comes out.
 */

const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));
const box = (brands: string, size = 8 + brands.length) => bytes(`${String.fromCharCode(0, 0, 0, size)}ftyp${brands}`);
const JPEG = bytes('\xff\xd8\xff\xe0\x00\x10JFIF');

/** A structurally valid 512 x 512 JPEG of `length` bytes (a frame header, then padding after its end). */
const encoded = (length: number, side = PICTURE_SIDE) => {
  const out = new Uint8Array(length);
  out.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, side >> 8, side & 0xff, side >> 8, side & 0xff, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9]);
  return out;
};

interface FakePhoto extends DecodedPhoto { closed: boolean; name: string }
const photo = (name: string, width: number, height: number): FakePhoto => {
  const p: FakePhoto = { name, width, height, closed: false, close: () => { p.closed = true; } };
  return p;
};

function tools(over: Partial<PhotoTools<FakePhoto>> = {}): PhotoTools<FakePhoto> {
  return {
    measure: vi.fn(async () => ({ width: 800, height: 600 })),
    decode: vi.fn(async (_file: Blob, to: { width: number; height: number } | null) => photo(to ? 'reduced' : 'whole', to?.width ?? 800, to?.height ?? 600)),
    jpeg: vi.fn(async (_p: FakePhoto, _r: unknown, _side: number, _quality: number) => encoded(40_000)),
    ...over,
  };
}

const problem = async (run: Promise<unknown>): Promise<string> => {
  try {
    await run;
  } catch (e) {
    expect(e).toBeInstanceOf(PhotoError);
    return (e as PhotoError).problem;
  }
  throw new Error('nothing was refused');
};

describe('what a file is, by its bytes', () => {
  it('JPEG, PNG, WebP, GIF, HEIC and HEIF', () => {
    expect(sniffPhoto(JPEG)).toBe('jpeg');
    expect(sniffPhoto(bytes('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'))).toBe('png');
    expect(sniffPhoto(bytes('RIFF\x10\x00\x00\x00WEBPVP8X'))).toBe('webp');
    expect(sniffPhoto(bytes('GIF87a....'))).toBe('gif');
    expect(sniffPhoto(bytes('GIF89a....'))).toBe('gif');
    expect(sniffPhoto(box('heic\x00\x00\x00\x00mif1heic'))).toBe('heif');
    expect(sniffPhoto(box('mif1\x00\x00\x00\x00mif1heic')), 'heic among the compatible brands').toBe('heif');
    expect(sniffPhoto(box('mif1\x00\x00\x00\x00miaf')), 'HEIF').toBe('heif');
    for (const brand of ['heix', 'hevc', 'msf1']) expect(sniffPhoto(box(`${brand}\x00\x00\x00\x00`)), brand).toBe('heif');
  });

  it('nothing else: SVG, video, AVIF, BMP, TIFF, PDF, HTML, text, nothing', () => {
    for (const other of [
      '<svg xmlns="http://www.w3.org/2000/svg"/>', '<?xml version="1.0"?><svg/>', '<!doctype html>', 'BM\x00\x00', 'II*\x00', 'MM\x00*',
      '%PDF-1.7', 'hello', '', '\xff\xd8', 'RIFF\x00\x00\x00\x00AVI ', 'RIFF\x00\x00\x00\x00WAVE', 'GIF90a', '\x1aE\xdf\xa3',
    ]) expect(sniffPhoto(bytes(other)), other).toBeNull();
    expect(sniffPhoto(box('isom\x00\x00\x02\x00isomiso2avc1mp41')), 'MP4').toBeNull();
    expect(sniffPhoto(box('qt  \x00\x00\x00\x00qt  ')), 'MOV').toBeNull();
    expect(sniffPhoto(box('avif\x00\x00\x00\x00avifmif1miaf')), 'AVIF').toBeNull();
    expect(sniffPhoto(box('mif1\x00\x00\x00\x00avifmiaf')), 'AVIF under HEIF\'s brand').toBeNull();
  });

  it('only the brands inside the box count', () => {
    // A 16-byte box: what follows it is the next box's, whatever it spells.
    expect(sniffPhoto(box('isom\x00\x00\x00\x00heicheic', 16))).toBeNull();
    expect(sniffPhoto(bytes('\x00\x00\x00\x08ftyp'))).toBeNull();
  });

  it('the picker offers the same formats', () => {
    expect(PHOTO_ACCEPT).toBe('image/jpeg,image/png,image/webp,image/heic,image/heif,image/gif');
  });
});

describe('what is decoded reduced', () => {
  it('a side over 2048, to 2048 on the longer side, in the same shape', () => {
    expect(MAX_DECODED_SIDE).toBe(2048);
    expect(reducedSize({ width: 4032, height: 3024 })).toEqual({ width: 2048, height: 1536 });
    expect(reducedSize({ width: 3024, height: 4032 })).toEqual({ width: 1536, height: 2048 });
    expect(reducedSize({ width: 2049, height: 10 })).toEqual({ width: 2048, height: 10 });
    expect(reducedSize({ width: 30000, height: 1 }), 'never to nothing').toEqual({ width: 2048, height: 1 });
  });

  it('anything else as it is', () => {
    expect(reducedSize({ width: 2048, height: 2048 })).toBeNull();
    expect(reducedSize({ width: 1, height: 1 })).toBeNull();
  });
});

describe('opening the chosen file', () => {
  it('a small photo is decoded as it is; a large one reduced, by the size it is drawn at', async () => {
    const small = tools();
    expect((await openPhoto(new Blob([JPEG]), small)).name).toBe('whole');
    expect(vi.mocked(small.decode).mock.calls.map(([, to]) => to)).toEqual([null]);

    const large = tools({ measure: vi.fn(async () => ({ width: 3000, height: 4000 })) });
    const opened = await openPhoto(new Blob([JPEG]), large);
    expect([opened.name, opened.width, opened.height]).toEqual(['reduced', 1536, 2048]);
    expect(vi.mocked(large.decode).mock.calls.map(([, to]) => to)).toEqual([{ width: 1536, height: 2048 }]);
  });

  it('over 50 MB: refused before a byte of it is read', async () => {
    const t = tools();
    const file = { size: MAX_FILE_BYTES + 1, slice: vi.fn() } as unknown as Blob;
    expect(MAX_FILE_BYTES).toBe(50 * 1024 * 1024);
    expect(await problem(openPhoto(file, t))).toBe('too-large');
    expect((file.slice as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(t.measure).not.toHaveBeenCalled();
  });

  it('exactly 50 MB is taken, and only its start is read to see what it is', async () => {
    const slice = vi.fn((_from: number, _to: number) => new Blob([JPEG]));
    const file = { size: MAX_FILE_BYTES, slice } as unknown as Blob;
    expect((await openPhoto(file, tools())).name).toBe('whole');
    expect(slice.mock.calls).toEqual([[0, 512]]);
  });

  it('a file that isn\'t a photo is refused unopened, whatever its type says', async () => {
    const t = tools();
    expect(await problem(openPhoto(new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/png' }), t))).toBe('unusable');
    expect(await problem(openPhoto(new Blob([]), t))).toBe('unusable');
    expect(t.measure).not.toHaveBeenCalled();
    expect(t.decode).not.toHaveBeenCalled();
  });

  it('a photo this browser can\'t open (a HEIC, a broken file) is unusable', async () => {
    const heic = new Blob([box('heic\x00\x00\x00\x00mif1heic')]);
    expect(await problem(openPhoto(heic, tools({ measure: async () => { throw new Error('no decoder'); } })))).toBe('unusable');
    expect(await problem(openPhoto(heic, tools({ decode: async () => { throw new Error('no decoder'); } })))).toBe('unusable');
    expect(await problem(openPhoto(heic, tools({ measure: async () => ({ width: 0, height: 0 }) })))).toBe('unusable');
    // A file that can't be read (moved or deleted since it was chosen).
    const gone = { size: 10, slice: () => ({ arrayBuffer: async () => { throw new Error('NotReadableError'); } }) } as unknown as Blob;
    expect(await problem(openPhoto(gone, tools()))).toBe('unusable');
  });

  it('a browser that can\'t reduce while decoding decodes it as it is', async () => {
    const t = tools({
      measure: async () => ({ width: 4000, height: 3000 }),
      decode: vi.fn(async (_f: Blob, to: { width: number; height: number } | null) => {
        if (to) throw new TypeError('no such option');
        return photo('whole', 4000, 3000);
      }),
    });
    expect((await openPhoto(new Blob([JPEG]), t)).name).toBe('whole');
  });

  it('a browser that reduces before it turns the photo stretches it: that one is closed and decoded as it is', async () => {
    // 3000 x 4000 upright, but reduced to 1536 x 2048 of the unturned 4000 x 3000: drawn 2048 x 1536.
    const wrong = photo('stretched', 2048, 1536);
    const t = tools({
      measure: async () => ({ width: 3000, height: 4000 }),
      decode: vi.fn(async (_f: Blob, to: { width: number; height: number } | null) => (to ? wrong : photo('whole', 3000, 4000))),
    });
    expect((await openPhoto(new Blob([JPEG]), t)).name).toBe('whole');
    expect(wrong.closed).toBe(true);
  });
});

describe('cutting the picture out', () => {
  const rect = { x: 10, y: 20, side: 300 };

  it('512 px at quality 0.85, when that is small enough', async () => {
    const t = tools();
    const p = photo('p', 800, 600);
    expect(await cutPicture(p, rect, t)).toHaveLength(40_000);
    expect(vi.mocked(t.jpeg).mock.calls).toEqual([[p, rect, 512, 0.85]]);
    expect(p.closed, 'the crop screen still draws it').toBe(false);
  });

  it('lower and lower until it is at most 96 KB', async () => {
    const sizes = [150_000, 120_000, MAX_PICTURE_BYTES + 1, MAX_PICTURE_BYTES, 10];
    const jpeg = vi.fn(async (_p: FakePhoto, _r: unknown, _s: number, _q: number) => encoded(sizes.shift()!));
    expect(await cutPicture(photo('p', 800, 600), rect, tools({ jpeg }))).toHaveLength(MAX_PICTURE_BYTES);
    expect(jpeg.mock.calls.map(([, , , quality]) => quality)).toEqual([0.85, 0.8, 0.7, 0.6]);
    expect(JPEG_QUALITIES).toEqual([0.85, 0.8, 0.7, 0.6, 0.5]);
  });

  it('never small enough: unusable, never saved larger', async () => {
    const t = tools({ jpeg: vi.fn(async () => encoded(MAX_PICTURE_BYTES + 1)) });
    expect(await problem(cutPicture(photo('p', 800, 600), rect, t))).toBe('unusable');
    expect(t.jpeg).toHaveBeenCalledTimes(5);
  });

  it('a browser that answers with no JPEG, or another size, saves nothing', async () => {
    const png = bytes('\x89PNG\r\n\x1a\n');
    expect(await problem(cutPicture(photo('p', 800, 600), rect, tools({ jpeg: async () => png })))).toBe('unusable');
    expect(await problem(cutPicture(photo('p', 800, 600), rect, tools({ jpeg: async () => encoded(1000, 511) })))).toBe('unusable');
    expect(await problem(cutPicture(photo('p', 800, 600), rect, tools({ jpeg: async () => { throw new Error('no canvas'); } })))).toBe('unusable');
  });
});
