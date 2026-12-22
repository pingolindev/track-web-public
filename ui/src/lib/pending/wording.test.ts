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
import en from '../i18n/locales/en.json';
import de from '../i18n/locales/de.json';
import es from '../i18n/locales/es.json';
import fr from '../i18n/locales/fr.json';
import ja from '../i18n/locales/ja.json';
import ko from '../i18n/locales/ko.json';
import pt from '../i18n/locales/pt.json';
import zh from '../i18n/locales/zh.json';
import { translate } from '../i18n/translate';
import { PENDING_LINE_KEYS, lines, renderLine, waitingLine } from './lines';
import { readCode } from '../readCode.fixture';

/**
 * The web's lines, with {device} = "browser", word for word, and every one
 * of them in all eight locales, with the same placeholders and no talk of
 * keys.
 */

const APPROVED: Record<string, string> = {
  'pending.waiting.invite': 'Waiting to sync. {email} will be invited as soon as this browser catches up.',
  'pending.waiting.promote': 'Waiting to sync. {name} will be made an admin as soon as this browser catches up.',
  'pending.waiting.letIn': 'Waiting to sync. {name} will be let in as soon as this browser catches up.',
  'pending.waiting.renew': "Waiting to sync. {email}'s invitation will be renewed as soon as this browser catches up.",
  // An address that couldn't be checked waits: the invitation's line, and the
  // renewal's form of the same line.
  'pending.waiting.inviteCheck': 'Waiting to sync. {email} will be invited as soon as Pingolin can check the address.',
  'pending.waiting.renewCheck': "Waiting to sync. {email}'s invitation will be renewed as soon as Pingolin can check the address.",
  'pending.waiting.destination': 'Waiting to sync. Your destination will be shared with {circle} as soon as this browser catches up.',
  'pending.waiting.destinationNamed': 'Waiting to sync. {name} will be shared with {circle} as soon as this browser catches up.',
  'pending.waiting.arrived': 'Waiting to sync. Your arrival will be sent as soon as this browser catches up.',
  'pending.waiting.sharePlace': 'Waiting to sync. {place} will be shared with {circle} as soon as this browser catches up.',
  'pending.waiting.editPlace': 'Waiting to sync. Your changes to {place} will be saved as soon as this browser catches up.',
  'pending.waiting.newAlert': 'Waiting to sync. This alert will be set up as soon as this browser catches up.',
  'pending.waiting.alertChange': 'Waiting to sync. Your changes to this alert will be saved as soon as this browser catches up.',
  'pending.tabOpen': 'It goes out while Track is open in this browser.',
  'pending.sending': 'Sending…',
  'pending.cancelling': 'Cancelling…',
  'pending.waitingForPassword': 'Waiting for your password',
  'pending.count': '{n} change(s) waiting to go out from this browser',
  'pending.tooOld': "{what} wasn't done: this browser took too long to catch up.",
  'pending.alreadyMember': '{email} is already in {circle}.',
  'pending.alreadyInvited': '{email} already has an invitation to {circle}.',
  'pending.alreadyLetIn': '{name} was already let in.',
  'pending.alreadyShared': '{place} is already shared with {circle}.',
  'pending.memberLeft': "{what} wasn't done: {name} is no longer in {circle}.",
  'pending.invitationEnded': "{email}'s invitation wasn't renewed: it was withdrawn or ran out.",
  'pending.deletedPlace': "{what} wasn't done: {place} was deleted.",
  'pending.deletedDestination': "{what} wasn't done: the destination was deleted.",
  'pending.deletedAlert': "{what} wasn't done: the alert was deleted.",
  'pending.placeChangedMeanwhile': "Your changes to {place} weren't saved: it was changed on another device in the meantime.",
  // The alert form of `placeChangedMeanwhile`.
  'pending.alertChangedMeanwhile': "Your change to this alert wasn't saved: it was changed on another device in the meantime.",
  'pending.notOwnerOrAdmin': "{what} wasn't done: you're no longer an owner or admin of {circle}.",
  'pending.limitReached': "{what} wasn't done: {circle} has reached its limit of {n} {things} on the free plan.",
  // The line for an invitation past the inviter's allowance of invitation
  // e-mails (no day named, the windows slide), with the subject in front
  // as in every line here and Android's.
  'pending.inviteLimitReached': "{what} wasn't done: too many invitations in the last 24 hours. Try again later.",
  'pending.circleGone': "{what} wasn't done: {circle} no longer exists.",
  'pending.keepsChanging.invite': "Their details keep changing, so {email} wasn't invited.",
  'pending.keepsChanging.promote': "Their details keep changing, so {name} wasn't made an admin.",
  'pending.keepsChanging.letIn': "Their details keep changing, so {name} wasn't let in.",
  'pending.keepsChanging.renew': "Their details keep changing, so the invitation wasn't renewed.",
  'pending.unreadable': "A change waiting on this browser couldn't be read, so it wasn't made.",
  'pending.notDone': "{what} wasn't done.",
  'pending.alreadyWentOut': "{what} had already gone out, so it couldn't be cancelled.",
  'pending.cancelledMayHaveGone': 'Cancelled, but {what} may already have gone out. If it did, it shows as usual.',
  'pending.tooMany': 'Not done: 20 changes are already waiting to go out for {circle} from this browser.',
  'pending.signOut': "{n} change(s) waiting to sync on this browser won't be made.",
  'pending.removed': '{name} was removed from {circle}.',
  // No name this page can read: never the "Member" stand-in.
  'pending.removedUnnamed': 'The member was removed from {circle}.',
};

