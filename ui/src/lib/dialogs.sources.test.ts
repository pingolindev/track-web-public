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
import { readdirSync } from 'fs';
import { join } from 'path';
import { readCode } from './readCode.fixture';

/**
 * Every overlay holds the one Dialog (components/Dialog.tsx), named by its
 * title, with the dialog role and focus inside it, closing on Escape the way
 * its backdrop does, except the two that want an explicit answer. A bare `<div
 * class="modal">` would have no role or name, leave focus on the page behind
 * and ignore Escape. lib/dialogFocus.test.ts has the Tab rules.
 */

const SRC = join(__dirname, '..');
const read = (rel: string) => readCode(join(SRC, rel));
const files = [
  ...readdirSync(join(SRC, 'components')).filter((f) => f.endsWith('.tsx')).map((f) => `components/${f}`),
  'pages/MapView.tsx',
];

describe('every modal is a dialog', () => {
  it('no bare `<div class="modal…">` is left (the Dialog\'s own comment quotes one)', () => {
    const bare = files.filter((f) => f !== 'components/Dialog.tsx')
      .filter((f) => /<div\s+class="modal[ "]/.test(read(f)) || /<div\s*\n\s*class="modal[ "]/.test(read(f)));
    expect(bare).toEqual([]);
  });

  it('each overlay holds a Dialog right inside it, named by its title', () => {
    let overlays = 0;
    for (const f of files) {
      const lines = read(f).split('\n');
      lines.forEach((l, i) => {
        if (!/class="(modal|consent)-overlay"/.test(l)) return;
        overlays++;
        const next = lines.slice(i + 1, i + 3).join('\n');
        expect(next, `${f}:${i + 1}`).toMatch(/<Dialog [^>]*labelledBy=/);
      });
    }
    // 25 component modals (privacy zones the 23rd, reports the 24th, a minor's location choice the 25th), the
    // consent notice, and MapView's eight confirmations (deleting my locations in a circle the eighth).
    expect(overlays).toBe(34);
  });

  it('Escape closes each one as its backdrop does, except the two that want an explicit answer', () => {
    const noEscape = ['components/MembershipQuestionModal.tsx', 'components/LocationConsentModal.tsx'];
    for (const f of files) {
      for (const tag of read(f).match(/<Dialog [^>]*>/g) ?? []) {
        if (noEscape.includes(f)) expect(tag, f).not.toContain('onEscape=');
        else expect(tag, f).toContain('onEscape=');
      }
    }
    expect(read('components/PlaceCreateModal.tsx')).toContain('onEscape={() => props.onClose()}');
    expect(read('components/PlaceEditModal.tsx')).toContain('onEscape={handleClose}');
  });

  it('the page-wide Escape list names "New place" too', () => {
    expect(read('pages/MapView.tsx')).toContain('[showPlaceCreateModal, setShowPlaceCreateModal],');
  });
});

describe('what the Dialog does (source)', () => {
  const dialog = read('components/Dialog.tsx');

  it('a modal dialog, named, that can hold focus itself', () => {
    expect(dialog).toContain('role="dialog"');
    expect(dialog).toContain('aria-modal="true"');
    expect(dialog).toContain('aria-labelledby={own.labelledBy}');
    expect(dialog).toContain('tabIndex={-1}');
  });

  it('focus moves in when it opens and back to what had it when it closes', () => {
    expect(dialog).toContain('opener = document.activeElement;');
    expect(dialog).toContain("const first = el.querySelector<HTMLElement>('[autofocus], [data-autofocus]');");
    expect(dialog).toContain('(first ?? el).focus({ preventScroll: true });');
    expect(dialog).toContain('if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });');
  });

  it('Escape closes it and goes no further, even in a dialog that wants an answer; Tab stays inside', () => {
    expect(dialog).toContain('on:keydown={onKeyDown}');
    const esc = dialog.slice(dialog.indexOf("if (e.key === 'Escape') {"), dialog.indexOf("if (e.key !== 'Tab') return;"));
    // Stopped before anything else: with no onEscape (the notice over "Create circle"), MapView's list must not
    // close the modal under it.
    expect(esc.indexOf('e.stopPropagation();')).toBeGreaterThan(-1);
    expect(esc.indexOf('e.stopPropagation();')).toBeLessThan(esc.indexOf('own.onEscape?.();'));
    expect(esc).not.toMatch(/if \(!own\.onEscape\) return;/);
    expect(dialog).toContain('const to = wrapFocus(items, document.activeElement as HTMLElement | null, e.shiftKey);');
  });

  it('a dialog with no onEscape takes Escape page-wide while open, in the capture phase, and gives it back on closing', () => {
    const guard = dialog.slice(dialog.indexOf('  if (!own.onEscape) {'), dialog.indexOf('  const onKeyDown'));
    // Its own pair of listeners (lib/dialogFocus answerOnlyListeners: Escape
    // swallowed, a backdrop press holding focus), attached while it is open.
    expect(guard).toContain('const guard = answerOnlyListeners((target) => el.contains(target as Node));');
    expect(guard).toContain('onMount(() => guard.attach(document));');
    expect(guard).toContain('onCleanup(() => guard.detach(document));');
    expect(dialog).toContain("import { FOCUSABLE, answerOnlyListeners, wrapFocus } from '../lib/dialogFocus';");
  });

  it('a click inside never reaches the backdrop', () => {
    expect(dialog).toContain('onClick={(e) => e.stopPropagation()}');
  });
});
