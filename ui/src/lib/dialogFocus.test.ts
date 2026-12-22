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
import { FOCUSABLE, answerOnlyListeners, holdFocusOnOutsidePress, swallowEscape, wrapFocus } from './dialogFocus';

/** Tab and Shift+Tab stay inside an open dialog (components/Dialog.tsx). */
describe('keyboard focus stays in an open dialog', () => {
  const items = ['close', 'name', 'save'];

  it('Tab from the last item goes back to the first; Shift+Tab from the first goes to the last', () => {
    expect(wrapFocus(items, 'save', false)).toBe('close');
    expect(wrapFocus(items, 'close', true)).toBe('save');
  });

  it('a move that stays inside is left to the browser', () => {
    expect(wrapFocus(items, 'close', false)).toBeNull();
    expect(wrapFocus(items, 'name', false)).toBeNull();
    expect(wrapFocus(items, 'name', true)).toBeNull();
    expect(wrapFocus(items, 'save', true)).toBeNull();
  });

  it('from the dialog itself (where focus lands when it opens) or from outside, back to the first (Shift: the last)', () => {
    expect(wrapFocus(items, null, false)).toBe('close');
    expect(wrapFocus(items, 'the map behind it', false)).toBe('close');
    expect(wrapFocus(items, 'the map behind it', true)).toBe('save');
  });

  it('one item: Tab and Shift+Tab keep it', () => {
    expect(wrapFocus(['ok'], 'ok', false)).toBe('ok');
    expect(wrapFocus(['ok'], 'ok', true)).toBe('ok');
  });

  it('nothing focusable: nothing to move to', () => {
    expect(wrapFocus([], null, false)).toBeNull();
  });

  it('what counts as focusable: links, enabled controls, and positive tab stops, never a disabled one', () => {
    expect(FOCUSABLE).toContain('a[href]');
    expect(FOCUSABLE).toContain('button:not([disabled])');
    expect(FOCUSABLE).toContain('input:not([disabled]):not([type="hidden"])');
    expect(FOCUSABLE).toContain('select:not([disabled])');
    expect(FOCUSABLE).toContain('textarea:not([disabled])');
    expect(FOCUSABLE).toContain('[tabindex]:not([tabindex="-1"])');
  });
});

describe('a dialog that wants an answer takes Escape from the whole page', () => {
  const key = (k: string) => {
    const calls: string[] = [];
    return { e: { key: k, stopPropagation: () => calls.push('stop'), preventDefault: () => calls.push('prevent') }, calls };
  };

  it('Escape goes no further and does nothing', () => {
    const { e, calls } = key('Escape');
    swallowEscape(e);
    expect(calls).toEqual(['stop', 'prevent']);
  });

  it('a press outside it (its backdrop) keeps focus where it was; one inside moves it as usual', () => {
    let prevented = 0;
    const e = { preventDefault: () => { prevented += 1; } };
    holdFocusOnOutsidePress(e, false);
    expect(prevented).toBe(1);
    holdFocusOnOutsidePress(e, true);
    expect(prevented).toBe(1);
  });

  const escape = () => {
    const e = new Event('keydown', { cancelable: true });
    Object.defineProperty(e, 'key', { value: 'Escape' });
    return e;
  };

  /**
   * The DOM's rule, as a browser keeps it: one registration per (type,
   * function, capture); adding the same again does nothing, and removing it
   * removes the one. (Node's own EventTarget doesn't remove a capture listener
   * by `true`, so it can't stand in here.)
   */
  class SpecTarget {
    private list: Array<{ type: string; fn: (e: Event) => void; capture: boolean }> = [];
    addEventListener(type: string, fn: (e: Event) => void, capture?: boolean) {
      if (!this.list.some((l) => l.type === type && l.fn === fn && l.capture === !!capture)) this.list.push({ type, fn, capture: !!capture });
    }
    removeEventListener(type: string, fn: (e: Event) => void, capture?: boolean) {
      this.list = this.list.filter((l) => !(l.type === type && l.fn === fn && l.capture === !!capture));
    }
    dispatch(e: Event) {
      for (const l of this.list.filter((x) => x.type === e.type)) l.fn(e);
    }
  }

  it('two such dialogs open at once each keep their own: close one, Escape is still taken; close both, it passes', () => {
    const doc = new SpecTarget();
    const notice = answerOnlyListeners(() => false);
    const question = answerOnlyListeners(() => false);
    question.attach(doc as unknown as EventTarget);
    notice.attach(doc as unknown as EventTarget);
    notice.detach(doc as unknown as EventTarget);
    const first = escape();
    doc.dispatch(first);
    expect(first.defaultPrevented).toBe(true);
    question.detach(doc as unknown as EventTarget);
    const second = escape();
    doc.dispatch(second);
    expect(second.defaultPrevented).toBe(false);
  });

  it('both listeners in the capture phase, added and removed alike; a press outside is held, one inside isn\'t', () => {
    const calls: string[] = [];
    const doc = {
      addEventListener: (type: string, _f: unknown, capture?: boolean) => calls.push(`add ${type} ${capture}`),
      removeEventListener: (type: string, _f: unknown, capture?: boolean) => calls.push(`remove ${type} ${capture}`),
    };
    const guard = answerOnlyListeners(() => false);
    guard.attach(doc);
    guard.detach(doc);
    expect(calls).toEqual(['add keydown true', 'add mousedown true', 'remove keydown true', 'remove mousedown true']);
    const target = new SpecTarget();
    let inside = false;
    answerOnlyListeners(() => inside).attach(target as unknown as EventTarget);
    const outsidePress = new Event('mousedown', { cancelable: true });
    target.dispatch(outsidePress);
    expect(outsidePress.defaultPrevented).toBe(true);
    inside = true;
    const insidePress = new Event('mousedown', { cancelable: true });
    target.dispatch(insidePress);
    expect(insidePress.defaultPrevented).toBe(false);
  });

  it('every other key passes untouched', () => {
    for (const k of ['Tab', 'Enter', ' ', 'Esc', 'escape', 'a']) {
      const { e, calls } = key(k);
      swallowEscape(e);
      expect(calls, k).toEqual([]);
    }
  });
});
