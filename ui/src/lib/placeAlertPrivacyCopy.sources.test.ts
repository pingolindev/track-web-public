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
 * What the alert dialog may not say: "a schedule and cooldown" (there is no
 * cooldown control: the form has days and hours only), that an alert on other
 * members "works while this browser is closed" (not for a place shared with no
 * circle, which produces no server push at all), or "The server never learns
 * who is being watched or where": the server stores `subscriber_user_id,
 * target_user_id` and the place id, and records each crossing it pushes.
 */

const modal = readCode(join(__dirname, '..', 'components', 'PlaceAlertModal.tsx'));
const prose = (s: string) => s.replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ').replace(/\s+/g, ' ');
// The dialog's words live in the locale files (placeAlerts.helper*); the English is pinned there.
const en = (JSON.parse(readCode(join(__dirname, 'i18n', 'locales', 'en.json'))) as {
  placeAlerts: Record<string, string>;
}).placeAlerts;

describe('the alert dialog says what is true', () => {
  it('no cooldown: the schedule it has', () => {
    expect(modal).toContain("{t('placeAlerts.helperIntro')}");
    expect(en.helperIntro).toBe('Get notified when a circle member arrives at or leaves this place. You can limit it to certain days and hours.');
    expect(`${prose(modal)} ${en.helperIntro} ${en.helperShared} ${en.helperJustMe}`).not.toMatch(/cooldown/i);
  });

  it('when it works with the browser closed, and when it does not', () => {
    expect(modal).toContain("text={justMe() ? t('placeAlerts.helperJustMe') : t('placeAlerts.helperShared')}");
    expect(modal).toContain("<InfoPopover");
    expect(modal).toContain("ariaLabel={t('common.aboutTopic', { topic: t('placeAlerts.title') })}");
    const p = en.helperShared;
    expect(p).toContain('If this place is shared with the circle, the alert works even while this browser is closed.');
    expect(p).toContain("If it isn't, the alert only runs on your own devices: in this browser while it's open, or in the Track app on your phone.");
    // Nothing about the server either way: the dialog doesn't describe what it keeps.
    expect(p).not.toMatch(/server/i);
    expect(`${prose(modal)} ${p}`).not.toMatch(/never learns who is being watched/i);
  });
});
