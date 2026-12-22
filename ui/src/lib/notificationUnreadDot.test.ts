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
import { resolve } from 'path';
import { readCode } from './readCode.fixture';

/**
 * The bell's unread dot moves with its row.
 *
 * `.notification-item.unread::before` is absolutely positioned, so it belongs
 * to its row only while the row is its containing block. Without `position:
 * relative` on `.notification-item` the nearest positioned ancestor is the
 * fixed `.notification-center`: every unread row's dot stacks at the panel's
 * middle, and none scrolls with `.notification-list`. The node test run has no
 * layout, so this pins the rules.
 */
const CSS = readCode(resolve(__dirname, '../index.css'));

/** The declarations of the top-level rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = CSS.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  expect(m, selector).not.toBeNull();
  return m![1];
}

describe('the bell\'s unread dot belongs to its row', () => {
  it('the dot is absolutely positioned at the left of its containing block, at its vertical middle', () => {
    const dot = rule('.notification-item.unread::before');
    expect(dot).toMatch(/position:\s*absolute;/);
    expect(dot).toMatch(/left:\s*4px;/);
    expect(dot).toMatch(/top:\s*50%;/);
    expect(dot).toMatch(/transform:\s*translateY\(-50%\);/);
  });

  it('so each row is its containing block: position: relative on .notification-item', () => {
    expect(rule('.notification-item')).toMatch(/position:\s*relative;/);
  });

  it('nothing else in a row is positioned, so the change moves nothing but the dot', () => {
    for (const sel of ['.notification-delete', '.notification-icon', '.notification-content', '.notification-item.sos', '.notification-item.unread']) {
      expect(rule(sel), sel).not.toMatch(/position:/);
    }
  });
});
