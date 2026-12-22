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

import { it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readCode } from './readCode.fixture';

it('every file the service worker names is in public/', () => {
  const root = join(__dirname, '..', '..', 'public');
  const named = [...readCode(join(root, 'sw.js')).matchAll(/['"`]\/([\w./-]+\.\w+)['"`]/g)].map((m) => m[1]);
  expect(named).toContain('favicon.png');
  expect(named.filter((f) => !existsSync(join(root, f)))).toEqual([]);
});
