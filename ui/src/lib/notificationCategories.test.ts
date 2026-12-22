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
import {
  NOTIFICATION_CATEGORIES,
  lockedNote,
  emailLockedNote,
  isLocked,
  categoryLabel,
  pushRowLabel,
  writableKeys,
  buildPreferencesUpdate,
} from './notificationCategories';
import { translate, type Translate } from './i18n/translate';
import { readCode } from './readCode.fixture';

/**
 * The emergency category has no switch.
 *
 * `sos_push` governs nothing: the emergency family is `Undeniable` in the
 * server's gate, checked before the preferences are even loaded. With a live
 * switch, a worried user could turn it off, believe they had, and keep receiving
 * the alerts.
 *
 * Both wrong answers are covered: the switch coming back, and the row being
 * deleted instead of locked. A silent gap invites somebody to "restore" the
 * switch by making emergencies deniable, which the lock is there to prevent.
 */
describe('notification categories', () => {
  const emergency = () =>
    NOTIFICATION_CATEGORIES.find((c) => c.label === 'Circle notifications')!;

  it('still shows the emergency category rather than dropping the row', () => {
    expect(emergency()).toBeDefined();
  });

  it('gives the emergency category no server key to write, on either channel', () => {
    expect(emergency().pushKey).toBeNull();
    expect(emergency().emailKey).toBeNull();
    expect(isLocked(emergency())).toBe(true);
  });

  it('says on the row itself that it cannot be changed', () => {
    expect(pushRowLabel(emergency())).toBe('Circle notifications: always on');
    // …and the label of a real preference is left alone.
    expect(pushRowLabel({
      label: 'Check-ins', labelKey: 'notificationPrefs.category_checkIns', pushKey: 'check_in_push', emailKey: null,
      soundKind: 'check_in',
    }))
      .toBe('Check-ins');
  });

  it('explains why, rather than leaving the lock unexplained', () => {
    expect(lockedNote()).toMatch(/can't be turned off/i);
    expect(lockedNote()).toMatch(/quiet hours/i);
  });

  // The e-mail column's lock is not the push note: the server e-mails every
  // member with an address, whatever these switches say (track-android's
  // EMAIL_LOCKED_NOTE).
  it('gives the e-mail lock its own reason', () => {
    expect(emailLockedNote()).not.toBe(lockedNote());
    expect(emailLockedNote()).toMatch(/emailed/i);
    expect(emailLockedNote()).toMatch(/whatever is set here/i);
  });

  // The product's name for this is "notify my circle". "SOS" survives only as
  // the server's column name, which is a wire detail.
  it('never says SOS anywhere the user reads', () => {
    for (const c of NOTIFICATION_CATEGORIES) {
      expect(c.label).not.toMatch(/sos/i);
    }
    expect(lockedNote()).not.toMatch(/sos/i);
    expect(emailLockedNote()).not.toMatch(/sos/i);
  });

  // track-android's BANNED_COPY, word for word, over every English line here.
  it("never uses Android's banned words in English", () => {
    const BANNED_COPY = ['SOS', 'emergency', '911', 'rescue', 'first responder', 'gets through'];
    const lines = [lockedNote(), emailLockedNote(), ...NOTIFICATION_CATEGORIES.flatMap((c) => [categoryLabel(c), pushRowLabel(c)])];
    for (const line of lines) {
      for (const banned of BANNED_COPY) expect(line.toLowerCase(), line).not.toContain(banned.toLowerCase());
    }
  });

  // Never "SOS" or "emergency", in any language, and the note promises delivery,
  // not rescue (track-android's LOCKED_NOTE, noSafetyClaims).
  it('never says emergency or rescue either, in English or any translation', () => {
    const WORD: Record<string, RegExp> = {
      en: /\bsos\b|emergenc|rescue/i, de: /\bsos\b|notfall|rettung/i, es: /\bsos\b|emergencia|rescate/i,
      fr: /\bsos\b|urgence|secours|sauvetage/i, ja: /SOS|緊急|救助/, ko: /SOS|긴급|구조/,
      pt: /\bsos\b|emergência|resgate|socorro/i, zh: /SOS|紧急|救援|救助/,
    };
    expect(lockedNote()).not.toMatch(/needs help|gets through/i);
    for (const [lang, word] of Object.entries(WORD)) {
      const t: Translate = (key, params) => translate(lang, key, params);
      const words = [lockedNote(t), emailLockedNote(t), ...NOTIFICATION_CATEGORIES.flatMap((c) => [categoryLabel(c, t), pushRowLabel(c, t)])];
      for (const w of words) expect(w, lang).not.toMatch(word);
    }
  });

  // The rows only a Vermont minor sees name their kinds too: the circle
  // notification by the category's name, and none says SOS in any language.
  it("names the Vermont minor's kinds without SOS, in every language", () => {
    const modal = readCode(join(__dirname, '..', 'components', 'NotificationPreferencesModal.tsx'));
    const block = modal.slice(modal.indexOf('const KIND_LABEL_KEYS'), modal.indexOf('};', modal.indexOf('const KIND_LABEL_KEYS')));
    expect(block).toContain("sos: 'notificationPrefs.category_circleNotifications',");
    const keys = [...block.matchAll(/'(notificationPrefs\.[A-Za-z_]+)'/g)].map((m) => m[1]);
    expect(keys.length).toBe(9);
    const WORD: Record<string, RegExp> = { en: /\bsos\b/i, de: /\bsos\b/i, es: /\bsos\b/i, fr: /\bsos\b/i, ja: /SOS/, ko: /SOS/, pt: /\bsos\b/i, zh: /SOS/ };
    for (const [lang, word] of Object.entries(WORD)) {
      for (const key of keys) {
        const label = translate(lang, key);
        expect(label, `${lang} ${key}`).not.toBe(key);
        expect(label, `${lang} ${key}`).not.toMatch(word);
      }
    }
  });

  // "Asks for attention" is the feature's own phrase in each language: the
  // words its sos.noActiveAlerts uses ("Nobody has asked for attention"). Not
  // need, help or alarm, the drift Android's banned list stops.
  it("says each language's own phrase for asking for attention", () => {
    const PHRASE: Record<string, string> = {
      en: 'asks for attention', de: 'um Aufmerksamkeit', es: 'pide atención', fr: 'prenne de ses nouvelles',
      ja: '様子の確認', ko: '안부 확인', pt: 'pede atenção', zh: '请求关注',
    };
    for (const [lang, phrase] of Object.entries(PHRASE)) {
      const t: Translate = (key, params) => translate(lang, key, params);
      expect(lockedNote(t), lang).toContain(phrase);
      expect(emailLockedNote(t), lang).toContain(phrase);
    }
  });

  it('leaves every other category a real, writable preference', () => {
    for (const c of NOTIFICATION_CATEGORIES) {
      if (c.label === 'Circle notifications') continue;
      expect(c.pushKey, `${c.label} should be a preference`).toBeTruthy();
    }
  });
});

describe('the preferences PUT body', () => {
  const loaded = {
    push_enabled: true,
    email_enabled: false,
    circle_invite_push: true,
    circle_invite_email: null,
    member_joined_push: null,
    member_joined_email: null,
    place_alert_push: true,
    place_alert_email: null,
    safety_alert_push: null,
    safety_alert_email: null,
    sos_push: true,
    sos_email: true,
    destination_push: false,
    check_in_push: null,
  };

  // Writing `sos_push: false` would record a belief the server ignores, and so
  // would echoing the stored value back: the field being absent is what says
  // "this is not mine to set", and the server's COALESCE keeps its own.
  it('omits the emergency columns entirely', () => {
    const body = buildPreferencesUpdate(loaded);
    expect('sos_push' in body).toBe(false);
    expect('sos_email' in body).toBe(false);
  });

  it('still sends every preference the user can actually set', () => {
    const body = buildPreferencesUpdate(loaded);
    for (const key of Object.keys(loaded)) {
      if (key.startsWith('sos_') || key === 'safety_alert_email') continue;
      expect(body, `${key} must survive`).toHaveProperty(key);
    }
    // Including the ones deliberately left at "use the global default".
    expect(body.member_joined_push).toBeNull();
    expect(body.destination_push).toBe(false);
  });

  it('drops a field the server has no column for rather than passing it through', () => {
    const body = buildPreferencesUpdate({ ...loaded, sos_sms: true, made_up: 1 });
    expect('sos_sms' in body).toBe(false);
    expect('made_up' in body).toBe(false);
  });

  // Low-battery and inactivity alerts are judged on the subscriber's phone, so
  // no e-mail is ever sent for them. The column is not offered (a dash, like
  // Destinations) and never written; push stays.
  it('"Alert rules" is push-only: no e-mail switch, and safety_alert_email is never written', () => {
    const rules = NOTIFICATION_CATEGORIES.find((c) => c.label === 'Alert rules')!;
    expect(rules).toEqual({
      label: 'Alert rules', labelKey: 'notificationPrefs.category_alertRules',
      noEmailKey: 'notificationPrefs.noEmail_alertRules', pushKey: 'safety_alert_push', emailKey: null,
      soundKind: 'safety_alert',
    });
    expect(writableKeys()).not.toContain('safety_alert_email');
    expect(writableKeys()).toContain('safety_alert_push');
    const body = buildPreferencesUpdate({ ...loaded, safety_alert_email: true });
    expect('safety_alert_email' in body).toBe(false);
    expect(body.safety_alert_push).toBeNull();
  });

  it('the e-mail switches that stay: invites, member joined, place alerts', () => {
    const emailKeys = NOTIFICATION_CATEGORIES.map((c) => c.emailKey).filter(Boolean);
    expect(emailKeys).toEqual(['circle_invite_email', 'member_joined_email', 'place_alert_email']);
  });

  it('derives what is writable from the category table, not a second list', () => {
    const keys = writableKeys();
    expect(keys).toContain('check_in_push');
    expect(keys).not.toContain('sos_push');
    // A category with no email channel contributes only its push column.
    expect(keys).not.toContain('destination_email');
  });
});
