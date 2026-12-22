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
import { inviteRefusalText } from './inviteRefusalText';
import { readCode } from './readCode.fixture';

/**
 * The invite dialog words the invite route's coded refusals in the browser's
 * language, not in the server's English.
 */

const names = { email: 'ana@example.com', circle: 'Family' };
const tIn = (locale: string): Translate => (key, params) => translate(locale, key, params);

describe('the invite dialog\'s words for the invite route\'s coded refusals', () => {
  it('in English: the limit line, and the waiting lines\' "already" words', () => {
    const t = tIn('en');
    expect(inviteRefusalText(t, 'invite_limit_reached', names)).toBe('Too many invitations in the last 24 hours. Try again later.');
    expect(inviteRefusalText(t, 'invite_already_exists', names)).toBe('ana@example.com already has an invitation to Family.');
    expect(inviteRefusalText(t, 'circle_already_member', names)).toBe('ana@example.com is already in Family.');
  });

  it('in the browser\'s language', () => {
    const t = tIn('de');
    expect(inviteRefusalText(t, 'invite_limit_reached', names)).toBe('Zu viele Einladungen in den letzten 24 Stunden. Versuche es später noch einmal.');
    expect(inviteRefusalText(t, 'invite_already_exists', names)).toBe('ana@example.com hat bereits eine Einladung zu Family.');
    expect(inviteRefusalText(t, 'circle_already_member', names)).toBe('ana@example.com ist bereits in Family.');
  });

  it('a refused statement, or an account that changed meanwhile, in the app\'s words, not the server\'s key talk', () => {
    expect(inviteRefusalText(tIn('en'), 'invite_invalid_statement', names)).toBe("ana@example.com's invitation wasn't done.");
    expect(inviteRefusalText(tIn('en'), 'invite_lookup_changed', names)).toBe("ana@example.com's invitation wasn't done.");
    expect(inviteRefusalText(tIn('de'), 'invite_invalid_statement', names)).toBe('Die Einladung für ana@example.com wurde nicht ausgeführt.');
    // French without a gender to agree with: "L'invitation … n'a pas été effectué" would not agree.
    expect(inviteRefusalText(tIn('fr'), 'invite_invalid_statement', names)).toBe("L'invitation de ana@example.com n'a pas abouti.");
  });

  it('a changed account is looked up and signed again once, with the same confirmation, before that line shows (source; the behaviour in pendingKinds.circles.test.ts)', () => {
    const dialog = readCode(join(__dirname, '..', 'components', 'InviteModal.tsx'));
    expect(dialog).toContain('const inviteResult = await inviteWithOneRelookup(');
    expect(dialog).toMatch(/\(confirmed\?: InviteeConfirmation\) => circlesStore\.createInvite\([\s\S]*?\),\n      confirmed,\n    \);/);
    expect(dialog).not.toContain('handleInvite(undefined');
    const question = readCode(join(__dirname, '..', 'components', 'MembershipQuestionModal.tsx'));
    // The condition too, or a fault that changed only it would go unseen.
    expect(question).toContain("const what = q().kind === 'renew'\n      ? t('pending.what.renew', { email: q().email ?? q().name })");
  });

  it('any other refusal, or none: null, so the dialog shows what it has', () => {
    const t = tIn('en');
    for (const code of [undefined, 'rate_limit_exceeded', 'validation_invalid_email', 'request_already_done', 'subscription_limit']) {
      expect(inviteRefusalText(t, code, names), String(code)).toBeNull();
    }
  });

  it('both limit lines, in all eight locales, name no day: the windows slide', () => {
    const calendar = /today|tomorrow|heute|morgen|\bhoy\b|mañana|aujourd|demain|hoje|amanhã|今日|明日|오늘|내일|今天|明天/i;
    const lookup = (dict: unknown, key: string): unknown =>
      key.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), dict);
    for (const [locale, dict] of Object.entries({ en, de, es, fr, ja, ko, pt, zh })) {
      for (const key of ['circles.inviteLimitReached', 'pending.inviteLimitReached']) {
        const v = lookup(dict, key);
        expect(typeof v, `${locale} ${key}`).toBe('string');
        expect(v as string, `${locale} ${key}`).toContain('24');
        expect(calendar.test(v as string), `${locale} ${key}: ${String(v)}`).toBe(false);
      }
    }
  });
});
