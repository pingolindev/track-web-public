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
import { MARKER_COLORS, markerColorName } from './markerColors';
import { readCode } from './readCode.fixture';

/**
 * Theme, Marker Color and Marker Icon are real controls. As clickable divs the
 * keyboard would never reach them and a screen reader wouldn't call them
 * controls, and each colour swatch needs a name of its own.
 */

const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
const css = readCode(join(__dirname, '..', 'index.css'));

describe('every marker colour has a name', () => {
  it('each of the 24 swatches has a name of its own', () => {
    expect(MARKER_COLORS).toHaveLength(24);
    const names = MARKER_COLORS.map((c) => markerColorName(c));
    expect(names.filter((n) => !n)).toEqual([]);
    expect(new Set(names).size).toBe(MARKER_COLORS.length);
  });

  it('the name ignores the hex\'s case; a colour from outside the list has none', () => {
    expect(markerColorName('#7c4dff')).toBe('Violet');
    expect(markerColorName('#7C4DFF')).toBe('Violet');
    expect(markerColorName('#123456')).toBeNull();
  });
});

describe('the settings rows are buttons', () => {
  it('Theme, Marker Color and Marker Icon are buttons, not clickable divs', () => {
    expect(page).not.toMatch(/<div[^>]*class="settings-quick-item clickable"/);
    expect(page.match(/<button\s+type="button"\s+class="settings-quick-item clickable"/g)).toHaveLength(3);
  });

  it('the display name opens its editor from a button named "Display Name" and the name', () => {
    expect(page).not.toMatch(/<div class="settings-quick-value" onClick=/);
    expect(page).toContain(
      '<button type="button" class="settings-quick-value" aria-labelledby="display-name-label display-name-value" onClick={() => {',
    );
    expect(page).toContain(`<span class="settings-quick-label" id="display-name-label">{t('settings.displayName')}</span>`);
    expect(page).toContain(`<span id="display-name-value">{displayName() || t('settings.noDisplayName')}</span>`);
    const at = css.indexOf('button.settings-quick-value {');
    expect(at).toBeGreaterThan(-1);
    const rule = css.slice(at, css.indexOf('}', at));
    for (const line of ['padding: 0;', 'border: none;', 'background: none;', 'font-family: inherit;']) expect(rule).toContain(line);
    // Its 13px and its colour come from .settings-quick-value; a `font:` or `color:` here would beat them.
    expect(rule).not.toMatch(/\n\s*(font|color):/);
  });

  it('the two pickers say whether they are open', () => {
    expect(page).toContain('aria-expanded={colorPickerExpanded()}');
    expect(page).toContain('aria-expanded={iconPickerExpanded()}');
  });

  it('each swatch and icon has a name and says whether it is the chosen one', () => {
    expect(page).toContain('aria-label={markerColorName(color) ?? color}');
    expect(page).toContain("aria-pressed={markerColor() === color || (!markerColor() && color === '#6d4aff')}");
    expect(page).toContain('aria-label={icon.label}');
    expect(page).toContain("aria-pressed={(markerIcon() === icon.id) || (!markerIcon() && icon.id === 'initials')}");
  });

  it('each picker row reads out what is chosen now', () => {
    expect(page).toContain("<span class=\"visually-hidden\">{markerColorName(markerColor() || '#6d4aff')}</span>");
    expect(page).toContain("<span class=\"visually-hidden\">{MARKER_ICONS.find(i => i.id === (markerIcon() || 'initials'))?.label}</span>");
  });

  it('a row keeps its own look: no button border or background, the full width', () => {
    const at = css.indexOf('button.settings-quick-item {');
    expect(at).toBeGreaterThan(-1);
    const rule = css.slice(at, css.indexOf('}', at));
    for (const line of ['width: 100%;', 'border: none;', 'background: none;', 'font: inherit;', 'color: inherit;']) {
      expect(rule).toContain(line);
    }
  });
});
