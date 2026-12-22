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
import { existsSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { readCode } from '../readCode.fixture';

/**
 * Every search and address lookup runs in the browser, and nothing of this app
 * asks the server's geocoder. The server keeps the routes for older apps.
 */

const SRC = join(__dirname, '..', '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__fixtures__' ? [] : sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('no server-side lookup', () => {
  it('no source asks the server geocoder', () => {
    const asking = sources(SRC).filter((p) => /\/api\/v1\/geocode\b|geocode\/(search|reverse|tokens|token-key)/.test(readCode(p)));
    expect(asking).toEqual([]);
  });

  it('its client and its credits are gone', () => {
    expect(existsSync(join(SRC, 'lib', 'geocoding', 'serverGeocoder.ts'))).toBe(false);
    expect(existsSync(join(SRC, 'lib', 'geocoding', 'geocodeTokens.ts'))).toBe(false);
  });

  it('Settings has no switch for it, in any language', () => {
    const page = readCode(join(SRC, 'pages', 'MapView.tsx'));
    expect(page).not.toContain('serverGeocoder');
    expect(page).not.toContain('useServerGeocoder');
    for (const name of readdirSync(join(SRC, 'lib', 'i18n', 'locales'))) {
      const words = JSON.parse(readCode(join(SRC, 'lib', 'i18n', 'locales', name)));
      expect(Object.keys(words.settings ?? {}).filter((k) => k.startsWith('serverGeocoder')), name).toEqual([]);
    }
  });
});
