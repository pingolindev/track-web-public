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
import { readCode } from './readCode.fixture';

/**
 * A box in Notification Preferences shows the global setting until it is changed,
 * and a change is saved as that kind's own setting, so an unticked box means
 * "off" (or "inherit, global is off"), and no hint may say that leaving it
 * unticked uses the global default. Each box needs an accessible name, because
 * the row's label is a separate element. The dialog is Solid with no DOM in these
 * tests, so this pins its source.
 */

const dialog = readCode(join(__dirname, '..', 'components', 'NotificationPreferencesModal.tsx'));
// The dialog's words live in the locale files (notificationPrefs.*); the English is pinned there.
const en = (JSON.parse(readCode(join(__dirname, 'i18n', 'locales', 'en.json'))) as {
  notificationPrefs: Record<string, string>;
}).notificationPrefs;

describe('Notification Preferences', () => {
  it('says what the boxes do, not "leave unchecked to use the global default"', () => {
    expect(`${dialog} ${Object.values(en).join(' ')}`).not.toContain('Leave unchecked to use the global default.');
    expect(dialog).toContain("<InfoPopover");
    expect(dialog).toContain("t('notificationPrefs.perCategoryHint')");
    expect(en.perCategoryHint).toBe('Each kind follows the setting above until you change it here.');
    // What the sentence describes: a box shows the global value until set, and a change writes the kind's own value.
    expect(dialog).toContain('return val !== null && val !== undefined ? val as boolean : p.push_enabled;');
    expect(dialog).toContain('onChange={(e) => updatePref(cat.pushKey as keyof Preferences, e.currentTarget.checked)} />');
  });

  it('a failed load says so, with Try again, instead of "Loading..." for good', () => {
    const load = dialog.slice(dialog.indexOf('const loadPreferences = async () => {'), dialog.indexOf('const savePreferences = async () => {'));
    expect(load).toMatch(/if \(isApiSuccess\(response\)\) \{\s*setPrefs\(response\.data\);\s*\} else \{\s*setLoadFailed\(true\);/);
    expect(load).toMatch(/catch \(e\) \{\s*setLoadFailed\(true\);/);
    expect(load).toContain('setLoadFailed(false);');
    expect(dialog).toContain('when={!loading() && loadFailed()}');
    expect(dialog).toContain("<button class=\"btn btn-secondary btn-xs\" onClick={() => void loadPreferences()}>{t('notificationPrefs.tryAgain')}</button>");
    expect(en.tryAgain).toBe('Try again');
  });

  it('every box has a name: its kind and its column', () => {
    expect(dialog).toContain("aria-label={t('notificationPrefs.pushFor', { label: categoryLabel(cat, t) })}");
    expect(dialog).toContain("aria-label={t('notificationPrefs.emailFor', { label: categoryLabel(cat, t) })}");
    expect(en.pushFor).toBe('{label}: Push');
    expect(en.emailFor).toBe('{label}: Email');
    expect(dialog.match(/<input type="checkbox" checked=\{resolved(?:Push|Email)\(/g)?.length).toBe(2);
  });

  // The e-mail column's lock gives the e-mail reason, not the push note, and
  // both reasons live in the info disclosure beside the grid's title
  // (track-android's LOCKED_NOTE and EMAIL_LOCKED_NOTE). A lock is an image
  // with a name: a screen reader ignores aria-label on a bare <span>.
  it("each lock says its own column's reason", () => {
    const pushLock = '<span class="category-locked" role="img" aria-label={lockedNote(t)}>&#128274;</span>';
    const emailLock = '<span class="category-locked" role="img" aria-label={emailLockedNote(t)}>&#128274;</span>';
    expect(dialog.split(pushLock).length - 1).toBe(1);
    expect(dialog.split(emailLock).length - 1).toBe(1);
    expect(dialog).not.toContain('<span class="category-locked" title=');
    expect(dialog).toContain('lockedNote(t),');
    expect(dialog).toContain('emailLockedNote(t),');
    expect(dialog).toContain("ariaLabel={t('common.aboutTopic', { topic: t('notificationPrefs.perCategoryTitle') })}");
    expect(en.emailLockedNote).toBe('When someone in your circle asks for attention, you are always emailed too, whatever is set here.');
  });
});
