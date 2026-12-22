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
import { translate, type Translate } from './i18n/translate';
import { inviteSentText } from './inviteSentText';
import { readCode } from './readCode.fixture';

/**
 * An invitee with an account gets an e-mail only if they asked for invitation
 * e-mails, so "Invite sent to <address>" would send people to a mailbox with
 * nothing in it.
 */

const tIn = (locale: string): Translate => (key, params) => translate(locale, key, params);
const t = tIn('en');

describe('the invite dialog says how the invitation went', () => {
  it('an account: sent to their Pingolin Track account; no e-mail claimed, and nothing a block would make untrue', () => {
    const line = inviteSentText(t, 'notified', 'ana@example.com');
    expect(line).toBe("Invitation sent to ana@example.com's Pingolin Track account.");
    expect(line.toLowerCase()).not.toContain('email');
    // An invitee who blocked the inviter is told nothing (routes/circles.rs
    // invitee_may_be_told) while the server still answers "notified", to keep
    // the block private. "They'll see it" would be untrue then.
    for (const [locale, dict] of Object.entries({ en, de, es, fr, ja, ko, pt, zh })) {
      expect((dict as { circles: Record<string, string> }).circles.inviteSentInApp, locale).not.toMatch(/see it|will see|verá|verra|sehen|vê|表示されます|확인할 수|看到/);
    }
  });
  it('an address with no account: e-mailed', () => {
    expect(inviteSentText(t, 'emailed_no_account', 'ana@example.com')).toBe('Invitation emailed to ana@example.com.');
  });
  it('anything else, or nothing (an older server): the line it had', () => {
    expect(inviteSentText(t, undefined, 'ana@example.com')).toBe('Invite sent to ana@example.com');
    expect(inviteSentText(t, 'emailed_lookup_failed', 'ana@example.com')).toBe('Invite sent to ana@example.com');
  });
  it('in the person\'s language, every locale with {email}', () => {
    expect(inviteSentText(tIn('de'), 'emailed_no_account', 'ana@example.com')).toBe('Einladung per E-Mail an ana@example.com gesendet.');
    for (const [locale, dict] of Object.entries({ en, de, es, fr, ja, ko, pt, zh })) {
      const c = (dict as { circles: Record<string, string> }).circles;
      for (const key of ['inviteSentInApp', 'inviteEmailedTo']) {
        expect(typeof c[key], `${locale} circles.${key}`).toBe('string');
        expect(c[key], `${locale} circles.${key}`).toContain('{email}');
      }
    }
  });
  it('the dialog keeps the server\'s answer and words it (source)', () => {
    const dialog = readCode(join(__dirname, '..', 'components', 'InviteModal.tsx'));
    expect(dialog).toContain('setResult({ success: true, sentTo: emailValue, warning: inviteResult.warning, delivery: inviteResult.delivery });');
    expect(dialog).toContain("<p>{inviteSentText(t, result()?.delivery, result()?.sentTo || '')}</p>");
    expect(dialog).not.toContain("<p>{t('circles.inviteSentTo', { email: result()?.sentTo || '' })}</p>");
  });
});