const LOCALES: Record<string, unknown> = { en, de, es, fr, ja, ko, pt, zh };

function lookup(dict: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), dict);
}

const placeholders = (s: string) => [...new Set(s.match(/\{\w+\}/g) ?? [])].sort();

describe('the waiting-to-sync wording', () => {
  it('English is the approved text, word for word', () => {
    for (const [key, text] of Object.entries(APPROVED)) expect(lookup(en, key), key).toBe(text);
  });

  it('every line the runner can produce exists in all eight locales, with the same placeholders', () => {
    for (const key of PENDING_LINE_KEYS) {
      const base = lookup(en, key);
      expect(typeof base, `en ${key}`).toBe('string');
      for (const [locale, dict] of Object.entries(LOCALES)) {
        const v = lookup(dict, key);
        expect(typeof v, `${locale} ${key}`).toBe('string');
        expect(placeholders(v as string), `${locale} ${key}`).toEqual(placeholders(base as string));
      }
    }
  });

  it('the list the locale test reads names every line lines.ts can produce', () => {
    // A line left out of PENDING_LINE_KEYS is never checked in the other seven locales.
    const src = readCode(resolve(__dirname, 'lines.ts'));
    const literal = [...src.matchAll(/'(pending\.[A-Za-z.]+)'/g)].map((m) => m[1]);
    expect(literal.length).toBeGreaterThan(20);
    for (const key of literal) expect(PENDING_LINE_KEYS, key).toContain(key);
  });

  it('no key talk, and never a phone, in any locale', () => {
    const banned = /\bkeys?\b|schlüssel|\bclé|\bclave|\bchave|鍵|암호 키|密钥|phone|iphone/i;
    for (const [locale, dict] of Object.entries(LOCALES)) {
      const walk = (v: unknown, path: string) => {
        if (typeof v === 'string') expect(banned.test(v), `${locale} ${path}: ${v}`).toBe(false);
        else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
      };
      walk((dict as Record<string, unknown>).pending, 'pending');
    }
  });

  it('{what} is translated first and put into the line', () => {
    const t = (key: string, params?: Record<string, string | number>) => translate('en', key, params);
    const c = { kind: 'invite' as const, inputs: { labels: { email: 'ana@example.com', circle: 'Family' } } };
    expect(renderLine(t, lines.tooOld(c))).toBe("ana@example.com's invitation wasn't done: this browser took too long to catch up.");
    expect(renderLine(t, lines.cancelledMayHaveGone({ kind: 'arrived', inputs: {} }))).toBe(
      'Cancelled, but your arrival may already have gone out. If it did, it shows as usual.',
    );
    expect(renderLine(t, waitingLine({ kind: 'destination', inputs: { labels: { circle: 'Family' } } }))).toBe(
      'Waiting to sync. Your destination will be shared with Family as soon as this browser catches up.',
    );
    expect(renderLine(t, lines.limitReached({ kind: 'placeAlert', inputs: { labels: { circle: 'Family' } } }, {
      resource: 'place_alerts', is_count_limit: true, current: 5, limit: 5, tier: 'free',
    }))).toBe("This alert wasn't done: Family has reached its limit of 5 place alerts on the free plan.");
    expect(renderLine(t, waitingLine({ kind: 'invite', inputs: { waitsFor: 'check', labels: { email: 'ana@example.com' } } }))).toBe(
      'Waiting to sync. ana@example.com will be invited as soon as Pingolin can check the address.',
    );
    expect(renderLine(t, waitingLine({ kind: 'renew', inputs: { waitsFor: 'check', labels: { email: 'ana@example.com' } } }))).toBe(
      "Waiting to sync. ana@example.com's invitation will be renewed as soon as Pingolin can check the address.",
    );
    expect(renderLine(t, waitingLine({ kind: 'invite', inputs: { labels: { email: 'ana@example.com' } } }))).toBe(
      'Waiting to sync. ana@example.com will be invited as soon as this browser catches up.',
    );
    // A refusal that doesn't say which limit reads `notDone`.
    expect(renderLine(t, lines.limitReached({ kind: 'placeAlert', inputs: {} }))).toBe("This alert wasn't done.");
    expect(renderLine(t, lines.inviteLimitReached(c))).toBe(
      "ana@example.com's invitation wasn't done: too many invitations in the last 24 hours. Try again later.",
    );
    // An invitation keeps no name, so {name} is its address; a member's is their name.
    expect(renderLine(t, lines.memberLeft(c))).toBe("ana@example.com's invitation wasn't done: ana@example.com is no longer in Family.");
    expect(renderLine(t, lines.memberLeft({ kind: 'renew', inputs: { labels: { email: 'ana@example.com', circle: 'Family' } } }))).toBe(
      "Renewing ana@example.com's invitation wasn't done: ana@example.com is no longer in Family.",
    );
    expect(renderLine(t, lines.memberLeft({ kind: 'letIn', inputs: { labels: { name: 'Sam', email: 'sam@example.com', circle: 'Family' } } }))).toBe(
      "Letting Sam in wasn't done: Sam is no longer in Family.",
    );
  });
});
