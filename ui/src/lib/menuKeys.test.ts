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
import { menuKeyMove } from './menuKeys';
import { readCode } from './readCode.fixture';

/**
 * The members' actions by name. Invite and Privacy are labelled buttons;
 * the rest is a labelled "More" menu, a real menu for the keyboard.
 */

describe('keys in an open menu', () => {
  it('arrows move and wrap; from no item, Down is the first and Up the last', () => {
    expect(menuKeyMove('ArrowDown', 0, 3)).toBe(1);
    expect(menuKeyMove('ArrowDown', 2, 3)).toBe(0);
    expect(menuKeyMove('ArrowDown', -1, 3)).toBe(0);
    expect(menuKeyMove('ArrowUp', 0, 3)).toBe(2);
    expect(menuKeyMove('ArrowUp', 2, 3)).toBe(1);
    expect(menuKeyMove('ArrowUp', -1, 3)).toBe(2);
    expect(menuKeyMove('Home', 2, 3)).toBe(0);
    expect(menuKeyMove('End', 0, 3)).toBe(2);
  });

  it('Escape and Tab close it; any other key is left alone; an empty menu still closes', () => {
    expect(menuKeyMove('Escape', 1, 3)).toBe('close');
    expect(menuKeyMove('Tab', 1, 3)).toBe('close');
    expect(menuKeyMove('Enter', 1, 3)).toBeNull();
    expect(menuKeyMove('a', 1, 3)).toBeNull();
    expect(menuKeyMove('ArrowDown', -1, 0)).toBeNull();
    expect(menuKeyMove('Escape', -1, 0)).toBe('close');
  });
});

describe('the members\' actions on the map page (source)', () => {
  const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
  const en = JSON.parse(readCode(join(__dirname, 'i18n', 'locales', 'en.json')));
  const header = page.slice(page.indexOf('<div class="section-header members-header">'), page.indexOf('<div class="member-list">'));

  it('Invite, Privacy and More are named by their visible words, with no title; the glyphs are hidden', () => {
    expect(header).toContain("<span>{t('circles.inviteShort')}</span>");
    expect(header).toContain("<span>{t('circles.privacyShort')}</span>");
    expect(header).toContain("<span>{t('common.more')}</span>");
    expect(header).not.toContain('title=');
    expect(header.match(/<svg(?![^>]*aria-hidden="true")/g)).toBeNull();
    expect([en.circles.inviteShort, en.circles.privacyShort, en.common.more]).toEqual(['Invite', 'Privacy', 'More']);
  });

  it('More says it opens a menu and whether it is open; the menu is a menu of named items, Leave or Delete last behind its confirm', () => {
    expect(header).toContain('aria-haspopup="menu"');
    expect(header).toContain('aria-expanded={circleMenuOpen()}');
    expect(header).toContain('role="menu" aria-label={t(\'common.more\')} ref={circleMenuEl} on:keydown={onCircleMenuKey}');
    expect(header.match(/role="menuitem"/g)).toHaveLength(6);
    // A member who doesn't own the circle reports its name from here; its owner renames it instead.
    expect(header).toContain("<Show when={!isOwnerOfSelectedCircle() && !getSelectedCircleObj()?.nameWithheld}>\n                          <button\n                            type=\"button\"\n                            role=\"menuitem\"\n                            class=\"context-menu-item\"");
    expect(header).toContain("{t('reports.reportCircleName')}");
    // Deleting my locations in this circle, for every member, in red with Leave and Delete.
    expect(header).toContain('<button type="button" role="menuitem" class="context-menu-item danger" onClick={() => chooseCircleAction(() => openCircleDialog(setShowEraseConfirm))}>');
    // Leave and Delete in red, under a rule only when something stands above them.
    expect(header).toContain('<button type="button" role="menuitem" class="context-menu-item danger" onClick={() => chooseCircleAction(() => openCircleDialog(setShowLeaveConfirm))}>');
    expect(header).toContain('<button type="button" role="menuitem" class="context-menu-item danger" onClick={() => chooseCircleAction(() => openCircleDialog(setShowDeleteConfirm))}>');
    expect(header).toContain('<Show when={mayManageMembersOfSelectedCircle() || isOwnerOfSelectedCircle()}>\n                          <div class="context-menu-divider" role="separator" />');
  });

  it('they wrap under the heading rather than truncate, and take 44 px on a phone', () => {
    const css = readCode(join(__dirname, '..', 'index.css'));
    expect(page).toContain('<div class="section-header members-header">');
    expect(css).toContain('.members-header {\n  flex-wrap: wrap;');
    expect(css).toContain('.members-header .section-actions {\n  flex-wrap: wrap;');
    const phone = css.slice(css.indexOf('@media (max-width: 600px) {\n  .icon-btn,'), css.indexOf('\n}\n.icon-btn svg {'));
    expect(phone).toContain('  .section-action-btn { min-height: 44px; }');
  });

  it('the menu takes focus, closes on Escape, Tab, an outside press, a change of circle and the sidebar closing, and gives focus back to More', () => {
    const fns = page.slice(page.indexOf('const [circleMenuOpen, setCircleMenuOpen] = createSignal(false);'), page.indexOf('if (!showNotificationCenter()) return;'));
    expect(fns).toContain('queueMicrotask(() => {\n      circleMenuEl?.scrollIntoView({ block: \'nearest\' });\n      circleMenuItems()[0]?.focus();\n    });');
    expect(fns).toContain('const to = menuKeyMove(e.key, items.indexOf(document.activeElement as HTMLButtonElement), items.length);');
    expect(fns).toContain("if (to === 'close') closeCircleMenu(true);");
    expect(fns).toContain('e.stopPropagation();');
    expect(fns).toContain("shouldDismissPopover(e.target as Element | null, ['.circle-actions'])");
    expect(between(page, '<div class="circle-actions">', '<Show when={circleMenuOpen()}>')).toContain('ref={circleMenuToggle}');
    expect(fns).toContain('selectedCircle();\n    sidebarOpen();\n    setCircleMenuOpen(false);');
    expect(fns).toContain('if (refocus) circleMenuToggle?.focus();');
    expect(between(fns, 'const chooseCircleAction = (open: () => void) => {', '};')).toContain('closeCircleMenu(true);\n    open();');
  });
});

