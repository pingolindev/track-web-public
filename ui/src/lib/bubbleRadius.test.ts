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
import { BUBBLE_MAX_MILES, BUBBLE_MIN_MILES, bubbleRadiusChoices, bubbleRadiusLabel, roadDistancesInMiles } from './bubbleRadius';
import { browserRegion } from './browserRegion';
import { translate } from './i18n/translate';
import { readCode } from './readCode.fixture';

const LANGUAGES = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];

describe('the bubble radius in the reader\'s unit', () => {
  it('is in miles in the US, the UK, Liberia and Myanmar (Android\'s MILE_COUNTRIES), and in kilometres elsewhere, Canada included', () => {
    for (const region of ['US', 'GB', 'LR', 'MM', 'us']) expect(roadDistancesInMiles(region), region).toBe(true);
    for (const region of ['CA', 'FR', 'DE', 'MX', 'BR', 'JP', 'KR', 'CN', 'AU', 'IE', '419']) expect(roadDistancesInMiles(region), region).toBe(false);
    expect(roadDistancesInMiles(null), 'a browser that names no region').toBe(false);
  });

  it('takes the region from navigator.languages, the first entry that names one', () => {
    expect(roadDistancesInMiles(browserRegion(['en', 'en-US']))).toBe(true);
    expect(roadDistancesInMiles(browserRegion(['fr-CA', 'en-US']))).toBe(false);
    expect(roadDistancesInMiles(browserRegion(['en']))).toBe(false);
  });

  it('labels whole miles as miles, or as kilometres rounded as Android\'s formatMileRadius does', () => {
    // AddressFormatTest: formatMileRadius(3) is "3 mi" or "4.8 km", formatMileRadius(25) "25 mi" or "40 km".
    expect(bubbleRadiusLabel(3, true, 'en')).toBe('3 mi');
    expect(bubbleRadiusLabel(3, false, 'en')).toBe('4.8 km');
    expect(bubbleRadiusLabel(25, true, 'en')).toBe('25 mi');
    expect(bubbleRadiusLabel(25, false, 'en')).toBe('40 km');
    expect(bubbleRadiusLabel(1, false, 'en')).toBe('1.6 km'); // never "2 km"
    expect(bubbleRadiusLabel(5, false, 'en')).toBe('8.0 km'); // one decimal below 10 km, as Android
    expect(bubbleRadiusLabel(6, false, 'en')).toBe('9.7 km');
    expect(bubbleRadiusLabel(8, false, 'en')).toBe('13 km'); // 12.87 km, whole from 10 km
    expect(bubbleRadiusLabel(3, false, 'fr')).toBe('4,8\u202fkm'); // French sets a narrow no-break space
    expect(bubbleRadiusLabel(5, false, 'zh')).toBe('8.0公里');
    expect(bubbleRadiusLabel(5, true, 'zh')).toBe('5英里');
  });

  it('offers every radius the server takes, saved as miles, with no two labels alike', () => {
    for (const inMiles of [true, false]) {
      for (const language of LANGUAGES) {
        const choices = bubbleRadiusChoices(inMiles, language);
        expect(choices.map((c) => c.miles)).toEqual(
          Array.from({ length: BUBBLE_MAX_MILES - BUBBLE_MIN_MILES + 1 }, (_, i) => BUBBLE_MIN_MILES + i));
        expect(new Set(choices.map((c) => c.label)).size, `${language} ${inMiles}`).toBe(choices.length);
      }
    }
  });

  it('the label names no unit, in any language', () => {
    for (const language of LANGUAGES) {
      const label = translate(language, 'circles.bubbleRadius');
      expect(label, language).not.toMatch(/mile|meile|milla|milha|マイル|마일|英里|\(|（/i);
    }
  });

  it('the settings offer the choices, not a number of miles', () => {
    const modal = readCode(join(__dirname, '..', 'components', 'PrivacySettingsModal.tsx'));
    expect(modal).toContain('<For each={bubbleRadiusChoices(roadDistancesInMiles(), preferencesStore.locale())}>');
    expect(modal).not.toContain('max="25"');
  });
});
