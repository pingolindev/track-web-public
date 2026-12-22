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
  MAX_PICTURE_BYTES, MAX_RECEIVED_BYTES, MAX_RECEIVED_SIDE, PICTURE_SIDE,
  isJpeg, isReceivablePicture, isSavedPicture, jpegDimensions,
} from './jpeg';

/**
 * The size a JPEG declares, read before anything decodes it. A member can send
 * any bytes as their picture (they are sealed, so the server never saw them):
 * what isn't a small JPEG shows initials, and what two decoders could read as
 * two sizes is refused.
 */

const fromBase64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));

/** Real files, all 24 x 16 unless their name says otherwise. */
const BASELINE = fromBase64('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAQABgDASIAAhEBAxEB/8QAGAAAAwEBAAAAAAAAAAAAAAAAAAUGAgP/xAAmEAACAQMDAwQDAAAAAAAAAAABAhEDBAUAITEGEkETYXGRFVGx/8QAFgEBAQEAAAAAAAAAAAAAAAAABQAG/8QAIBEAAQQBBAMAAAAAAAAAAAAAEQABAgQFAyExMlGB8P/aAAwDAQACEQMRAD8AzhMF+QpG4r1Gp0e6AFG7e4J2ifnzp+3TuLZCBblSRAYVGke+50o6fzlG0thaXhZVViUcCQAd4Mb8/POqBsnj0Qsb23gCTFQE/Q50dltbJRtOzPJonYED1y/kpBSObw7Yx0dHNSjUJAJWCp/R8cfw7aNduocxTyHZQtg3o02LEsI7jwCPMRP3xo1qcbKxKtF7Pb4FS//Z');
const GREY_17x9 = fromBase64('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//wAALCAAJABEBAREA/8QAFwABAAMAAAAAAAAAAAAAAAAABAECBv/EACUQAAAGAAQHAQAAAAAAAAAAAAABAgMFEgQRITQGIkFRYXKCwf/aAAgBAQAAPwB/D0dGPYJDqkoffPO5L1r4r+i8/GxjWBcdo2w8kuSmlj7ZdRkQqM3yfUxMpvfkgQf/2Q==');
// Progressive (many scans), restart markers, a comment.
const PROGRESSIVE = fromBase64('/9j/4AAQSkZJRgABAQAAAQABAAD//gAEaGn/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wgARCAAQABgDASIAAhEBAxEB/8QAGQAAAgMBAAAAAAAAAAAAAAAAAAQBAgMF/8QAFAEBAAAAAAAAAAAAAAAAAAAABP/dAAQAAf/aAAwDAQACEAMQAAABh9ToGR//0My4xH//xAAaEAACAwEBAAAAAAAAAAAAAAAAAwECEwQU/9oACAEBAAEFAko0j//Q86j/0XJzP//S53xWv//T0Wf/1Oh0MP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Bf//Qf//EABwRAAEDBQAAAAAAAAAAAAAAAAEAAwQCERMxQf/aAAgBAgEBPwGXXJDvbL//0IxcLYybX//EAB0QAAIBBAMAAAAAAAAAAAAAAAABAhESMTJRkaH/2gAIAQEABj8Cuboj/9DX0//R5TP/0rZn/9PePZ//1KRwj//EABsQAQADAQADAAAAAAAAAAAAAAEAESFBMWFx/9oACAEBAAE/IdhW87P/0Fjj3af/0WYj8Xif/9LTQDjP/9NIuD//1KC6697P/9oADAMBAAIAAwAAABBL/9AD/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//9B//8QAHBEAAgEFAQAAAAAAAAAAAAAAAREAITFBUYHw/9oACAECAQE/ECAAg1E0uXO3P//QIXrDn//EAB4QAQEAAgIDAQEAAAAAAAAAAAERACExQWFxkVGx/9oACAEBAAE/ELukADfkLqX33n//0EIJJAUPO3P/0WfoQWFfj1x/HWf/0gbIEygO4zfPvnP/01akFYF+HOf/1JHoJErgTuS/eM//2Q==');
// An orientation in its Exif block, which says nothing of the size.
const WITH_EXIF = fromBase64('/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAQABgDASIAAhEBAxEB/8QAGAAAAwEBAAAAAAAAAAAAAAAAAAUGAgP/xAAmEAACAQMDAwQDAAAAAAAAAAABAhEDBAUAITEGEkETYXGRFVGx/8QAFgEBAQEAAAAAAAAAAAAAAAAABQAG/8QAIBEAAQQBBAMAAAAAAAAAAAAAEQABAgQFAyExMlGB8P/aAAwDAQACEQMRAD8AzhMF+QpG4r1Gp0e6AFG7e4J2ifnzp+3TuLZCBblSRAYVGke+50o6fzlG0thaXhZVViUcCQAd4Mb8/POqBsnj0Qsb23gCTFQE/Q50dltbJRtOzPJonYED1y/kpBSObw7Yx0dHNSjUJAJWCp/R8cfw7aNduocxTyHZQtg3o02LEsI7jwCPMRP3xo1qcbKxKtF7Pb4FS//Z');

