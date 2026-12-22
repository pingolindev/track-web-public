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
import { readCode } from '../lib/readCode.fixture';

/**
 * The bell looks its short rows up again once the circle list has been read (keys
 * imported, circle names noted). The rule is the store's nameAgain
 * (stores/notifications.named.test.ts); this pins when it runs.
 */

const page = readCode(join(__dirname, 'MapView.tsx'));
const flat = (s: string) => s.replace(/\s+/g, ' ');
const start = page.indexOf('const fetchCircles = async () => {');
const fetchCircles = flat(page.slice(start, page.indexOf('const fetchMembers = async', start)));

describe('the bell names its short rows once the circle list is read', () => {
  it('after the circle names are noted, from the list just read', () => {
    const noted = fetchCircles.indexOf("for (const c of mapped) if (!c.locked && c.name !== t('circles.nameUnavailable')) noteCircleName(c.id, c.name);");
    const again = fetchCircles.indexOf('void notificationsStore.nameAgain();');
    expect(noted).toBeGreaterThan(-1);
    expect(again).toBeGreaterThan(noted);
    // After the keys: fetchCircles imports them first thing.
    expect(fetchCircles.indexOf('await fetchCircleKeys();')).toBeLessThan(again);
  });
});
