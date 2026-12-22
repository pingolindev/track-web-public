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

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { GeocodingResult, GeocodingWorkerRequest } from './types';
import { parseDirectory } from './compact';

// The worker builds a tile's database from a compact cell (compact.ts) and searches it as it searches a file.

// The worker names its wasm by the bundler's URL, which node cannot read.
vi.mock('@sqlite.org/sqlite-wasm', async (original) => {
  const { default: init } = await original<typeof import('@sqlite.org/sqlite-wasm')>();
  return { default: () => init() };
});
const sent: { type: string; requestId?: string; results?: GeocodingResult[]; result?: GeocodingResult | null; message?: string }[] = [];
const page = { onmessage: null as null | ((e: { data: GeocodingWorkerRequest }) => void), postMessage: (m: (typeof sent)[number]) => { sent.push(m); } };
vi.stubGlobal('self', page);

let asked = 0;
async function ask(message: GeocodingWorkerRequest, transfer = false) {
  const requestId = `r${++asked}`;
  page.onmessage!({ data: { ...message, requestId } as GeocodingWorkerRequest });
  await vi.waitFor(() => expect(sent.some((m) => m.requestId === requestId)).toBe(true));
  void transfer;
  return sent.find((m) => m.requestId === requestId)!;
}

const AREAS = new Uint8Array(readFileSync(join(__dirname, '__fixtures__', 'compact-sample-areas.bin')));
const frame = (cell: string) => {
  const e = parseDirectory(AREAS).find((x) => x.cell === cell)!;
  return AREAS.slice(e.offset, e.offset + e.length).buffer as ArrayBuffer;
};

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await import('./worker');
  await ask({ type: 'initAbsurdSql' } as GeocodingWorkerRequest);
});

describe('a tile built from its compact cell', () => {
  it('is written, and searched as a file is', async () => {
    expect((await ask({ type: 'writeTile', tileId: '9q9y', data: frame('9q9y'), format: 'compact' })).type).toBe('tileWritten');
    const found = await ask({ type: 'forwardTile', query: '1220 canal', limit: 5, tileIds: ['9q9y'] });
    expect(found.results?.[0]?.text).toContain('1220 Canal Drive');
    const near = await ask({ type: 'reverseTile', lat: 37.74171, lng: -121.12444, tileId: '9q9y' });
    expect(near.result?.text).toContain('1220 Canal Drive');
  });

  it('a damaged frame is an error, not a tile', async () => {
    const bad = new Uint8Array(frame('9q9yb'));
    bad[bad.length - 6] ^= 0xff;
    const reply = await ask({ type: 'writeTile', tileId: '9q9yb', data: bad.buffer as ArrayBuffer, format: 'compact' });
    expect(reply.type).toBe('error');
  });
});
