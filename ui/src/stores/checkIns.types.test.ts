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
import { resolve } from 'path';
import en from '../lib/i18n/locales/en.json';
import { SERVER_CHECK_IN_TYPES } from '../lib/i18n/serverCheckInTypes.fixture';
import { readCode } from '../lib/readCode.fixture';

/**
 * "Checking In" is a plain check-in (`general`), as iOS sends it, never
 * `emergency_ok`: that is the answer to someone asking whether you are OK,
 * and the circle would read "…confirmed they are OK." No web screen offers
 * the list today; this pins it for whenever one does. The type domain is the
 * server's list, not this client's union.
 */
const source = readCode(resolve(__dirname, 'checkIns.ts'));

describe('the web\'s check-in choices', () => {
  const list = source.slice(source.indexOf('export const CHECK_IN_TYPES'), source.indexOf('];', source.indexOf('export const CHECK_IN_TYPES')));
  const entries = [...list.matchAll(/\{ id: '([a-z_]+)', label: '([^']+)'/g)].map((m) => ({ id: m[1], label: m[2] }));

  it('"Checking In" is general, never emergency_ok', () => {
    expect(entries.find((e) => e.label === 'Checking In')?.id).toBe('general');
    expect(entries.map((e) => e.id)).not.toContain('emergency_ok');
  });

  it('every choice is a type the server takes', () => {
    const valid: readonly string[] = SERVER_CHECK_IN_TYPES;
    expect(valid).toContain('general');
    for (const e of entries) expect(valid, e.id).toContain(e.id);
  });

  it('the label for emergency_ok answers "are you OK?": "I\'m OK", not "Checking In", which is general\'s', () => {
    expect(en.checkIns.type_emergency_ok).toBe("I'm OK");
    expect(en.checkIns.type_general).not.toBe(en.checkIns.type_emergency_ok);
  });
});
