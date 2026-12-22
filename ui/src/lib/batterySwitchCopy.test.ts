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
import { translate } from './i18n/translate';
import { readCode } from './readCode.fixture';

/**
 * The battery level only feeds the low-battery alert, and no platform ever
 * shows a member's battery, so the switch is named for the alert: "Allow
 * low-battery alerts about me", in every language, with no "share" left.
 */

const LANGS = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'] as const;
const label = (lang: string) =>
  (JSON.parse(readCode(join(__dirname, 'i18n', 'locales', `${lang}.json`))) as { circles: { shareBattery: string } })
    .circles.shareBattery;

describe('the battery switch says what it does', () => {
  it('in English', () => {
    expect(label('en')).toBe('Allow low-battery alerts about me');
  });

  it('every language names the alert and promises no sharing of the level', () => {
    const share = /share|teilen|compartir|compartilhar|partager|共有|공유|共享/i;
    for (const lang of LANGS) {
      expect(label(lang), lang).toBeTruthy();
      expect(label(lang), lang).not.toMatch(share);
    }
  });

  it('and says, under the switch, what it sends and what for, in every language', () => {
    const desc = (lang: string) =>
      (JSON.parse(readCode(join(__dirname, 'i18n', 'locales', `${lang}.json`))) as { circles: { shareBatteryDesc?: string } })
        .circles.shareBatteryDesc;
    expect(desc('en')).toBe("Sends your battery level to this circle so members can be alerted when it's low.");
    for (const lang of LANGS) {
      expect(desc(lang), lang).toBeTruthy();
      if (lang !== 'en') expect(desc(lang), lang).not.toBe(desc('en'));
    }
  });

  it('the privacy dialog\'s battery row puts the description in its info control', () => {
    const modal = readCode(join(__dirname, '..', 'components', 'PrivacySettingsModal.tsx'));
    const row = modal.slice(modal.indexOf("title={t('circles.shareBattery')}"), modal.indexOf("title={t('circles.allowAlertsOnMe')}"));
    expect(row).toContain('shareBattery: e.currentTarget.checked,');
    expect(row).toContain("text={t('circles.shareBatteryDesc')}");
  });

  it('while "Allow alerts on me" is off, the switch is disabled and says why', () => {
    const modal = readCode(join(__dirname, '..', 'components', 'PrivacySettingsModal.tsx'));
    const row = modal.slice(
      modal.indexOf('<div class="toggle-row" classList={{ disabled: !settings().allowAlertsOnMe }}>'),
      modal.indexOf("title={t('circles.allowAlertsOnMe')}"),
    );
    expect(row).toContain('<div class="toggle-row" classList={{ disabled: !settings().allowAlertsOnMe }}>');
    expect(row).toContain('disabled={!settings().allowAlertsOnMe}');
    expect(row.replace(/\s+/g, ' ')).toContain("<Show when={!settings().allowAlertsOnMe}> <p class=\"hint-text\"> {t('circles.shareBatteryNeedsAlerts', { setting: t('circles.allowAlertsOnMe') })} </p> </Show>");
    const en = JSON.parse(readCode(join(__dirname, 'i18n', 'locales', 'en.json'))) as { circles: Record<string, string> };
    expect(en.circles.shareBatteryNeedsAlerts).toBe('Turn on “{setting}” to use this.');
    expect(translate('en', 'circles.shareBatteryNeedsAlerts', { setting: en.circles.allowAlertsOnMe }))
      .toBe('Turn on “Allow alerts on me” to use this.');
  });
});
