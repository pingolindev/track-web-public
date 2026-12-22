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
 * A member deletes their own locations in one circle, from the circle's menu, and as an option of
 * leaving it. A Child Account's go when it leaves (the server does it), so it is told rather than
 * asked.
 */

const mapView = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
const LANGS = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'] as const;
const KEYS = ['eraseMine', 'eraseTitle', 'eraseBody', 'eraseConfirm', 'eraseDone', 'eraseFailed', 'eraseTooMany', 'leaveAlsoErase', 'leaveChildErased'];
const locale = (lang: string) =>
  JSON.parse(readCode(join(__dirname, 'i18n', 'locales', `${lang}.json`))) as { circles: Record<string, string> };

describe('deleting my locations in a circle', () => {
  it("the circle's menu opens the confirm, and the confirm calls the member's own route", () => {
    expect(mapView).toContain("onClick={() => chooseCircleAction(() => openCircleDialog(setShowEraseConfirm))}");
    expect(mapView).toContain('{t(\'circles.eraseMine\')}');
    expect(mapView).toContain('apiFetch(`/api/v1/users/me/circles/${circleId}/locations`, {\n        method: \'DELETE\',');
    expect(mapView).toContain("setEraseError(response.status === 429 ? t('circles.eraseTooMany') : t('circles.eraseFailed'));");
    expect(mapView).toContain("notificationsStore.showToast(t('circles.eraseDone'), undefined, 'success');");
  });

  it('leaving can ask for it in the same call, for an adult only; a child is told theirs go', () => {
    expect(mapView).toContain('const erase = eraseOnLeave() && !isChildAccount();');
    expect(mapView).toContain("`/api/v1/circles/${circleId}/leave${erase ? '?erase_locations=true' : ''}`");
    expect(mapView).toContain("const isChildAccount = (): boolean => authStore.user()?.minor != null;");
    expect(mapView).toContain("fallback={<p class=\"hint-text\">{t('circles.leaveChildErased')}</p>}");
    expect(mapView).toContain("<span>{t('circles.leaveAlsoErase')}</span>");
  });

  it('the words, in English as written', () => {
    const en = locale('en').circles;
    expect(en.eraseMine).toBe('Delete my locations in this circle');
    expect(en.eraseTitle).toBe('Delete your locations?');
    expect(en.eraseBody).toBe('This deletes your location history and last location in this circle. Sharing goes on as before.');
    expect(en.leaveAlsoErase).toBe('Also delete my locations in this circle');
    expect(en.leaveChildErased).toBe('Your locations in this circle are deleted when you leave.');
  });

  it('every word is in all eight languages, translated', () => {
    const en = locale('en').circles;
    for (const lang of LANGS.filter((l) => l !== 'en')) {
      const c = locale(lang).circles;
      for (const key of KEYS) {
        expect(c[key], `${lang} ${key}`).toBeTruthy();
        expect(c[key], `${lang} ${key}`).not.toBe(en[key]);
      }
    }
  });
});
