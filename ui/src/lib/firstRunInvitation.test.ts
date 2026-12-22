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
import de from './i18n/locales/de.json';
import es from './i18n/locales/es.json';
import fr from './i18n/locales/fr.json';
import ja from './i18n/locales/ja.json';
import ko from './i18n/locales/ko.json';
import pt from './i18n/locales/pt.json';
import zh from './i18n/locales/zh.json';
import { translate, type Translate } from './i18n/translate';
import { emptyCirclesView } from './firstRunInvitation';
import { readCode } from './readCode.fixture';

/**
 * On a slow connection a returning owner must not be told "Get started: Create
 * a circle for your group" before their circle appears, and a newcomer who
 * signed up because they were invited must see the invitation, which is more
 * than the small "✉ 1" button.
 */

const tIn = (locale: string): Translate => (key, params) => translate(locale, key, params);
const t = tIn('en');

describe('the CIRCLES panel with no circle in it', () => {
  it('says it is loading until a list has been read, invitations or not', () => {
    expect(emptyCirclesView(t, false, [])).toEqual({ kind: 'loading', line: 'Loading your circles…' });
    expect(emptyCirclesView(t, false, [{ inviterDisplayName: 'Ada' }]).kind).toBe('loading');
  });

  it('shows a waiting invitation, with the names this browser has, and a button to open it', () => {
    expect(emptyCirclesView(t, true, [{ inviterDisplayName: 'Ada', circleName: 'Family' }])).toEqual({
      kind: 'invited', line: 'Ada invited you to join Family.', button: 'See the invitation',
    });
    expect(emptyCirclesView(t, true, [{ circleName: 'Family' }])).toMatchObject({ line: "You're invited to join Family." });
    expect(emptyCirclesView(t, true, [{ inviterDisplayName: 'Ada' }])).toMatchObject({ line: 'Ada invited you to join a circle.' });
    expect(emptyCirclesView(t, true, [{}])).toMatchObject({ line: "You're invited to join a circle." });
    expect(emptyCirclesView(t, true, [{ inviterDisplayName: '  ', circleName: '' }])).toMatchObject({ line: "You're invited to join a circle." });
    expect(emptyCirclesView(t, true, [{}, { inviterDisplayName: 'Ben' }])).toEqual({
      kind: 'invited', line: 'You have 2 invitations to join circles.', button: 'See the invitations',
    });
  });

  it('otherwise the guide, in the person\'s language', () => {
    expect(emptyCirclesView(t, true, [])).toEqual({
      kind: 'guide',
      title: 'Get started:',
      steps: ['Create a circle for your group', 'Invite family or friends', 'Share locations securely'],
    });
    expect(emptyCirclesView(tIn('de'), true, [])).toMatchObject({ title: "So geht's los:" });
  });

  it('every line exists in all eight locales with the same placeholders', () => {
    const keys = ['loadingCircles', 'invitedYouToCircle', 'invitedYouToNamedCircle', 'invitedYouToACircle', 'invitedYou',
      'invitationsWaiting', 'seeInvitation', 'seeInvitations', 'getStarted', 'getStartedCreate', 'getStartedInvite', 'getStartedShare'];
    const ph = (s: string) => [...new Set(s.match(/\{\w+\}/g) ?? [])].sort();
    for (const [locale, dict] of Object.entries({ en, de, es, fr, ja, ko, pt, zh })) {
      const c = (dict as { circles: Record<string, unknown> }).circles;
      for (const k of keys) {
        expect(typeof c[k], `${locale} circles.${k}`).toBe('string');
        expect(ph(c[k] as string), `${locale} circles.${k}`).toEqual(ph((en as { circles: Record<string, string> }).circles[k]));
      }
    }
  });

  it('the map page: the list counts as read only on an answer, and the panel shows this view, not hard-coded English', () => {
    const map = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
    expect(map).toContain('const [circleListKnown, setCircleListKnown] = createSignal(false);');
    expect(map).toContain('if (data.success) setCircleListKnown(true);');
    // A failed first read is read again by the 20 s membership tick, even with no circle to change.
    expect(map).toMatch(/if \(!circleListKnown\(\)\) \{\s*await fetchCircles\(\);\s*return;\s*\}\s*const response = await apiFetch\('\/api\/v1\/circles'/);
    expect(map).toContain('const v = emptyCirclesView(t, circleListKnown(), circlesStore.receivedInvites());');
    expect(map).toContain('<button class="btn primary small" onClick={() => setShowReceivedInvitesModal(true)}>{v.button}</button>');
    expect(map).not.toContain('<p class="empty-hint">Get started:</p>');
    expect(map).not.toContain('<li>Create a circle for your group</li>');
  });
});