// Bytes put together here, so each part can be wrong on its own.
const SOI = [0xff, 0xd8];
const EOI = [0xff, 0xd9];
const segment = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
const frame = (width: number, height: number, marker = 0xc0, components = 3) =>
  segment(marker, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, components, ...Array.from({ length: components }, (_, i) => [i + 1, 0x11, 0]).flat()]);
const APP0 = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const DHT = segment(0xc4, [0, ...new Array(16).fill(0)]);
// A scan whose data holds stuffed bytes, restarts and fill bytes.
const SCAN = [...segment(0xda, [3, 1, 0, 2, 0, 3, 0, 0, 63, 0]), 0x12, 0xff, 0x00, 0xc0, 0x08, 0xff, 0xd0, 0x34, 0xff, 0xff, 0xd7, 0x56];
const jpeg = (...parts: number[][]) => new Uint8Array([...SOI, ...parts.flat()]);
const whole = (width: number, height: number) => jpeg(APP0, frame(width, height), DHT, SCAN, EOI);

describe('jpegDimensions: the size a JPEG declares', () => {
  it('real files: baseline, grey, progressive with restarts and a comment, with Exif', () => {
    expect(jpegDimensions(BASELINE)).toEqual({ width: 24, height: 16 });
    expect(jpegDimensions(GREY_17x9)).toEqual({ width: 17, height: 9 });
    expect(jpegDimensions(PROGRESSIVE)).toEqual({ width: 24, height: 16 });
    expect(jpegDimensions(WITH_EXIF)).toEqual({ width: 24, height: 16 });
  });

  it('every kind of frame header, and none of the three markers among them that are none', () => {
    for (const marker of [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]) {
      expect(jpegDimensions(jpeg(frame(300, 200, marker), SCAN, EOI)), marker.toString(16)).toEqual({ width: 300, height: 200 });
    }
    for (const marker of [0xc4, 0xc8, 0xcc]) {
      expect(jpegDimensions(jpeg(frame(300, 200, marker), EOI)), marker.toString(16)).toBeNull();
      expect(jpegDimensions(jpeg(frame(9999, 9999, marker), frame(300, 200), SCAN, EOI)), marker.toString(16)).toEqual({ width: 300, height: 200 });
    }
  });

  it('width and height are 16 bits, and not swapped', () => {
    expect(jpegDimensions(whole(1, 65535))).toEqual({ width: 1, height: 65535 });
    expect(jpegDimensions(whole(0x0102, 0x0304))).toEqual({ width: 0x0102, height: 0x0304 });
  });

  it('fill bytes before a marker, and bytes after the end, change nothing', () => {
    expect(jpegDimensions(jpeg([0xff, 0xff, 0xff], frame(30, 20), SCAN, EOI))).toEqual({ width: 30, height: 20 });
    expect(jpegDimensions(jpeg(frame(30, 20), SCAN, EOI, frame(9999, 9999), [1, 2, 3]))).toEqual({ width: 30, height: 20 });
  });

  it('a frame header in a scan\'s data, stuffed as data is, is data', () => {
    expect(jpegDimensions(jpeg(frame(30, 20), [...SCAN, 0xff, 0x00, ...frame(9999, 9999).slice(1)], EOI))).toEqual({ width: 30, height: 20 });
  });

  it('two sizes to choose from: a second frame header, a height set later, a hierarchy, a second start', () => {
    expect(jpegDimensions(jpeg(frame(30, 20), frame(30, 20), SCAN, EOI))).toBeNull();
    expect(jpegDimensions(jpeg(frame(30, 20), SCAN, frame(9999, 9999), SCAN, EOI)), 'after a scan').toBeNull();
    expect(jpegDimensions(jpeg(frame(30, 20), SCAN, segment(0xdc, [0x27, 0x0f]), EOI)), 'DNL').toBeNull();
    expect(jpegDimensions(jpeg(segment(0xde, frame(9999, 9999).slice(4)), frame(30, 20), SCAN, EOI)), 'DHP').toBeNull();
    expect(jpegDimensions(jpeg(frame(30, 20), SOI, frame(9999, 9999), SCAN, EOI)), 'SOI').toBeNull();
  });

  it('no size at all: no frame header, or one of nothing', () => {
    expect(jpegDimensions(jpeg(APP0, EOI))).toBeNull();
    expect(jpegDimensions(jpeg(APP0, SCAN, EOI)), 'a scan before any frame').toBeNull();
    expect(jpegDimensions(whole(0, 20))).toBeNull();
    expect(jpegDimensions(whole(30, 0)), 'a height left to a later marker').toBeNull();
  });

  it('what isn\'t a JPEG, or doesn\'t hold together', () => {
    for (const bytes of [[], [0xff], SOI, [0xff, 0xd8, 0x00], [0x89, 0x50, 0x4e, 0x47]]) {
      expect(jpegDimensions(new Uint8Array(bytes)), JSON.stringify(bytes)).toBeNull();
    }
    expect(jpegDimensions(jpeg([0x00, 0x01], frame(30, 20))), 'no marker where one must be').toBeNull();
    expect(jpegDimensions(jpeg([0xff, 0x00], frame(30, 20))), 'data outside a scan').toBeNull();
    expect(jpegDimensions(jpeg([0xff, 0xe0, 0x00, 0x01], frame(30, 20))), 'a length under 2').toBeNull();
    expect(jpegDimensions(jpeg([0xff, 0xe0, 0xff, 0xff], frame(30, 20))), 'a segment past the end').toBeNull();
    expect(jpegDimensions(jpeg(frame(30, 20), [0xff, 0xe0, 0xff, 0xff])), 'after the size too').toBeNull();
    expect(jpegDimensions(jpeg([0xff, 0xc0, 0x00, 0x07, 8, 0, 20, 0, 30])), 'a short frame header').toBeNull();
    expect(jpegDimensions(jpeg(frame(30, 20, 0xc0, 0), SCAN, EOI)), 'no components').toBeNull();
    // As many components as its length holds, or none of it counts.
    const wrong = frame(30, 20);
    wrong[9] = 4;
    expect(jpegDimensions(jpeg(wrong, SCAN, EOI))).toBeNull();
  });

  it('cut anywhere, it answers (the size, once it has been read, or null) and never throws or hangs', () => {
    for (const file of [BASELINE, PROGRESSIVE, whole(30, 20)]) {
      const at = jpegDimensions(file)!;
      for (let length = 0; length <= file.length; length++) {
        const size = jpegDimensions(file.slice(0, length));
        if (size !== null) expect(size).toEqual(at);
      }
    }
  });
});

