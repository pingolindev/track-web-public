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

// What a responder reads about where the person in a "needs attention" alert
// is, in the real English copy: the banner's line and the map pin's label.
// The alert's own sealed time is when they asked; the position's own time is
// when the fix was taken.

import {
  AREA_OVER_M,
  SAME_TIME_MS,
  aboutDistance,
  askedAtLabel,
  attentionArea,
  attentionPinLines,
  attentionWhereLine,
  whenTaken,
} from './attentionWhere';
import { translate } from './i18n/translate';
import type { AttentionAlert } from '../stores/needsAttention';
import { readCode } from './readCode.fixture';

const t = (key: string, params?: Record<string, string | number>) => translate('en', key, params);
const NOW = new Date(Date.UTC(2026, 9, 14, 15, 0, 0));
const ASKED = NOW.getTime() - 60_000;
const at = (ms: number) => askedAtLabel(ms, NOW);

type Where = Pick<AttentionAlert, 'point' | 'marker' | 'askedAt'>;
const fix = (fixAt: number | null, accuracy: number | null = 10): Where => ({
  point: { lat: 37.3349, lng: -122.009, fixAt, accuracy },
  marker: null,
  askedAt: ASKED,
});

describe('when the fix was taken, against when they asked', () => {
  it('within a minute either side: when they asked; earlier: last known; later: updated', () => {
    expect(whenTaken(ASKED, ASKED)).toBe('whenAsked');
    expect(whenTaken(ASKED - SAME_TIME_MS, ASKED)).toBe('whenAsked');
    expect(whenTaken(ASKED + SAME_TIME_MS, ASKED)).toBe('whenAsked');
    expect(whenTaken(ASKED - SAME_TIME_MS - 1, ASKED)).toBe('lastKnown');
    expect(whenTaken(ASKED + SAME_TIME_MS + 1, ASKED)).toBe('updated');
  });

  it('no time to compare: when they asked', () => {
    expect(whenTaken(null, ASKED)).toBe('whenAsked');
    expect(whenTaken(ASKED - 3_600_000, null)).toBe('whenAsked');
  });
});

describe('the banner\'s line', () => {
  it('no position yet: "Sending current location"; none to be had: "Location unavailable"', () => {
    expect(attentionWhereLine(t, { point: null, marker: 'pending', askedAt: ASKED }, NOW)).toBe('Sending current location');
    expect(attentionWhereLine(t, { point: null, marker: 'unavail', askedAt: ASKED }, NOW)).toBe('Location unavailable');
  });

  it('a fix from before they asked: "Last known location · {time}", with the date when it isn\'t today', () => {
    const before = ASKED - 2 * 3_600_000;
    expect(attentionWhereLine(t, fix(before), NOW)).toBe(`Last known location · ${at(before)}`);
    const yesterday = ASKED - 26 * 3_600_000;
    expect(at(yesterday)).not.toBe(new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(yesterday));
    expect(attentionWhereLine(t, fix(yesterday), NOW)).toBe(`Last known location · ${at(yesterday)}`);
  });

  it('a fix taken when they asked, sure to 100 m: nothing to add, as before, an older phone\'s alert too', () => {
    expect(attentionWhereLine(t, fix(ASKED), NOW)).toBeNull();
    expect(attentionWhereLine(t, fix(ASKED + 45_000, 100), NOW)).toBeNull();
    expect(attentionWhereLine(t, fix(null, null), NOW)).toBeNull();
  });

  it('a newer fix: "Location updated · {time}"', () => {
    const later = ASKED + 4 * 60_000;
    expect(attentionWhereLine(t, fix(later), NOW)).toBe(`Location updated · ${at(later)}`);
  });

  it('less sure than 100 m: "Within about {distance}", after the time', () => {
    expect(attentionWhereLine(t, fix(ASKED, 101), NOW, 'de-DE')).toBe('Within about 100 m');
    expect(attentionWhereLine(t, fix(ASKED - 2 * 3_600_000, 349), NOW, 'de-DE'))
      .toBe(`Last known location · ${at(ASKED - 2 * 3_600_000)} · Within about 350 m`);
  });

  it('nothing for an alert with neither a point nor a marker', () => {
    expect(attentionWhereLine(t, { point: null, marker: null, askedAt: ASKED }, NOW)).toBeNull();
  });
});

describe('the map pin\'s label', () => {
  it('who and why, then when the fix was taken, then how sure', () => {
    const before = ASKED - 2 * 3_600_000;
    expect(attentionPinLines(t, fix(before, 1234), 'Maya', NOW, 'de-DE'))
      .toEqual(['Maya needs attention', `Last known location · ${at(before)}`, 'Within about 1,2 km']);
    const later = ASKED + 4 * 60_000;
    expect(attentionPinLines(t, fix(later), 'Maya', NOW)).toEqual(['Maya needs attention', `Location updated · ${at(later)}`]);
  });

  it('a fix taken when they asked says when they asked', () => {
    expect(attentionPinLines(t, fix(ASKED + 5_000), 'Maya', NOW)).toEqual(['Maya needs attention', `asked ${at(ASKED)}`]);
  });

  it('no point, no pin', () => {
    expect(attentionPinLines(t, { point: null, marker: 'pending', askedAt: ASKED }, 'Maya', NOW)).toEqual([]);
  });
});

