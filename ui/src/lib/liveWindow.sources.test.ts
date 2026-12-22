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
import { join } from 'path';
import { LIVE_WINDOW_MS } from './personalLocationHealth';
import { readCode } from './readCode.fixture';

/**
 * "Live" is 30 minutes on every client (Android LiveWindow.LIVE_WINDOW_MS, iOS
 * MemberPalette.staleThresholdMs). A still phone checks in every 15 minutes, so a
 * 15-minute window would turn a live phone grey between two check-ins. One
 * constant: every page that judges "live" reads it.
 */
const src = (p: string) => readCode(join(__dirname, '..', p));

describe('the live window', () => {
  it('is 30 minutes', () => {
    expect(LIVE_WINDOW_MS).toBe(30 * 60 * 1000);
  });

  it('is the one window the map and the locations store use', () => {
    for (const file of ['pages/MapView.tsx', 'stores/locations.ts', 'lib/personalLocationHealth.ts']) {
      expect(src(file), file).not.toMatch(/15 \* 60 \* 1000/);
    }
    expect(src('stores/locations.ts')).toContain('const LIVE_THRESHOLD_MS = LIVE_WINDOW_MS;');
    expect(src('pages/MapView.tsx')).toContain('const LIVE_THRESHOLD_MS = LIVE_WINDOW_MS;');
  });
});
