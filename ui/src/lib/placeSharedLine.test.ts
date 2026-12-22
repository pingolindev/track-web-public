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
import { translate, type Translate } from './i18n/translate';
import { placeSharedLine, splitLinkMarkup } from './placeSharedLine';
import { readCode } from './readCode.fixture';

/**
 * MapView's and the privacy dialog's English, in keys. A fallback word is
 * never dropped into a frame: each case is a whole sentence.
 */

const en: Translate = (key, params) => translate('en', key, params);
const de: Translate = (key, params) => translate('de', key, params);

describe('where a place came from', () => {
  it('through a share: one sentence for each of what this page knows', () => {
    expect(placeSharedLine(en, { viaShare: true, shareCircleName: 'Family', ownerName: 'Ava', fromOtherCircle: false }))
      .toBe('Shared with Family by Ava');
    expect(placeSharedLine(en, { viaShare: true, shareCircleName: 'Family', ownerName: null, fromOtherCircle: false }))
      .toBe('Shared with Family by another member');
    expect(placeSharedLine(en, { viaShare: true, shareCircleName: '', ownerName: 'Ava', fromOtherCircle: false }))
      .toBe('Shared with a circle by Ava');
    expect(placeSharedLine(en, { viaShare: true, fromOtherCircle: true, fromCircleName: 'Work' }))
      .toBe('Shared with a circle by another member');
  });

  it('from another circle, named or not; a place of this circle\'s own says nothing', () => {
    expect(placeSharedLine(en, { viaShare: false, fromOtherCircle: true, fromCircleName: 'Work' })).toBe('Shared from Work');
    expect(placeSharedLine(en, { viaShare: false, fromOtherCircle: true, fromCircleName: null })).toBe('Shared from another circle');
    expect(placeSharedLine(en, { viaShare: false, fromOtherCircle: false })).toBeNull();
  });

  it('each fallback is its own sentence in every language, never an English word in a frame', () => {
    for (const lang of ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
      const t: Translate = (key, params) => translate(lang, key, params);
      expect(placeSharedLine(t, { viaShare: true, shareCircleName: 'Family', ownerName: null, fromOtherCircle: false }), lang)
        .toBe(translate(lang, 'places.sharedWithByAnother', { circle: 'Family' }));
      expect(placeSharedLine(t, { viaShare: true, shareCircleName: null, ownerName: 'Ava', fromOtherCircle: false }), lang)
        .toBe(translate(lang, 'places.sharedWithACircleBy', { member: 'Ava' }));
      expect(placeSharedLine(t, { viaShare: true, fromOtherCircle: false }), lang).toBe(translate(lang, 'places.sharedWithACircleByAnother'));
      expect(placeSharedLine(t, { viaShare: false, fromOtherCircle: true }), lang).toBe(translate(lang, 'places.sharedFromAnotherCircle'));
      for (const fallback of ['another member', 'a circle', 'another circle']) {
        expect(placeSharedLine(t, { viaShare: true, shareCircleName: 'Family', ownerName: null, fromOtherCircle: false }), lang).not.toContain(fallback);
        expect(placeSharedLine(t, { viaShare: true, shareCircleName: null, ownerName: 'Ava', fromOtherCircle: false }), lang).not.toContain(fallback);
      }
    }
  });

  it('in the reader\'s language, names as written', () => {
    const line = placeSharedLine(de, { viaShare: true, shareCircleName: '{member}', ownerName: 'Ava', fromOtherCircle: false });
    expect(line).toContain('{member}');
    expect(line).toContain('Ava');
    expect(line).not.toBe('Shared with {member} by Ava');
  });
});

describe('a sentence with one link in it', () => {
  it('splits around the link, in every language', () => {
    expect(splitLinkMarkup('<a>Upgrade</a> for up to 1 year.')).toEqual({ before: '', link: 'Upgrade', after: ' for up to 1 year.' });
    expect(splitLinkMarkup('Bis zu 1 Jahr mit <a>Upgrade</a>.')).toEqual({ before: 'Bis zu 1 Jahr mit ', link: 'Upgrade', after: '.' });
    expect(splitLinkMarkup('No link here.')).toBeNull();
    for (const lang of ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
      const parts = splitLinkMarkup(translate(lang, 'history.upgradeForYear'));
      expect(parts, lang).not.toBeNull();
      expect(parts!.link.length, lang).toBeGreaterThan(0);
      expect(parts!.before + parts!.after, lang).not.toMatch(/<\/?a>/);
    }
  });
});

describe('no English left where the batch reached (source)', () => {
  const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
  const privacy = readCode(join(__dirname, '..', 'components', 'PrivacySettingsModal.tsx'));

  it('the map page', () => {
    for (const english of ["'another circle'", "'a circle'", "'another member'", "Shared from ${", "Shared with ${",
      "'Failed to leave circle'", "'Failed to delete circle'", "'Network error. Please try again.'",
      "\"Premium from a circle member's subscription\"", "'Premium' : 'Free'", '> · Circle<',
      'days (your plan limit)', 'history limited to', '>Upgrade</a> for up to 1 year', 'aria-label="Dismiss"',
      "|| 'Unknown'", "|| 'Member'", "|| 'User'", "'Failed to load map'", ": 'You'", "memberName: 'You'", "|| 'You'"]) {
      expect(page, english).not.toContain(english);
    }
    expect(page).not.toMatch(/<\/svg>\s*(Edit|Alert|Create Destination|New place)\s*</);
  });

  it('the privacy dialog', () => {
    for (const english of ["'Failed to save settings'", "'Failed to pause sharing'", 'Shows your approximate area instead of your exact location.']) {
      expect(privacy, english).not.toContain(english);
    }
    expect(privacy).toContain("text={t('circles.bubbleModeHow')}");
    expect(privacy).toContain("ariaLabel={t('common.aboutTopic', { topic: t('circles.bubbleMode') })}");
  });
});