describe('an area, never a pin, for a fix less sure than 100 m', () => {
  it('the fix\'s accuracy is the radius', () => {
    expect(AREA_OVER_M).toBe(100);
    expect(attentionArea(fix(ASKED, 101))).toEqual({ lng: -122.009, lat: 37.3349, radiusMeters: 101 });
    expect(attentionArea(fix(ASKED - 3_600_000, 8000))).toEqual({ lng: -122.009, lat: 37.3349, radiusMeters: 8000 });
  });

  it('a pin for a fix sure to 100 m, or of unknown accuracy (an older raiser\'s); nothing without a fix', () => {
    expect(attentionArea(fix(ASKED, 100))).toBeNull();
    expect(attentionArea(fix(ASKED, null))).toBeNull();
    expect(attentionArea({ point: null })).toBeNull();
  });
});

describe('the distance, in the viewer\'s units', () => {
  it('metres and kilometres, rounded as "about" means', () => {
    expect(aboutDistance(101, 'de-DE')).toBe('100 m');
    expect(aboutDistance(347, 'de-DE')).toBe('350 m');
    expect(aboutDistance(996, 'de-DE')).toBe('1 km');
    expect(aboutDistance(1234, 'de-DE')).toBe('1,2 km');
    expect(aboutDistance(12_345, 'en-GB')).toBe('12 km');
  });

  it('feet and miles where the locale measures in miles', () => {
    expect(aboutDistance(120, 'en-US')).toBe('390 ft');
    expect(aboutDistance(350, 'en-US')).toBe('0.2 mi');
    expect(aboutDistance(25_000, 'en-US')).toBe('16 mi');
  });
});

describe('the copy', () => {
  const en = JSON.parse(readCode(resolve(__dirname, 'i18n/locales/en.json')));
  const LOCALES = ['de', 'en', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];
  const NEW_KEYS = ['sendingLocation', 'locationUnavailable', 'lastKnownAt', 'updatedAt', 'withinAbout', 'locationUpdatedFor'];

  it('the words, in English', () => {
    expect(en.needsAttention).toMatchObject({
      sendingLocation: 'Sending current location',
      locationUnavailable: 'Location unavailable',
      lastKnownAt: 'Last known location · {time}',
      updatedAt: 'Location updated · {time}',
      withinAbout: 'Within about {distance}',
      locationUpdatedFor: 'Location updated for {person}',
    });
  });

  it('"Where {person} was when they asked" is gone: the pin may be a last known or a newer position', () => {
    expect(en.needsAttention.whereTheyWere).toBeUndefined();
    for (const file of ['pages/MapView.tsx', 'components/NeedsAttentionBanner.tsx']) {
      expect(readCode(resolve(__dirname, '..', file)), file).not.toContain('whereTheyWere');
    }
  });

  it('every locale has every line, with the same placeholders as English', () => {
    for (const locale of LOCALES) {
      const all = JSON.parse(readCode(resolve(__dirname, `i18n/locales/${locale}.json`))).needsAttention ?? {};
      for (const key of Object.keys(en.needsAttention)) {
        expect(typeof all[key], `${locale} needsAttention.${key}`).toBe('string');
        const holes = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
        expect(holes(all[key]), `${locale} needsAttention.${key}`).toEqual(holes(en.needsAttention[key]));
      }
      for (const key of NEW_KEYS) {
        if (locale !== 'en') expect(all[key], `${locale} needsAttention.${key} is translated`).not.toBe(en.needsAttention[key]);
      }
    }
  });

  it('"asked {time}" reads right before a date too: a request from another day gets the date as well', () => {
    expect(askedAtLabel(NOW.getTime() - 86_400_000, NOW).length).toBeGreaterThan(askedAtLabel(NOW.getTime(), NOW).length);
    // A clock-time preposition is wrong before "Oct 18, 5:03 PM", and es "a las" before 1 o'clock.
    const clockOnly: Record<string, RegExp> = {
      en: /(?<!\p{L})at \{time\}/u,
      de: /(?<!\p{L})um \{time\}/u,
      es: /(?<!\p{L})a las? \{time\}/u,
      fr: /(?<!\p{L})à \{time\}/u,
      pt: /(?<!\p{L})às? \{time\}/u,
    };
    for (const [locale, wrong] of Object.entries(clockOnly)) {
      const all = JSON.parse(readCode(resolve(__dirname, `i18n/locales/${locale}.json`))).needsAttention;
      expect(all.askedAt, `${locale} needsAttention.askedAt`).not.toMatch(wrong);
    }
  });
});
