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
import de from './i18n/locales/de.json';
import es from './i18n/locales/es.json';
import fr from './i18n/locales/fr.json';
import ja from './i18n/locales/ja.json';
import ko from './i18n/locales/ko.json';
import pt from './i18n/locales/pt.json';
import zh from './i18n/locales/zh.json';
import { readCode } from './readCode.fixture';

/**
 * A display-name change that failed must not be shown as saved: the button
 * reads the answer of `saveDisplayName(name)` before it shows the new name and
 * closes the field. The settings panel is Solid with no DOM in these tests, so
 * this pins the map page's source, as other *.sources tests do.
 */

const map = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
const save = map.slice(map.indexOf('const name = displayNameDraft().trim();'), map.indexOf("{displayNameSaving() ? '...' : t('common.save')}"));

describe('the display name is shown as saved only when it was', () => {
  it('the answer decides: saved closes the field with the new name; not saved keeps it open and says so', () => {
    expect(save).toContain('const saved = await saveDisplayName(name);');
    const ok = save.slice(save.indexOf('if (saved) {'), save.indexOf('} else {'));
    expect(ok).toContain('setDisplayName(name);');
    expect(ok).toContain('setDisplayNameEditing(false);');
    const not = save.slice(save.indexOf('} else {'));
    expect(not).toContain('setDisplayNameNotSaved(true);');
    expect(not).not.toContain('setDisplayName(name);');
    expect(save).not.toMatch(/await saveDisplayName\(name\);\s*setDisplayName\(name\);/);
  });

  it('the line shows under the field, and goes with Cancel or the next try', () => {
    expect(map).toContain("<p class=\"error-text\" role=\"alert\" data-testid=\"display-name-not-saved\">{t('settings.displayNameNotSaved')}</p>");
    expect(save).toContain('setDisplayNameNotSaved(false);');
    expect(map).toMatch(/setDisplayNameEditing\(false\);\s*setDisplayNameNotSaved\(false\);/);
  });

  it('saveDisplayName answers false for a refusal or no answer', () => {
    const fn = map.slice(map.indexOf('const saveDisplayName = async (name: string): Promise<boolean> => {'), map.indexOf('const [isLeaving, '));
    expect(fn).toContain('return data.success === true;');
    expect(fn).toMatch(/catch \(err\) \{[\s\S]*return false;/);
  });

  it('in every language', () => {
    for (const [locale, dict] of Object.entries({ en, de, es, fr, ja, ko, pt, zh })) {
      expect(typeof (dict as { settings: Record<string, unknown> }).settings.displayNameNotSaved, locale).toBe('string');
    }
  });
});
