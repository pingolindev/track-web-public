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
import { resolve } from 'path';
import { readCode } from './readCode.fixture';

/**
 * The trust records, the refresh ledger and the circles store key and compare
 * ids by their canonical form (lib/canonicalId: idKey, sameId), never by a
 * lower-cased raw spelling, which splits one account or circle in two. What is
 * still lower-cased in them is a public key's hex, never an id; the non-UUID
 * fallbacks (older keys, the `${kind}:${uid}` question keys) are lower-cased
 * inside idKey alone.
 */

const SRC = resolve(__dirname, '..');
const FILES = ['lib/deliveryApprovals.ts', 'lib/refreshLedger.ts', 'stores/circles.ts'];
/** A key's hex: what may still be lower-cased here. */
const HEX = /(sharingPublicKey|signingPublicKey|KeyHex|^sharing$|^signing$|PublicKeyHex\(\)|^current$)/;

/** Every expression `.toLowerCase()` is applied to: a parenthesised one whole, else the name chain before it. */
function loweredIn(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/\.toLowerCase\(\)/g)) {
    let end = m.index!;
    if (src[end - 1] === ')' && !/[\w]\($/.test(src.slice(0, end).replace(/\([^()]*\)$/, '('))) {
      // `( … ).toLowerCase()`: back to the matching parenthesis.
      let depth = 0;
      let i = end - 1;
      for (; i >= 0; i--) {
        if (src[i] === ')') depth++;
        else if (src[i] === '(') depth--;
        if (depth === 0) break;
      }
      out.push(src.slice(i, end));
      continue;
    }
    const chain = /[\w.?!\[\]()]+$/.exec(src.slice(Math.max(0, end - 120), end));
    out.push(chain ? chain[0] : src.slice(Math.max(0, end - 20), end));
  }
  return out;
}

describe('ids are keyed and compared canonically', () => {
  it.each(FILES)('%s lower-cases no id', (file) => {
    const src = readCode(resolve(SRC, file));
    const ids = loweredIn(src).filter((expr) => !HEX.test(expr));
    expect(ids).toEqual([]);
  });

  it('the trust records key by idKey, which alone lower-cases what is no UUID', () => {
    expect(readCode(resolve(SRC, 'lib/deliveryApprovals.ts'))).toContain('const norm = idKey;');
    expect(readCode(resolve(SRC, 'lib/canonicalId.ts'))).toContain(
      'export function idKey(id: string): string {\n  return canonicalIdOrNull(id) ?? String(id).trim().toLowerCase();\n}',
    );
  });
});
