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
import { pickInvitesCircle } from './invitesCircle';
import { readCode } from './readCode.fixture';

/**
 * "Manage Invites" shows the circle it was opened from. Keeping the first
 * circle it ever showed, it would read a deleted circle's invitations, fail,
 * and say "No pending invites" while the circle on screen had one. The dialog
 * is Solid with no DOM in these tests: its helper is tested here, and its
 * source pinned.
 */

const owned = [{ id: 'a' }, { id: 'b' }];

describe('which circle Manage Invites shows', () => {
  it('the one it was opened from, when it is yours', () => {
    expect(pickInvitesCircle('b', owned)).toBe('b');
  });
  it('else your first: opened from a circle you don\'t own, from none, or one that is gone', () => {
    expect(pickInvitesCircle('x', owned)).toBe('a');
    expect(pickInvitesCircle(null, owned)).toBe('a');
    expect(pickInvitesCircle(undefined, owned)).toBe('a');
    expect(pickInvitesCircle('', owned)).toBe('a');
  });
  it('none when you own none', () => {
    expect(pickInvitesCircle('a', [])).toBe('');
  });
});

describe('the dialog and the map page (source)', () => {
  const dialog = readCode(join(__dirname, '..', 'components', 'CircleInvitesModal.tsx'));
  const map = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));

  it('is given the open circle, and picks on every open, not only the first', () => {
    expect(map).toMatch(/<CircleInvitesModal\s+isOpen=\{showCircleInvitesModal\(\)\}[\s\S]*?circleId=\{selectedCircle\(\)\}\s*\/>/);
    expect(dialog).toContain('createEffect(on(() => props.isOpen, (open) => {');
    expect(dialog).toContain('if (open) setSelectedCircle(pickInvitesCircle(props.circleId, managedCircles()));');
    expect(dialog).not.toContain('if (props.isOpen && !selectedCircle() && managedCircles().length > 0) {');
  });

  it('a circle that leaves the list is replaced, and a late answer for another circle is dropped', () => {
    expect(dialog).toContain('if (current && managed.some((c) => c.id === current)) return;');
    expect(dialog).toContain('setSelectedCircle(pickInvitesCircle(props.circleId, managed));');
    expect(dialog).toContain('if (circleId !== selectedCircle()) return;');
  });

  it('a failed read says so, with Try again, and is never "No pending invites"', () => {
    expect(dialog).toContain('setLoadFailed(fetchedInvites === null);');
    expect(dialog).toContain("{t('circleInvites.loadFailed')}{' '}");
    expect(dialog).toContain('onClick={() => void loadInvites(selectedCircle())}');
    expect(dialog).toContain('when={invites().length > 0 || loadFailed()}');
  });

  it('its words, in every language; the hint names the real button, by its own key', () => {
    for (const [locale, dict] of Object.entries({ en, de, es, fr, ja, ko, pt, zh })) {
      const ci = (dict as { circleInvites?: Record<string, string> }).circleInvites ?? {};
      expect(typeof ci.loadFailed, `${locale} circleInvites.loadFailed`).toBe('string');
      expect(typeof ci.noInvitesHint, `${locale} circleInvites.noInvitesHint`).toBe('string');
      // Every language names the button by its label, put in once.
      expect(ci.noInvitesHint.split('{invite}').length - 1, `${locale} circleInvites.noInvitesHint`).toBe(1);
      const c = (dict as { circles?: Record<string, string> }).circles ?? {};
      const common = (dict as { common?: Record<string, string> }).common ?? {};
      for (const [key, value] of [['circles.inviteShort', c.inviteShort], ['circles.privacyShort', c.privacyShort], ['common.more', common.more]] as const) {
        expect(typeof value, `${locale} ${key}`).toBe('string');
      }
    }
    expect((en as { circleInvites: Record<string, string> }).circleInvites.noInvitesHint).not.toContain('circle menu');
    // The button's label is put in, so the hint can't name an old one again.
    expect((en as { circleInvites: Record<string, string> }).circleInvites.noInvitesHint).toBe("To invite someone, use “{invite}” above the circle's member list.");
    expect(dialog).toContain("{t('circleInvites.noInvitesHint', { invite: t('circles.inviteShort') })}");
    expect((en as { circles: Record<string, string> }).circles.inviteShort).toBe('Invite');
    expect(map).toContain("<span>{t('circles.inviteShort')}</span>");
  });
});
