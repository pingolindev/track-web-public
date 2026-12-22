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
import { distinctInitials, initialsOf } from './memberInitials';
import { readCode } from './readCode.fixture';

/**
 * "RV-web Ada", "RV-and Alex" and "RV-ios Ava" would all be "RA" by their usual
 * letters, on the map (identical pins side by side) and in the list.
 */

const ids = (names: string[]) => names.map((name, i) => ({ id: `u${i}`, name }));
const lettersOf = (names: string[]) => {
  const m = distinctInitials(ids(names));
  return names.map((_, i) => m.get(`u${i}`));
};

describe('avatar letters within a circle', () => {
  it('the usual letters: first letters of the first two words, whole characters', () => {
    expect(initialsOf('RV-web Ada')).toBe('RA');
    expect(initialsOf('ada lovelace')).toBe('AL');
    expect(initialsOf('Ada')).toBe('A');
    expect(initialsOf('  Ada   Byron  King ')).toBe('AB');
    expect(initialsOf('😀 Ann')).toBe('😀A');
    expect(initialsOf('')).toBe('');
  });

  it('one circle: three different pairs instead of three "RA"', () => {
    expect(lettersOf(['RV-web Ada', 'RV-and Alex', 'RV-ios Ava'])).toEqual(['AD', 'AL', 'AV']);
  });

  it('a family sharing a surname\'s initials', () => {
    expect(lettersOf(['Ryan Alvarez', 'Rosa Alvarez'])).toEqual(['RY', 'AL']);
  });

  it('whoever\'s letters are theirs alone keeps them, and nobody takes them', () => {
    expect(lettersOf(['Al Diaz', 'RV-x Ada', 'RV-y Ada'])).toEqual(['AD', 'RV', 'RA']);
    expect(lettersOf(['Ben Cole', 'Dan Evans'])).toEqual(['BC', 'DE']);
  });

  it('the same name twice still gets two pairs where it can', () => {
    const [a, b] = lettersOf(['Ann Lee', 'Ann Lee']);
    expect(new Set([a, b]).size).toBe(2);
  });

  it('does not depend on the list\'s order', () => {
    const one = distinctInitials([{ id: 'a', name: 'Ryan Alvarez' }, { id: 'b', name: 'Rosa Alvarez' }]);
    const two = distinctInitials([{ id: 'b', name: 'Rosa Alvarez' }, { id: 'a', name: 'Ryan Alvarez' }]);
    expect([...one.entries()].sort()).toEqual([...two.entries()].sort());
  });

  it('nothing free: the usual letters stay (the name is on hover, focus and the accessible name)', () => {
    expect(lettersOf(['A B', 'A B'])).toEqual(['AB', 'AB']);
  });

  it('the map page uses them for markers and list avatars, and shows the name on keyboard focus (source)', () => {
    const map = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
    expect(map).toContain('const memberInitials = createMemo(() => distinctInitials(members().map((m) => ({ id: m.id, name: m.name }))));');
    expect(map).toContain(': memberInitials().get(member.id) ?? getInitials(member.name);');
    expect(map).toContain('{memberInitials().get(member.id) ?? getInitials(member.name)}');
    expect(map).toContain("el.addEventListener('focus', showHover);");
    expect(map).toContain("el.addEventListener('blur', hideHover);");
  });
});