describe('isReceivablePicture: what may be decoded of what a member shares', () => {
  it('a JPEG of at most 1024 each way and 131072 bytes', () => {
    expect([MAX_RECEIVED_SIDE, MAX_RECEIVED_BYTES]).toEqual([1024, 131072]);
    expect(isReceivablePicture(BASELINE)).toBe(true);
    expect(isReceivablePicture(PROGRESSIVE)).toBe(true);
    expect(isReceivablePicture(whole(1024, 1024))).toBe(true);
    expect(isReceivablePicture(whole(1025, 512))).toBe(false);
    expect(isReceivablePicture(whole(512, 1025))).toBe(false);
    expect(isReceivablePicture(whole(65535, 65535)), 'a small file that decodes to 16 GB').toBe(false);
  });

  it('counted whole: bytes after the picture\'s end count too', () => {
    const padded = (length: number) => {
      const out = new Uint8Array(length);
      out.set(whole(512, 512));
      return out;
    };
    expect(isReceivablePicture(padded(131072))).toBe(true);
    expect(isReceivablePicture(padded(131073))).toBe(false);
  });

  it('no other kind of picture, whatever it is called', () => {
    const text = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
    for (const bytes of [
      text('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'),
      text('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x02\x00\x00\x00\x02\x00'),
      text('GIF89a\x10\x00\x10\x00'),
      text('RIFF\x00\x00\x00\x00WEBPVP8 '),
      text('\x00\x00\x00\x18ftypavif'),
      new Uint8Array(0),
    ]) expect(isReceivablePicture(bytes)).toBe(false);
  });
});

describe('isSavedPicture: what this app saves', () => {
  it('a JPEG, exactly 512 by 512, at most 96 KB', () => {
    expect([PICTURE_SIDE, MAX_PICTURE_BYTES]).toEqual([512, 98304]);
    expect(isSavedPicture(whole(512, 512))).toBe(true);
    expect(isSavedPicture(whole(512, 511))).toBe(false);
    expect(isSavedPicture(whole(511, 512))).toBe(false);
    expect(isSavedPicture(whole(1024, 1024))).toBe(false);
    const padded = new Uint8Array(98305);
    padded.set(whole(512, 512));
    expect(isSavedPicture(padded)).toBe(false);
    expect(isSavedPicture(padded.slice(0, 98304))).toBe(true);
  });

  it('what a browser writes that can\'t write a JPEG is none', () => {
    expect(isSavedPicture(new Uint8Array(Buffer.from('\x89PNG\r\n\x1a\n', 'latin1')))).toBe(false);
  });

  it('every saved picture is one others receive', () => {
    expect(isReceivablePicture(whole(512, 512))).toBe(true);
    expect(MAX_PICTURE_BYTES).toBeLessThan(MAX_RECEIVED_BYTES);
  });
});

describe('isJpeg', () => {
  it('reads the first three bytes and nothing else', () => {
    expect(isJpeg(new Uint8Array([0xff, 0xd8, 0xff]))).toBe(true);
    expect(isJpeg(new Uint8Array([0xff, 0xd8]))).toBe(false);
    expect(isJpeg(new Uint8Array([0xff, 0xd8, 0xfe, 0xff]))).toBe(false);
  });
});
