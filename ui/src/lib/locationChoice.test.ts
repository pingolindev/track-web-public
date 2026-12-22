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
import { peopleToAsk } from './locationChoice';
import { sharingStatusFromRoster } from './memberSharing';

/** The sheet after a minor's own join. */
describe('peopleToAsk', () => {
  const person = (id: string, row: Record<string, unknown>) => ({ id, name: id, sharing: sharingStatusFromRoster(row) });
  const people = [
    person('inviter', {}),
    person('aunt', { your_location_hidden: true }),
    person('cousin', { your_location_hidden: true }),
  ];

  it('asks about the people the minor has not shared with, not the one who invited them', () => {
    expect(peopleToAsk(people, new Set()).map((p) => p.id)).toEqual(['aunt', 'cousin']);
  });

  it('drops each one answered in the sheet', () => {
    expect(peopleToAsk(people, new Set(['aunt'])).map((p) => p.id)).toEqual(['cousin']);
    expect(peopleToAsk(people, new Set(['aunt', 'cousin']))).toEqual([]);
  });
});
