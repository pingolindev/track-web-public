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
import { readCode } from './readCode.fixture';

/**
 * Sentences a language can only say when the code gives it the whole sentence.
 */

const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
const privacy = readCode(join(__dirname, '..', 'components', 'PrivacySettingsModal.tsx'));
const preferences = readCode(join(__dirname, '..', 'stores', 'preferences.ts'));

describe('whole sentences', () => {
  it('"Approximate — {circle} is set to …" falls back to "this circle", never the plural "Circles"', () => {
    expect(page).toContain("circle: selfReading()?.circleName || t('circles.thisCircle'),");
    expect(page).not.toContain("circle: selfReading()?.circleName || t('sidebar.myCircles'),");
    expect(en.circles.thisCircle).toBe('this circle');
  });

  it('the paused-until line is one sentence with the time in it: no ": " glued on (French needs " : ")', () => {
    expect(privacy).toContain("? t('sharingStatus.pausedUntil', { time: new Date(settings().pausedUntil!).toLocaleString() })");
    expect(privacy).not.toMatch(/\$\{t\('circles\.pausedUntil'\)\}:/);
    expect(en.sharingStatus.pausedUntil).toBe('Paused until {time}');
  });

  it('"Last read {time}" takes MapView\'s translated time; no English "5m ago" helper is left to import', () => {
    expect(page).toContain("if (diffMins < 60) return t('time.minutesAgo', { count: diffMins });");
    expect(page).toContain('time: formatRelativeTime(shown().reading.timestamp),');
    expect(preferences).not.toContain('formatRelativeTime');
    expect(preferences).not.toContain('m ago`');
  });
});
