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
import { prefersReducedMotion, revealFirstFailure, type FailureRoot, type Revealable } from './revealFailure';

/**
 * A save that leaves the place dialog open brings its first failure message
 * into view.
 */

const element = () => ({ scrollIntoView: vi.fn<(options: ScrollIntoViewOptions) => void>() });
const rootWith = (el: Revealable | null) => ({ querySelector: vi.fn<FailureRoot['querySelector']>(() => el) });

describe('revealFirstFailure', () => {
  it('a refused save: scrollIntoView on the message element, the least scroll, smoothly', () => {
    const message = element();
    const root = rootWith(message);
    expect(revealFirstFailure(root, '[data-testid="place-alerts-waiting"]', false)).toBe(message);
    expect(root.querySelector).toHaveBeenCalledWith('[data-testid="place-alerts-waiting"]');
    expect(message.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(message.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' });
  });

  it('reduced motion: no smooth scroll', () => {
    const message = element();
    revealFirstFailure(rootWith(message), '.x', true);
    expect(message.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'auto' });
  });

  it('no message, or no dialog: nothing scrolls', () => {
    expect(revealFirstFailure(rootWith(null), '.x', false)).toBeNull();
    expect(revealFirstFailure(undefined, '.x', false)).toBeNull();
  });
});

describe('prefersReducedMotion', () => {
  it('reads the person\'s setting', () => {
    const asked = vi.fn(() => ({ matches: true }));
    expect(prefersReducedMotion({ matchMedia: asked })).toBe(true);
    expect(asked).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
    expect(prefersReducedMotion({ matchMedia: () => ({ matches: false }) })).toBe(false);
  });

  it('false where it can\'t be read', () => {
    expect(prefersReducedMotion(undefined)).toBe(false);
    expect(prefersReducedMotion({})).toBe(false);
    expect(prefersReducedMotion({ matchMedia: () => { throw new Error('no'); } })).toBe(false);
  });
});
