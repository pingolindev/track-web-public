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
import { drawMarkerFace, updateMarkerFace, type MarkerFace } from './markerFace';

/**
 * What a marker holds: the picture, or the letters. No DOM in these tests, so a
 * stand-in element records what is put into it and how often: a marker is
 * updated in place on every poll, and an update that changes nothing must touch
 * nothing.
 */

class FakeImg {
  className = '';
  alt = 'unset';
  draggable = true;
  src = '';
  classList = {
    toggle: (name: string, on: boolean) => {
      const names = new Set(this.className.split(' ').filter(Boolean));
      if (on) names.add(name);
      else names.delete(name);
      this.className = [...names].join(' ');
      return on;
    },
  };
}

function marker() {
  let text: string | null = null;
  let child: FakeImg | null = null;
  const el = {
    writes: 0,
    get textContent() { return text; },
    set textContent(value: string | null) { text = value; child = null; el.writes++; },
    replaceChildren: (img: unknown) => { child = img as FakeImg; text = null; el.writes++; },
    querySelector: (selector: string) => (selector === '.avatar-picture' ? child : null),
    get img() { return child; },
  };
  const doc = { createElement: (tag: string) => { expect(tag).toBe('img'); return new FakeImg(); } };
  return {
    el,
    draw: (face: MarkerFace) => drawMarkerFace(el as unknown as HTMLElement, face, doc as unknown as Document),
    update: (applied: MarkerFace, next: MarkerFace) => updateMarkerFace(el as unknown as HTMLElement, applied, next, doc as unknown as Document),
  };
}

describe('a new marker\'s face', () => {
  it('the letters when there is no picture', () => {
    for (const picture of [null, undefined, '']) {
      const m = marker();
      m.draw({ content: 'AL', picture });
      expect([m.el.textContent, m.el.img]).toEqual(['AL', null]);
    }
  });

  it('the picture when there is one: decorative (the marker\'s label names it), and not to be dragged off', () => {
    const m = marker();
    m.draw({ content: 'AL', picture: 'blob:x', gray: false });
    expect(m.el.textContent).toBeNull();
    expect({ ...m.el.img, classList: undefined }).toEqual({ className: 'avatar-picture', alt: '', draggable: false, src: 'blob:x', classList: undefined });
  });

  it('gray when the location isn\'t live', () => {
    const m = marker();
    m.draw({ content: 'AL', picture: 'blob:x', gray: true });
    expect(m.el.img!.className).toBe('avatar-picture not-live');
  });
});

describe('a marker brought up to date', () => {
  const LETTERS: MarkerFace = { content: 'AL', picture: null, gray: false };
  const SHOWN: MarkerFace = { content: 'AL', picture: 'blob:x', gray: false };
  const start = (face: MarkerFace) => {
    const m = marker();
    m.draw(face);
    const applied = { ...face };
    m.el.writes = 0;
    return { m, applied };
  };

  it('nothing changed: nothing touched', () => {
    for (const face of [LETTERS, SHOWN, { ...SHOWN, gray: true }]) {
      const { m, applied } = start(face);
      const img = m.el.img;
      m.update(applied, { ...face });
      expect(m.el.writes).toBe(0);
      expect(m.el.img).toBe(img);
    }
  });

  it('a picture arrives, changes, and goes', () => {
    const { m, applied } = start(LETTERS);
    m.update(applied, SHOWN);
    expect(m.el.img!.src).toBe('blob:x');
    m.update(applied, { ...SHOWN, picture: 'blob:y' });
    expect(m.el.img!.src).toBe('blob:y');
    m.update(applied, LETTERS);
    expect([m.el.img, m.el.textContent]).toEqual([null, 'AL']);
    expect(m.el.writes).toBe(3);
  });

  it('live to not live and back: the same picture, its gray alone', () => {
    const { m, applied } = start(SHOWN);
    const img = m.el.img!;
    m.update(applied, { ...SHOWN, gray: true });
    expect(img.className).toBe('avatar-picture not-live');
    m.update(applied, SHOWN);
    expect(img.className).toBe('avatar-picture');
    expect(m.el.img).toBe(img);
    expect(m.el.writes).toBe(0);
  });

  it('letters that change under a picture are drawn when the picture goes', () => {
    const { m, applied } = start(SHOWN);
    m.update(applied, { ...SHOWN, content: 'AD' });
    expect(m.el.writes, 'the picture stays as it is').toBe(0);
    m.update(applied, { content: 'AD', picture: null, gray: true });
    expect(m.el.textContent).toBe('AD');
  });

  it('a picture that comes back comes in its gray', () => {
    const { m, applied } = start({ ...LETTERS, gray: true });
    m.update(applied, { ...SHOWN, gray: true });
    expect(m.el.img!.className).toBe('avatar-picture not-live');
  });

  it('an emoji changes as letters do', () => {
    const { m, applied } = start({ content: '🦊', picture: null });
    m.update(applied, { content: '🐼', picture: null });
    expect(m.el.textContent).toBe('🐼');
  });
});
