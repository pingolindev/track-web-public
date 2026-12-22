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
import { translate } from './translate';
import { readCode } from '../readCode.fixture';

/**
 * Placeholders are filled in one pass: a value is never read again. Filled
 * one key after another, a member named "{circle}" would become the
 * circle's name in "Let {name} into {circle}?", and a string replacement
 * would read "$&" in a name as "the matched text".
 */

describe('translate fills each placeholder once, with the value exactly as given', () => {
  it('a value holding another placeholder stays as written', () => {
    expect(translate('en', 'circles.letInTitle', { name: '{circle}', circle: 'Family' })).toBe('Let {circle} into Family?');
    expect(translate('en', 'circles.letInTitle', { circle: '{name}', name: 'Ana' })).toBe('Let Ana into {name}?');
  });

  it('replacement patterns in a value are plain text', () => {
    expect(translate('en', 'circles.letInTitle', { name: 'a$&b', circle: "$1$`$'" })).toBe("Let a$&b into $1$`$'?");
  });

  it('numbers become text; a placeholder with no value stays; no params, no change', () => {
    expect(translate('en', 'sidebar.memberCount', { count: 3 })).toBe('3 members');
    expect(translate('en', 'circles.lateJoinerInvitedBy', { name: 'Ana' })).toBe('{inviter} invited them.');
    expect(translate('en', 'circles.letInTitle')).toBe('Let {name} into {circle}?');
  });

  it('one pass with a function replacer, no regex built from a key (source)', () => {
    const src = readCode(join(__dirname, 'translate.ts'));
    expect(src).toContain('return value.replace(/\\{(\\w+)\\}/g, (whole, k: string, offset: number, template: string) => {');
    expect(src).not.toContain('new RegExp(');
  });
});
