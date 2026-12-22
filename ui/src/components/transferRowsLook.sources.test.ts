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
import { join } from 'node:path';
import { readCode } from '../lib/readCode.fixture';

/**
 * The transfer dialog's rows are radio buttons in labels, inside a
 * .form-group, whose rules for inputs and labels would style them: the radio
 * would take `width: 100%` with padding, border and background and fill the
 * row, leaving no room for a name, avatar or reason, and the label would
 * take the form's 13px caption type. The rows' own rules reset both, and
 * must keep winning (higher specificity than `.form-group input`).
 */
const css = readCode(join(__dirname, '..', 'index.css'));
const rule = (selector: string) => {
  const i = css.indexOf(`${selector} {`);
  expect(i, selector).toBeGreaterThan(-1);
  return css.slice(i, css.indexOf('}', i));
};

describe('the transfer rows look like rows, not form fields', () => {
  it('the form\'s input rule is what the radio must undo', () => {
    const input = rule('.form-group input');
    expect(input).toContain('width: 100%;');
    expect(input).toContain('padding: 12px 16px;');
  });

  it('the radio is its own size, with no padding, border or background', () => {
    const radio = rule('.transfer-ownership-modal .member-select-radio');
    for (const decl of ['flex: 0 0 auto;', 'width: 18px;', 'height: 18px;', 'padding: 0;', 'border: none;', 'background: none;', 'margin: 0;']) {
      expect(radio, decl).toContain(decl);
    }
    expect(rule('.transfer-ownership-modal .member-select-radio:focus')).toContain('box-shadow: none;');
    expect(rule('.transfer-ownership-modal .member-select-radio:focus-visible')).toContain('outline: 2px solid var(--accent-color);');
  });

  it('the row is not the form\'s caption label', () => {
    const row = rule('.transfer-ownership-modal .member-select-item');
    expect(row).toContain('display: flex;');
    expect(row).toContain('font-size: inherit;');
    expect(row).toContain('font-weight: inherit;');
  });
});
