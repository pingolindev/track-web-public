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
import en from './i18n/locales/en.json';
import { readCode } from './readCode.fixture';

/**
 * "{name}'s destination" cannot be a name with a suffix glued on: de, es, fr
 * and pt put the name elsewhere ("Alices Ziel", "le trajet d'Alice"). One key
 * with the name in it, at both places that label a member's destination.
 */

const read = (p: string) => readCode(join(__dirname, '..', p));

describe('a member\'s destination is one sentence with the name in it', () => {
  it('the key takes the name', () => {
    expect(en.destinations.namedDestination).toBe("{name}'s destination");
    expect('possessiveDestination' in en.destinations).toBe(false);
  });

  it('the destinations dialog and the map\'s popup use it, and nothing glues a suffix any more', () => {
    expect(read('components/DestinationModal.tsx')).toContain("? t('destinations.namedDestination', { name })");
    expect(read('pages/MapView.tsx')).toContain("? t('destinations.namedDestination', { name: creatorName })");
    for (const f of ['components/DestinationModal.tsx', 'pages/MapView.tsx']) expect(read(f), f).not.toContain('possessiveDestination');
  });
});
