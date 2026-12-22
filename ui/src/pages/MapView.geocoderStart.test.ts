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
import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { readCode } from '../lib/readCode.fixture';

/**
 * The geocoder is not started when the map mounts; the search bar opening
 * warms it up, and every map search goes through
 * `geocodingStore.whenStarted` (stores/geocoding.start.test.ts), since
 * smartSearch reads the service's tile manifest directly.
 */

const src = join(__dirname, '..');
const page = readCode(join(__dirname, 'MapView.tsx'));
const placeCreate = readCode(join(src, 'components', 'PlaceCreateModal.tsx'));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

describe('the geocoder starts on first use', () => {
  it('the map does not start it when it mounts', () => {
    expect(page).not.toContain('geocodingStore.init().catch(() => {});');
    expect(page).toContain('createEffect(() => {\n    if (searchBarVisible()) void geocodingStore.init();\n  });');
    expect(page.match(/geocodingStore\.init\(/g)?.length).toBe(1);
  });

  it('the place editor, always mounted, warms it up only when it opens', () => {
    expect(placeCreate).toContain('createEffect(() => {\n    if (props.isOpen) void geocodingStore.init();\n  });');
    expect(placeCreate.match(/geocodingStore\.init\(/g)?.length).toBe(1);
  });

  it('every map search outside the geocoder waits for its start', () => {
    const callers = sources(src).filter((p) => !p.includes(join('lib', 'geocoding')));
    let searches = 0;
    for (const path of callers) {
      const text = readCode(path);
      for (const m of text.matchAll(/smartSearch\((q|query), \{/g)) {
        searches += 1;
        // The scheduler's `run` the call is in: started first.
        const run = text.lastIndexOf('run: (', m.index);
        expect(run, path).toBeGreaterThan(-1);
        const runLine = text.slice(run, text.indexOf('\n', run));
        expect(runLine, path).toContain('=> geocodingStore.whenStarted(() =>');
      }
    }
    expect(searches).toBe(2);
  });
});
