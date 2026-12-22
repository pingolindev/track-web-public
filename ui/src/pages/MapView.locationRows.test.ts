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
import { readdirSync } from 'fs';
import { resolve } from 'path';
import { readCode } from '../lib/readCode.fixture';

/**
 * The discrete refresh decodes through the store's own decoder
 * (lib/locationRows), so its rules (a row naming me dropped before it opens,
 * a history row never live) are the poll's; my own entry and marker come from
 * the personal feed alone; the member merge is canonical. Source-reading, as
 * MapView.personalSlot.test.ts.
 */

const SRC = resolve(__dirname, '..');
const read = (file: string) => readCode(resolve(SRC, file));
const map = read('pages/MapView.tsx');

/** The argument text of every call of `name` in `src`, each read to its matching ")". */
function callsOf(src: string, name: string): string[] {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const start = src.indexOf(`${name}(`, at);
    if (start === -1) return out;
    const open = start + name.length;
    let depth = 0;
    let i = open;
    for (; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')' && --depth === 0) break;
    }
    out.push(src.slice(open + 1, i));
    at = i;
  }
}

describe('location rows on the map', () => {
  it('the member refresh decodes through lib/locationRows, and a history row only carries the point before', () => {
    expect(map).toContain('const decoded = await decodeLocationRow(circleId, loc, me, fetchAndCacheSessionKey);');
    expect(map).toContain('if (!d.current) {\n              tally.history++;\n              carry(d.userId, timestamp);\n              continue;\n            }');
    expect(map).toContain('if (!locationsStore.acceptMemberLocation(circleId, d.userId, authTsMs, {');
  });

  it('the personal feed decodes as the personal slot, and only a current row is "Your Location"', () => {
    expect(map).toContain('const decoded = await decodeLocationRow(SELF_CIRCLE_ID, loc, null, fetchAndCacheSessionKey);\n              if (decoded.kind === \'row\' && !decoded.row.current) previousKey = true;\n              if (decoded.kind !== \'row\' || !decoded.row.current) continue;');
    // A row under a replaced personal key is history: it waits for the next fix, it is never "ok".
    expect(map).toContain("setPersonalLocationHealth('previous-key');\n          return;");
  });

  it('no production caller passes a circle reading to chooseSelfReading, and the circle-row fallback is gone', () => {
    expect(map).not.toContain('selfCircleReading');
    const calls = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const path = resolve(dir, e.name);
        if (e.isDirectory()) return calls(path);
        if (!/\.(ts|tsx)$/.test(e.name) || /\.test\.tsx?$/.test(e.name)) return [];
        const src = readCode(path);
        return [...src.matchAll(/chooseSelfReading\(\{([\s\S]*?)\}\)/g)].map((m) => m[1]);
      });
    const found = calls(SRC);
    expect(found.length).toBeGreaterThan(0);
    for (const args of found) expect(args).toMatch(/\bcircle: null,/);
  });

  it('my own member entry is the personal reading, never a circle row; the merge is canonical', () => {
    expect(map).toContain('const own = sameId(userId, me) ? personalLocation() : null;\n        const fresh = own ?? locationMap.get(userId);');
    expect(map).toContain('const id = canonicalIdOrNull(m.user_id || m.id);\n        return id !== null && (!membership || membership.shown.has(id));');
    expect(map).toContain('const userId = canonicalIdOrNull(m.user_id || m.id)!;');
    expect(map).not.toContain("membership.shown.has((m.user_id || m.id || '').toLowerCase())");
  });

  it('my own member entry FOLLOWS the personal feed after the rebuild', () => {
    // The rebuild above reads the feed once and the poll never carries a row
    // for me, so without this effect my row keeps that reading for ever.
    expect(map).toContain('createEffect(() => {\n    const own = personalLocation();\n    if (!own) return;\n    setMembers((prev) => followOwnReading(prev, getCurrentUserId() ?? null, own, Date.now()));\n  });');
    // Still the personal reading alone: no call hands it anything read from a
    // circle row. Each call is read to its matching ")", however it is laid
    // out: `[^)]*` would stop at the ")" of `getCurrentUserId()`, and the end
    // of the line says nothing when the arguments start on the next one.
    const forbidden = /memberLocations|locationMap|polledLocations/;
    const calls = callsOf(map, 'followOwnReading');
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).not.toMatch(forbidden);
  });

  /** The check above, checked: it has to see the regression in every layout it might be written in. */
  it('the reader of followOwnReading calls sees the third argument, on one line or on several', () => {
    const forbidden = /memberLocations|locationMap|polledLocations/;
    const oneLine = 'setMembers((prev) => followOwnReading(prev, getCurrentUserId() ?? null, locationMap.get(me), Date.now()));';
    const nextLine = 'setMembers((prev) => followOwnReading(\n  prev, getCurrentUserId() ?? null, locationMap.get(me), Date.now(),\n));';
    const nested = 'followOwnReading(prev, pick(a(b()), c), (polledLocations()), now)';
    for (const src of [oneLine, nextLine, nested]) {
      const calls = callsOf(src, 'followOwnReading');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(forbidden);
    }
    expect(callsOf(nextLine, 'followOwnReading')[0]).toContain('Date.now()');
    expect(callsOf('followOwnReading(a) + followOwnReading(b, c)', 'followOwnReading')).toEqual(['a', 'b, c']);
    expect(callsOf('import { followOwnReading } from "x";', 'followOwnReading')).toEqual([]);
  });

  /**
   * My own row is filled from my personal feed, which keeps flowing when I
   * have paused a circle or turned its real-time sharing off. "Sharing
   * location now" on it would claim what this page cannot know, so the dot
   * that says it is not drawn on my row, in the sidebar or in the privacy
   * dialog (where it would sit beside the switch that pauses sharing).
   */
  it('my own row makes no claim about what the circle receives', () => {
    const flat = (t: string) => t.replace(/\s+/g, ' ');
    const modal = read('components/PrivacySettingsModal.tsx');
    // The dot that speaks is inside the guard; what my own row gets instead is
    // an empty, hidden box of the same size, so the columns stay aligned.
    expect(flat(map)).toMatch(/<Show when=\{!sameId\(member\.id, getCurrentUserId\(\)\)\} fallback=\{<div class="status-dot" style=\{\{ visibility: 'hidden' \}\} aria-hidden="true" \/>\} > <div class=\{`status-dot \$\{isRecentlySeen\(member\.locationTimestamp\)/);
    expect(flat(modal)).toMatch(/<Show when=\{!member\.isYou\} fallback=\{<div class="status-dot" style=\{\{ visibility: 'hidden' \}\} aria-hidden="true" \/>\} > <div class=\{`status-dot \$\{member\.isLive/);
    // One status dot in each, and it is the guarded one.
    expect(map.split("t('circles.statusSharingNow')").length - 1).toBe(2);
    expect(modal.split("t('circles.statusSharingNow')").length - 1).toBe(2);
    // "Is this me?" is asked of canonical ids, as everywhere on this page.
    expect(map).toContain('isYou: sameId(m.id, getCurrentUserId()),');
    expect(map).not.toContain('isYou: m.id === getCurrentUserId(),');
  });

  it('a circle trail row naming me is never my trail', () => {
    expect(map).toContain('if (sameId(loc.user_id, getCurrentUserId()) || sameId(userId, getCurrentUserId())) continue;');
  });
});
