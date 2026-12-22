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

import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'path';
import { AccountChangedError } from './accountBinding';
import { setAppWords } from './i18n/appWords';
import { translate, type Translate } from './i18n/translate';
import { readCode } from './readCode.fixture';

/**
 * accountBinding's refusals reach a screen as apiRequest's `error`: worded in
 * the app's language when they are thrown.
 */
describe("accountBinding's refusals, in the app's language", () => {
  afterEach(() => setAppWords(null));

  it('another account signed in here', () => {
    const german: Translate = (key, params) => translate('de', key, params);
    setAppWords(german);
    expect(new AccountChangedError().message).toBe(translate('de', 'auth.otherAccountHere'));
    setAppWords(null);
    expect(new AccountChangedError().message).toBe('Another account is signed in on this browser');
  });

  it('the account signed in could not be confirmed', () => {
    const src = readCode(join(__dirname, 'accountBinding.ts'));
    expect(src).toContain("if (now === 'unknown') throw new TypeError(appWords('auth.accountNotConfirmed'));");
  });
});
