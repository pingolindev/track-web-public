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
import { join } from 'node:path';
import { translate } from './i18n/translate';
import { relativeTime } from './relativeTime';
import { readCode } from './readCode.fixture';

const NOW = new Date('2026-12-09T12:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MIN = 60_000;
const tIn = (locale: string) => (key: string, params?: Record<string, string | number>) => translate(locale, key, params);

describe('relative time in the reader\'s language', () => {
  it('Spanish puts "hace" where Spanish does, and minutes are "min"', () => {
    const t = tIn('es');
    expect(relativeTime(ago(20_000), NOW, t)).toBe('Justo ahora');
    expect(relativeTime(ago(5 * MIN), NOW, t)).toBe('hace 5 min');
    expect(relativeTime(ago(3 * 60 * MIN), NOW, t)).toBe('hace 3 h');
    expect(relativeTime(ago(2 * 24 * 60 * MIN), NOW, t)).toBe('hace 2 d');
  });

  it('Japanese and German as they write it', () => {
    expect(relativeTime(ago(5 * MIN), NOW, tIn('ja'))).toBe('5分前');
    expect(relativeTime(ago(3 * 60 * MIN), NOW, tIn('de'))).toBe('vor 3 Std.'); // never "3h" or "5m", read as metres
    expect(relativeTime(ago(5 * MIN), NOW, tIn('de'))).toBe('vor 5 Min.');
    expect(relativeTime(ago(5 * MIN), NOW, tIn('pt'))).toBe('há 5 min'); // "min", not the English "m"
    expect(relativeTime(ago(3 * 60 * MIN), NOW, tIn('pt'))).toBe('há 3 h');
    expect(relativeTime(ago(5 * MIN), NOW, tIn('en'))).toBe('5m ago');
  });

  it('a week or more shows the date', () => {
    expect(relativeTime(ago(7 * 24 * 60 * MIN), NOW, tIn('es'), () => 'the date')).toBe('the date');
  });

  it('the notification centre builds no time label by hand', () => {
    const source = readCode(join(__dirname, '..', 'components', 'NotificationCenter.tsx'));
    expect(source).toContain('relativeTime(new Date(dateString), new Date(), t)');
    expect(source).not.toMatch(/t\('ago'\)|t\('justNow'\)/);
  });
});
