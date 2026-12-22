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
import { readCode } from './readCode.fixture';

/**
 * The sidebar is a flex column: header, `.sidebar-scroll` (flex:
 * 1), and `.sidebar-footer`, inside a `.floating-sidebar` that
 * is `overflow: hidden`. The footer holds the accordion (Alert
 * Rules, Places, Track Settings, Account Settings, the account
 * row), and expanding one of its sections makes it much taller.
 *
 * Two things go wrong then without the rules below, both measured with
 * Track Settings expanded:
 *
 *   1. `.sidebar-scroll { min-height: 0 }` lets the footer
 *      squeeze the scroller to 0px at both viewports. All that is
 *      left is `.sidebar-content`'s 32px of padding, so the "TIME
 *      RANGE" heading sits under the app header with nothing beneath
 *      it (desktop) or scrolls out and leaves a blank band (phone).
 *
 *   2. The footer's automatic minimum size is its content height, so it
 *      grows past the sidebar and `overflow: hidden` cuts the rest off:
 *      825px inside an 868px sidebar on desktop, 846px inside an 812px one
 *      on a phone. Account Settings and the account row can't be reached.
 *
 * Three CSS declarations prevent it, no JS: a floor on the scroller, a
 * shrinkable footer, and panels that absorb the shortfall so the menu rows
 * never move. `splitSidebar` below is the arithmetic that says the floor is
 * big enough to be worth having.
 *
 * The four menus are not in the footer: they end the scroller, after MEMBERS,
 * and the footer is the account row and the legal links alone. The floor and
 * the footer's backstop are for a very short window or a big zoom; the panels
 * don't scroll on their own. The measured numbers below are from a footer that
 * held the menus, the worst case the floor is sized for.
 */

// Comments are stripped first: the selector capture below reaches back to the
// previous `}`, so a rule documented the way this file documents things would
// otherwise carry its whole comment into its own selector and match nothing.
const CSS = readCode(new URL('../index.css', import.meta.url).pathname)
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** Every declaration across all rules whose selector list contains `selector`. */
function declarations(selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(CSS))) {
    const selectors = m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' '));
    if (!selectors.includes(selector)) continue;
    for (const decl of m[2].split(';')) {
      const i = decl.indexOf(':');
      if (i < 0) continue;
      out[decl.slice(0, i).trim()] = decl.slice(i + 1).trim();
    }
  }
  return out;
}

const px = (v: string | undefined) => (v && /^(\d+)px$/.test(v) ? Number(v.slice(0, -2)) : NaN);

/**
 * The CSS flex column split for this sidebar's two elastic children, per the
 * min/max violation pass of the flexbox algorithm.
 *
 * `.sidebar-scroll` is `flex: 1` (basis 0, grow 1) with a `min-height` floor;
 * the footer is `flex: 0 1 auto` (basis = its content) that may now shrink to
 * nothing. Returns what each one actually gets, plus how much of the footer's
 * content has to scroll inside it.
 */
export function splitSidebar(available: number, footerContent: number, scrollFloor: number) {
  // Grow case: the footer fits, the scroller takes what is left.
  let scroll = Math.max(0, available - footerContent);
  let footer = Math.min(footerContent, available);
  // Min-height violation on the scroller: freeze it at the floor and re-run,
  // which is where the footer gives up the room it was taking.
  if (scroll < scrollFloor) {
    scroll = Math.min(scrollFloor, available);
    footer = Math.max(0, available - scroll);
  }
  return { scroll, footer, footerOverflow: Math.max(0, footerContent - footer) };
}

/**
 * Measured with the menus in the footer. `available` is the sidebar minus its
 * header (`.sidebar-scroll` starts 77px below the sidebar's top edge at both
 * sizes).
 */
const DEV = {
  desktop: { viewport: '1440x900', available: 791, footerAtRest: 288, footerExpanded: 825 },
  phone: { viewport: '390x844', available: 735, footerAtRest: 296, footerExpanded: 846 },
};
/** `.sidebar-content`'s vertical padding plus the Time Range section, measured. */
const FIRST_SECTION = 73;
const CONTENT_PADDING = 16;

