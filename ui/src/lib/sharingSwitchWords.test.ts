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
 * The sharing switches' words, the same on web, Android and iOS, and pinned
 * here so they change on all three together.
 */

const read = (...p: string[]) => readCode(join(__dirname, '..', ...p));
const en = JSON.parse(read('lib', 'i18n', 'locales', 'en.json'));

describe('the words', () => {
  it('each line', () => {
    expect(en.circles.shareRealtime).toBe('Share real-time location');
    expect(en.circles.shareRealtimeDesc).toBe(
      "When it's off, Track stops sending this circle your location. Members may still see the last location you shared, unless location history is off too.");
    expect(en.circles.shareHistory).toBe('Share location history');
    expect(en.circles.shareHistoryDesc).toBe(
      "When it's off, members see only where you are now. Track still keeps your history, and turning it back on shows them all of it, including the time it was off.");
    expect(en.sharingStatus.ownOff).toBe(
      'Location sharing is off in this circle. Members see your history up to then and may still see the last location you shared, with “Location sharing off” next to your name.');
    expect(en.sharingStatus.ownHistoryOff).toBe(
      "Location history is off in this circle. Members see only where you are now. Track still keeps your history, and they'll see all of it if you turn it back on.");
    expect(en.sharingStatus.ownBothOff).toBe(
      'Location sharing and location history are off in this circle. Members see “Location sharing off” next to your name, and none of your locations.');
    // A minor's: the circle sees their history only from the moment they turn it on. The same words
    // on web, Android and iOS.
    expect(en.circles.shareHistoryDescMinor).toBe(
      "When it's off, the people who see you see only where you are now. If you turn it on, they see your history only from that moment, not before.");
    expect(en.sharingStatus.ownHistoryOffMinor).toBe(
      "Location history is off in this circle. The people who see you see only where you are now. If you turn it on, they see your history only from that moment, not before.");
    expect(en.sharingStatus.detailHistoryOff).toBe("{name} doesn't share their location history in this circle.");
    expect(en.alertRules.inactivityPausedNote).toBe("Doesn't go off while they've paused or turned off location sharing in this circle.");
    // No pronoun (the same editor makes self alerts), and not "back online".
    expect(en.alertRules.notifyOnReturn).toBe('Also alert when sharing starts again');
  });

  it('no line says history is not kept, or promises the last location goes', () => {
    for (const line of [en.circles.shareRealtimeDesc, en.circles.shareHistoryDesc, en.sharingStatus.ownOff,
      en.sharingStatus.ownHistoryOff, en.sharingStatus.ownBothOff, en.circles.shareHistoryDescMinor,
      en.sharingStatus.ownHistoryOffMinor]) {
      expect(line).not.toMatch(/not kept|deleted|is removed|two days|2 days|key/i);
    }
  });
});

describe('where they show (source)', () => {
  const privacy = read('components', 'PrivacySettingsModal.tsx');
  const rules = read('components', 'SafetyRulesModal.tsx');
  const page = read('pages', 'MapView.tsx');

  it('beside each switch in the privacy dialog, an info control with its description', () => {
    const realtime = privacy.indexOf("{t('circles.shareRealtime')}");
    const history = privacy.indexOf("{t('circles.shareHistory')}");
    const battery = privacy.indexOf("{t('circles.shareBattery')}");
    const rtDesc = privacy.indexOf("text={t('circles.shareRealtimeDesc')}");
    const hDesc = privacy.indexOf("text={t(isMinor() ? 'circles.shareHistoryDescMinor' : 'circles.shareHistoryDesc')}");
    expect(realtime).toBeGreaterThan(-1);
    expect(rtDesc).toBeGreaterThan(realtime);
    expect(history).toBeGreaterThan(rtDesc);
    expect(hDesc).toBeGreaterThan(history);
    expect(battery).toBeGreaterThan(hDesc);
    // Your own line is read with the history switch (lib/memberSharing).
    expect(privacy).toContain('return ownSharingText(t, sharingStatusFromPrivacy(s), new Date(), {');
    // A minor's account is told its own lines.
    expect(privacy).toContain('const isMinor = () => authStore.user()?.minor != null;');
    expect(privacy).toContain('}, isMinor());');
  });

  it('the inactivity editor says it stays quiet while they are not sharing, in the reader\'s language', () => {
    expect(rules).toContain("<InfoPopover");
    expect(rules).toContain("t('alertRules.inactivityHelper')");
    expect(rules).toContain("t('alertRules.inactivityPausedNote')");
    expect(rules).toContain('text={typeInfo()}');
    const info = rules.slice(rules.indexOf('const typeInfo'), rules.indexOf('text={typeInfo()}'));
    expect(info).toContain(
      ": ruleType() === 'inactivity'\n        ? [t('alertRules.inactivityHelper'), t('alertRules.inactivityPausedNote'), t('alertRules.selfAlertHelp')]",
    );
    // A check-in rule does go off while they're paused: its description says nothing of pauses.
    expect(info).toContain("? [t('alertRules.checkInHelper'), t('alertRules.checkInSelfAlertHelp')]");
    expect(rules).toContain("<span>{t('alertRules.notifyOnReturn')}</span>");
    expect(rules).not.toContain('back online');
    expect(rules).not.toContain("Get notified when this person hasn't shared");
  });

  it('one member\'s history, hidden from this circle, is said so under the chip', () => {
    expect(page).toContain("if (!m || sameId(m.id, getCurrentUserId()) || !m.sharing?.historyOff) return null;\n    return m.nameKnown\n      ? t('sharingStatus.detailHistoryOff', { name: m.name })\n      : t('sharingStatus.detailHistoryOffUnnamed');");
    expect(page).toContain('<Show when={historyFilterNote()}>\n                {(line) => <p class="hint" role="status">{line()}</p>}');
  });
});
