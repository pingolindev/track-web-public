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

import { describe, expect, it } from 'vitest';
import { join } from 'path';
import { readCode } from './readCode.fixture';

/**
 * The shared info disclosure carries reference copy for the privacy,
 * place-alert, alert-rule, notification and export dialogs. It is
 * click-operated and sometimes opened inside another dialog, so its page-wide
 * keyboard handling and relationship to the trigger matter.
 */

const source = readCode(join(__dirname, '..', 'components', 'InfoPopover.tsx'));
const css = readCode(join(__dirname, '..', 'index.css'));

describe('InfoPopover accessibility and responsive layout', () => {
  it('every trigger has a contextual name and points at its disclosure', () => {
    expect(source).toContain('aria-label={props.ariaLabel}');
    expect(source).toContain('aria-expanded={open()}');
    expect(source).toContain('aria-controls={panelId}');
    expect(source).toContain('id={panelId}');
    expect(source).toContain('aria-haspopup="dialog"');
  });

  it('the content is a named disclosure with an explicit close control', () => {
    expect(source).toContain('role="dialog"');
    expect(source).toContain('aria-labelledby={titleId}');
    expect(source).toContain('aria-describedby={bodyId}');
    expect(source).toContain("aria-label={t('common.close')}");
    expect(source).toContain('buttonRef?.focus({ preventScroll: true });');
  });

  it('Escape closes this disclosure before the settings dialog behind it', () => {
    expect(source).toContain("document.addEventListener('keydown', handleEsc, true);");
    expect(source).toContain('e.stopPropagation();');
    expect(source).toContain('closeAndRestoreFocus();');
  });

  it('positions from both edges and scrolls long copy instead of running off-screen', () => {
    expect(source).toContain('const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - panel.width - VIEWPORT_MARGIN);');
    expect(source).toContain('const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - panel.height - VIEWPORT_MARGIN);');
    expect(source).toContain('window.innerWidth <= SHEET_BREAKPOINT');
    expect(css).toMatch(/\.info-popover\s*\{[^}]*max-height:\s*calc\(100vh - 16px\);/s);
    expect(css).toMatch(/\.info-popover\s*\{[^}]*overflow-y:\s*auto;/s);
    expect(css).toMatch(/\.info-popover\.is-sheet\s*\{[^}]*inset:\s*auto 8px 8px;/s);
  });

  it('long copy opens as a sheet by its character count, not its array element count', () => {
    // `props.text.length` is the paragraph count for array input, so by it
    // a long multi-paragraph disclosure (the per-category notification
    // note, for one) would wrongly stay a popover on viewports wider than
    // SHEET_BREAKPOINT.
    const open = source.slice(source.indexOf('const openDisclosure = () => {'), source.indexOf('setSheet(isSheet);'));
    expect(open).toContain('paragraphs().reduce((total, paragraph) => total + paragraph.length, 0)');
    expect(open).not.toContain('props.text.length > LONG_COPY');
  });

  it('the click target clears the WCAG 2.2 24px minimum', () => {
    expect(css).toMatch(/\.info-popover-button\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px;/s);
    expect(css).toMatch(/@media \(pointer: coarse\)\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px;/s);
  });
});
