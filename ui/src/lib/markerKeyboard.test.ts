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

import { describe, it, expect, vi } from 'vitest';
import { makeMarkerKeyboardReachable } from './markerKeyboard';

/**
 * Map markers are reachable from the keyboard. No DOM in these tests, so a
 * fake element stands in: it records attributes and listeners, and `click()`
 * is what the marker's own click listener would receive.
 */
function fakeMarker() {
  const attrs = new Map<string, string>();
  const listeners = new Map<string, (e: unknown) => void>();
  const el = {
    tabIndex: -1,
    setAttribute: (k: string, v: string) => void attrs.set(k, v),
    addEventListener: (type: string, fn: (e: unknown) => void) => void listeners.set(type, fn),
    click: vi.fn(),
  };
  const key = (k: string) => {
    const e = { key: k, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    listeners.get('keydown')!(e);
    return e;
  };
  return { el, attrs, key };
}

describe('makeMarkerKeyboardReachable', () => {
  it('puts the marker in the Tab order as a button', () => {
    const { el, attrs } = fakeMarker();
    makeMarkerKeyboardReachable(el as unknown as HTMLElement);
    expect(el.tabIndex).toBe(0);
    expect(attrs.get('role')).toBe('button');
  });

  it('Enter and Space do what a click does, once, and the map never sees the key', () => {
    const { el, key } = fakeMarker();
    makeMarkerKeyboardReachable(el as unknown as HTMLElement);
    for (const k of ['Enter', ' ']) {
      el.click.mockClear();
      const e = key(k);
      expect(el.click, k).toHaveBeenCalledTimes(1);
      expect(e.preventDefault, k).toHaveBeenCalled();
      expect(e.stopPropagation, k).toHaveBeenCalled();
    }
  });

  it('other keys are left alone: Tab moves on, arrows still pan the map', () => {
    const { el, key } = fakeMarker();
    makeMarkerKeyboardReachable(el as unknown as HTMLElement);
    for (const k of ['Tab', 'ArrowLeft', 'Escape', 'a']) {
      const e = key(k);
      expect(el.click, k).not.toHaveBeenCalled();
      expect(e.preventDefault, k).not.toHaveBeenCalled();
      expect(e.stopPropagation, k).not.toHaveBeenCalled();
    }
  });
});
