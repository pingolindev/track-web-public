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
import { join } from 'node:path';
import { appWords, setAppWords } from '../lib/i18n/appWords';
import { translate } from '../lib/i18n/translate';
import { readCode } from '../lib/readCode.fixture';

/**
 * The lines the stores word themselves (the refused live answer,
 * pending.notOwnerOrAdmin / memberLeft / notDone; the sync error; the
 * invitation to someone who left the circle; "too many waiting changes") go
 * through lib/i18n/appWords, which App.tsx installs with the reader's language.
 * The stores can't import translateNow: it brings the theme store's `document`
 * access into every test that loads them. This reads the source, like
 * automaticNotAsked.test.ts, so that no line is pinned to English with
 * `translate('en', …)`.
 */

const read = (p: string) => readCode(join(__dirname, '..', p));
const circles = read('stores/circles.ts');
const pending = read('stores/pendingChanges.ts');

afterEach(() => setAppWords(null));

describe('the stores word their lines in the reader\'s language', () => {
  it('no line pinned to English in either store', () => {
    for (const [name, src] of [['circles', circles], ['pendingChanges', pending]] as const) {
      expect(src, name).not.toContain("translate('en'");
      expect(src, name).toContain("import { appWords } from '../lib/i18n/appWords';");
    }
  });

  it('the refused live answer, the sync error and the invitation to someone who left', () => {
    expect(circles).toContain("const subject = appWords(`pending.what.${what}`, { name });");
    expect(circles).toContain("if (refused === 'notOwnerOrAdmin') return appWords('pending.notOwnerOrAdmin', { what: subject, circle });");
    expect(circles).toContain("if (refused === 'memberLeft') return appWords('pending.memberLeft', { what: subject, name, circle });");
    expect(circles).toContain("return appWords('pending.notDone', { what: subject });");
    expect(circles).toContain("export const syncErrorText = (): string => appWords('sync.error');");
    expect(circles).toContain('error: renderLine(appWords, lines.memberLeft(');
  });

  it('"too many waiting changes", the circle unnamed included', () => {
    expect(pending).toContain("return appWords('pending.tooMany', { circle: knownCircleName(circleId) ?? appWords('circles.thisCircle') });");
  });

  it('a removal the server refused without words: the app\'s line, not "Eject-and-rotate failed"', () => {
    expect(circles).not.toContain('Eject-and-rotate failed');
    expect(circles).toContain("throw new Error(response.error || appWords('circles.removeFailed'));");
  });

  it('installed with a language, these keys speak it', () => {
    setAppWords((key, params) => translate('de', key, params));
    for (const key of ['sync.error', 'circles.removeFailed', 'circles.thisCircle', 'pending.notDone']) {
      expect(appWords(key, { what: 'x' }), key).not.toBe(translate('en', key, { what: 'x' }));
    }
  });
});