describe('sidebar layout: an expanded footer section may not eat the scroller', () => {
  it('.sidebar-scroll has a floor, not min-height: 0', () => {
    const floor = px(declarations('.sidebar-scroll')['min-height']);
    expect(floor, '.sidebar-scroll needs a px min-height').not.toBeNaN();
    expect(floor).toBeGreaterThan(0);
  });

  it('the floor keeps the first section whole, so no heading is left orphaned', () => {
    const floor = px(declarations('.sidebar-scroll')['min-height']);
    // Top padding + the section itself. Anything less and "TIME RANGE" is
    // showing with part or none of its content.
    expect(floor).toBeGreaterThanOrEqual(CONTENT_PADDING + FIRST_SECTION);
  });

  it('the footer can shrink below its content and scrolls what does not fit', () => {
    const footer = declarations('.sidebar-footer');
    expect(footer['min-height'], '.sidebar-footer must be allowed to shrink').toBe('0');
    expect(footer['overflow-y']).toBe('auto');
    // One axis auto makes the other auto; a long email address would put
    // a horizontal scrollbar on this sidebar.
    expect(footer['overflow-x']).toBe('hidden');
  });

  it('the panels scroll with the content now, with no scroll of their own', () => {
    // A scroller in a scroller only catches the wheel: `overscroll-behavior:
    // contain` over a panel that never overflows.
    for (const selector of ['.settings-section-panel', '.places-section-panel']) {
      const panel = declarations(selector);
      expect(panel['background'], `${selector} keeps its rule`).toBe('var(--bg-secondary)');
      expect(panel['overflow-y'], selector).toBeUndefined();
      expect(panel['overflow'], selector).toBeUndefined();
      expect(panel['overscroll-behavior'], selector).toBeUndefined();
    }
  });

  it('nothing is clipped and nothing is orphaned at either measured viewport', () => {
    const floor = px(declarations('.sidebar-scroll')['min-height']);
    for (const [name, m] of Object.entries(DEV)) {
      const expanded = splitSidebar(m.available, m.footerExpanded, floor);
      // The footer stays inside the sidebar, so Account Settings and the
      // account row are reachable by scrolling rather than cut off by
      // `.floating-sidebar { overflow: hidden }`.
      expect(expanded.footer, `${name} ${m.viewport}: footer must fit the sidebar`)
        .toBeLessThanOrEqual(m.available);
      // And the scroller keeps its floor, so the heading has content under it.
      expect(expanded.scroll, `${name} ${m.viewport}: scroller must keep its floor`)
        .toBeGreaterThanOrEqual(floor);
    }
  });

  it('the floor does not bind at rest, so the resting layout is untouched', () => {
    // The resting behaviour is deliberate: on a phone the members list showing
    // no row at rest is fine, and the floor must not change it. The check is
    // that the floor is nowhere near binding: the split lands on the measured
    // heights (506px desktop, 438px phone), which it can only do if the
    // scroller is taking the space the footer leaves.
    const floor = px(declarations('.sidebar-scroll')['min-height']);
    const desktop = splitSidebar(DEV.desktop.available, DEV.desktop.footerAtRest, floor);
    const phone = splitSidebar(DEV.phone.available, DEV.phone.footerAtRest, floor);
    // ±4px: `available` is the sidebar minus a header measured off rounded
    // bounding boxes, so the model is that close and no closer.
    expect(Math.abs(desktop.scroll - 506)).toBeLessThanOrEqual(4);
    expect(Math.abs(phone.scroll - 438)).toBeLessThanOrEqual(4);
    // The footer keeps its full content height; nothing scrolls inside it.
    expect(desktop.footer).toBe(DEV.desktop.footerAtRest);
    expect(phone.footer).toBe(DEV.phone.footerAtRest);
    expect(desktop.footerOverflow + phone.footerOverflow).toBe(0);
    // And the floor is far from the resting heights, so it is dormant here.
    expect(floor).toBeLessThan(Math.min(desktop.scroll, phone.scroll) / 2);
  });

  it('the floor is what does the work: with min-height 0 the scroller collapsed', () => {
    // The squeeze, as arithmetic. If this ever passes with a floor of 0, the
    // layout changed shape and the reasoning above needs revisiting.
    for (const m of Object.values(DEV)) {
      expect(splitSidebar(m.available, m.footerExpanded, 0).scroll).toBe(0);
    }
  });
});

describe('the menus scroll with the circles and members; only the account row is pinned', () => {
  const page = readCode(new URL('../pages/MapView.tsx', import.meta.url).pathname);
  const en = JSON.parse(readCode(new URL('./i18n/locales/en.json', import.meta.url).pathname));
  const content = page.slice(page.indexOf('<div class="sidebar-content"'), page.indexOf('<div class="sidebar-scroll-cue">'));
  const footer = page.slice(page.indexOf('<div class="sidebar-footer">'), page.indexOf('</aside>'));

  it('Alert Rules, Places, Track Settings and Account Settings end the scroller, after MEMBERS', () => {
    const menu = content.slice(content.indexOf('<div class="sidebar-menu">'));
    expect(content.indexOf('<div class="sidebar-menu">')).toBeGreaterThan(content.indexOf("<h2>{t('sidebar.members')}</h2>"));
    for (const item of ["{t('sidebar.safetyRules')}", "{t('places.title')}", '<Show when={showTracksSettings()}>', 'class="account-settings-link"', "{t('sidebar.accountSettings')}"]) {
      expect(menu, item).toContain(item);
    }
    // Support, by its name, last.
    expect(menu).toContain("<button type=\"button\" class=\"settings-link\" onClick={() => setShowSupportModal(true)}>");
    expect(menu.indexOf("{t('sidebar.support')}")).toBeGreaterThan(menu.indexOf("{t('sidebar.accountSettings')}"));
    expect(declarations('.sidebar-menu')['display']).toBe('flex');
  });

  it('the footer is the account row and the legal links, nothing that opens', () => {
    expect(footer).toContain('<div class="user-row">');
    expect(footer).toContain('<nav class="legal-links"');
    for (const gone of ['settings-link', 'showTracksSettings', 'showPlacesList', 'account-settings-link', 'setShowSafetyRulesModal', 'setShowSupportModal', 'icon-btn']) {
      expect(footer, gone).not.toContain(gone);
    }
  });

  it('the hint under "No location data yet" is one short line, with no English stand-in', () => {
    expect(en.sidebar.noLocationYet).toBe('No location data yet');
    expect(en.sidebar.installAppHint).toBe('It comes from the Track app on your phone.');
    expect(page).toContain("<p>{t('sidebar.noLocationYet')}</p>");
    expect(page).toContain("<p class=\"hint\">{t('sidebar.installAppHint')}</p>");
    expect(page).not.toContain('to start tracking');
  });
});