describe('the menu opened low in the sidebar', () => {
  const page = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
  const css = readCode(join(__dirname, '..', 'index.css'));

  it('is scrolled wholly into view when it opens, before its first item takes focus', () => {
    // It opens downward inside the sidebar's scroll area (absolute, under More), so near the bottom
    // its last items could be under the footer. Focusing the first item scrolls nothing: that item
    // is already in view.
    expect(between(css, '.circle-actions-menu {', '}')).toContain('position: absolute;');
    const open = between(page, 'if (!circleMenuOpen()) return;', 'const onPointerDown');
    expect(open.indexOf("circleMenuEl?.scrollIntoView({ block: 'nearest' });")).toBeGreaterThan(-1);
    expect(open.indexOf("circleMenuEl?.scrollIntoView({ block: 'nearest' });")).toBeLessThan(open.indexOf('circleMenuItems()[0]?.focus();'));
  });

  it('stops clear of the sidebar\'s "more below" chevron', () => {
    const px = (block: string, prop: string) => Number(new RegExp(`\\n  ${prop}: (-?\\d+)px;`).exec(block)?.[1]);
    const chevron = between(css, '.sidebar-scroll-more {', '}');
    const reach = px(chevron, 'height') + px(chevron, 'bottom');
    expect(reach).toBe(14);
    // Scrolled to while it scales in from 0.95 (fadeInScale), a ~150 px menu ends about 4 px lower than measured.
    expect(between(css, '@keyframes fadeInScale {', '}\n}')).toContain('transform: scale(0.95)');
    expect(px(between(css, '.circle-actions-menu {', '}'), 'scroll-margin-bottom')).toBeGreaterThan(reach + 4);
  });
});

describe('the circle\'s More menu has room for its words', () => {
  const css = readCode(join(__dirname, '..', 'index.css'));

  it('is as wide as its longest line, up to the Members row, against which it is placed', () => {
    // Sized to More's own box, the menu would stay at .context-menu's 180px minimum and wrap its
    // longer lines onto three. Placed against the row (the section's width, the sidebar's 320px
    // less its padding) it is never wider than the sidebar shows, even where More wraps short of
    // the right edge (a German member's).
    const menu = between(css, '.circle-actions-menu {', '}');
    expect(menu).toContain('width: max-content;');
    expect(menu).toContain('max-width: 100%;');
    expect(menu).toContain('right: 0;');
    expect(between(css, '.members-header {', '}')).toContain('position: relative;');
    // Nothing between the row and the menu is positioned, or the menu would size to it.
    expect(between(css, '\n.circle-actions {', '}')).toContain('position: static;');
    expect(css).not.toMatch(/\n\.(circle-actions|section-actions|members-header \.section-actions) \{[^}]*position: (relative|absolute|fixed|sticky)/);
  });
});

function between(src: string, a: string, b: string): string {
  const i = src.indexOf(a);
  expect(i, a).toBeGreaterThan(-1);
  return src.slice(i, src.indexOf(b, i + a.length));
}
