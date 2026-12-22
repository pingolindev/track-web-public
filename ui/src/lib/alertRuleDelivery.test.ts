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
import { rulePushes } from './alertRuleDelivery';
import { readCode } from './readCode.fixture';

/**
 * Low-battery and inactivity alerts are judged on the subscriber's
 * own phone, so an e-mail for one would hand the server each firing.
 * None is sent, and the web offers no switch for one: not the rule
 * editor's Email box, not the "Alert rules" e-mail column (see
 * notificationCategories.test.ts), not "push + email" on a rule's
 * row. The member-joined and place-alert e-mail switches stay.
 */

const src = (file: string) => readCode(join(__dirname, '..', file));
const modal = src('components/SafetyRulesModal.tsx');
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = text.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return text.slice(start, end);
};

describe('a rule notifies by push, and an e-mail-only rule counts as push', () => {
  it('push, e-mail only (which the server turns into push), both, neither', () => {
    expect(rulePushes({ notifyPush: true, notifyEmail: false })).toBe(true);
    expect(rulePushes({ notifyPush: false, notifyEmail: true })).toBe(true);
    expect(rulePushes({ notifyPush: true, notifyEmail: true })).toBe(true);
    expect(rulePushes({ notifyPush: false, notifyEmail: false })).toBe(false);
  });
});

describe('the rule editor has no Email box', () => {
  it('no e-mail state, no box, no e-mail string', () => {
    expect(modal).not.toContain('notifyEmail()');
    expect(modal).not.toContain('setNotifyEmail');
    expect(modal).not.toContain("t('alertRules.notifyEmail')");
    expect(modal).not.toContain("t('alertRules.channelEmail')");
    expect(en.alertRules).not.toHaveProperty('notifyEmail');
    expect(en.alertRules).not.toHaveProperty('channelEmail');
    // The place-alert dialog's e-mail box stays: that mail is gated on the server.
    expect(en.placeAlerts.notifyEmail).toBe('Email');
  });

  it('an existing rule opens with Push on when it asked for push OR e-mail', () => {
    const edit = between(modal, 'const handleEditRule = (rule: AlertRule) => {', '\n  };');
    expect(edit).toContain('setNotifyPush(rulePushes(rule));');
    expect(edit).not.toContain('setNotifyPush(rule.notifyPush)');
  });

  it('a save sends notify e-mail false, on the update and on the create: the server requires the key', () => {
    const save = between(modal, 'const handleSaveRule = async () => {', 'const handleDeleteRule');
    const update = between(save, 'alertsStore.updateRule(', '});');
    expect(update).toContain('notifyPush: notifyPush(),');
    expect(update).toContain('notifyEmail: false,');
    const create = between(save, 'alertsStore.createSafetyRule(', '});');
    expect(create).toContain('notifyPush: notifyPush(),');
    expect(create).toContain('notifyEmail: false,');
  });

  it('a rule\'s row says push, never "push + email"', () => {
    const channels = between(modal, 'const describeChannels = (rule: AlertRule): string =>', ';\n');
    expect(channels).toContain("rulePushes(rule) ? t('alertRules.channelPush') : ''");
    expect(between(modal, 'const describeRecipients = (rule: AlertRule): string => {', '\n  };'))
      .toContain("if (!rulePushes(rule)) return t('alertRules.notifiesNobody');");
    expect(en.alertRules).not.toHaveProperty('channelJoin');
    expect(en.alertRules.notifiesNobody).toBe('Nobody: push notification is off');
  });

  it('a restored rule comes back as push, with no e-mail choice', () => {
    const restore = src('lib/restoreExport.ts');
    expect(restore).toContain(
      "notifyPush: rulePushes({ notifyPush: r.notify_push !== false, notifyEmail: r.notify_email === true }),\n        notifyEmail: false,",
    );
  });
});
