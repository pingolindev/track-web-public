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
 * Small accessibility and id rules, each pinned where it lives.
 */

const read = (...p: string[]) => readCode(join(__dirname, '..', ...p));

describe('sign-out and the install hint', () => {
  it('a toast\'s dismiss button is named, and its × is not read out as "times"', () => {
    const toast = read('components', 'ToastContainer.tsx');
    expect(toast).toContain('class="toast-dismiss"\n              aria-label={t(\'common.dismiss\')}');
    expect(toast).toContain('<span aria-hidden="true">&times;</span>');
  });

  it('a destination\'s owner is matched by canonical id, never by spelling', () => {
    const dialog = read('components', 'DestinationModal.tsx');
    expect(dialog).not.toContain('dest.userId === props.currentUserId');
    expect(dialog).not.toContain('m.id === dest.userId');
    expect(dialog).toContain('if (sameId(dest.userId, props.currentUserId)) {');
    expect(dialog).toContain('<Show when={sameId(dest.userId, props.currentUserId)}>');
  });

  it('Sign out is named by its words: no title, the glyph hidden, 44 px on a phone', () => {
    const page = read('pages', 'MapView.tsx');
    const css = read('index.css');
    const row = page.slice(page.indexOf('<div class="user-row">'), page.indexOf('<nav class="legal-links"'));
    expect(row).toContain('<button type="button" class="signout-btn" onClick={handleLogout}>');
    expect(row).toContain("<span>{t('auth.signOut')}</span>");
    expect(row).not.toContain("title={t('auth.signOut')}");
    expect(row.match(/<svg(?![^>]*aria-hidden="true")/g)).toBeNull();
    // The truncated address may carry its full self as a title.
    expect(row).toContain('<div class="user-details" title={user?.email}>');
    const phone = css.slice(css.indexOf('@media (max-width: 600px) {\n  .icon-btn,'), css.indexOf('\n}\n.icon-btn svg {'));
    expect(phone).toContain('  .signout-btn { min-height: 44px; }');
  });

  it('the install hint wraps as two even lines', () => {
    const css = read('index.css');
    const rule = css.slice(css.indexOf('.self-tracking-empty .hint {'), css.indexOf('}', css.indexOf('.self-tracking-empty .hint {')));
    expect(rule).toContain('text-wrap: balance;');
  });
});
