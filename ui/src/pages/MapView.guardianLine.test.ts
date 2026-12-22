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

/**
 * The guardian line shows wherever it is on top.
 *
 * A guardian-managed account's standing disclosure ("Location and history
 * visible to guardian") can't stay at a fixed place inside .map-wrapper: that
 * wrapper is its own stacking context (`z-index: 1`), so the line's own 160
 * ranks only inside it, under the floating sidebar (110), which covers that
 * corner at every width and opens with the page. The line would be hidden
 * whenever the sidebar is open, and it is the web's only way into the
 * guardian detail.
 *
 * So it is in the sidebar, under its header, while the sidebar is open; on
 * the map while it is closed; never both. Its detail dialog sits with the
 * other dialogs, above the sidebar, since the line opens it from there too.
 *
 * And it covers nothing. On the map it is the first item of one stack, the
 * map's top band; the banners' slot comes after it in the flow and starts
 * under it, so no banner reaches up over the line nor the line over a banner.
 * Nor does the band reach under the map's controls (fixed, over the map):
 * below 736px it stops 8px short of them and the line and banners wrap inside
 * it, the long German line too.
 *
 * And no banner covers another: in the slot the countdown, the push banner and
 * its limit prompt flow as one column, countdown first (each with its own
 * absolute `top`, the countdown would cover the push prompt's buttons); below
 * 736px a slot with no line over it starts under the menu button.
 *
 * There is no layout here, so the geometry is read from the stylesheet's own
 * numbers and the placement from MapView's markup.
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { readCode } from '../lib/readCode.fixture';

const src = readCode(join(__dirname, 'MapView.tsx'));
const css = readCode(join(__dirname, '..', 'index.css')).replace(/\/\*[\s\S]*?\*\//g, '');

/** Top-level rules (outside any @media), and the rules inside @media blocks (with their condition in `mediaWith`). */
function rules(): { top: Array<[string, string]>; media: Array<[string, string]>; mediaWith: Array<[string, string, string]> } {
  const top: Array<[string, string]> = [];
  const media: Array<[string, string]> = [];
  const mediaWith: Array<[string, string, string]> = [];
  let depth = 0;
  let start = 0;
  let inMedia = false;
  let condition = '';
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === '{') {
      const selector = css.slice(start, i).trim();
      if (depth === 0 && selector.startsWith('@media')) {
        inMedia = true;
        condition = selector;
      } else if (!selector.startsWith('@')) {
        const end = css.indexOf('}', i);
        (inMedia && depth === 1 ? media : top).push([selector, css.slice(i + 1, end)]);
        if (inMedia && depth === 1) mediaWith.push([condition, selector, css.slice(i + 1, end)]);
      }
      depth++;
      start = i + 1;
    } else if (c === '}') {
      depth--;
      if (depth === 0) inMedia = false;
      start = i + 1;
    }
  }
  return { top, media, mediaWith };
}
const { top, media, mediaWith } = rules();

/** The declarations of the top-level rule whose selector list holds exactly `selector`. */
function rule(selector: string): string {
  const found = top.filter(([s]) => s.split(',').some((part) => part.trim() === selector));
  expect(found.length, `no rule for ${selector}`).toBeGreaterThan(0);
  return found.map(([, body]) => body).join(';');
}
function px(body: string, prop: string): number {
  const m = body.match(new RegExp(`(?:^|[;\\s])${prop}:\\s*(-?\\d+)px`));
  expect(m, `${prop} in px`).toBeTruthy();
  return Number(m![1]);
}
function num(body: string, prop: string): number {
  const m = body.match(new RegExp(`(?:^|[;\\s])${prop}:\\s*(-?[\\d.]+)\\s*;`));
  expect(m, prop).toBeTruthy();
  return Number(m![1]);
}

/** Where a `<div …>` opens and closes in MapView's markup. */
function divSpan(open: string): [number, number] {
  const start = src.indexOf(open);
  expect(start, open).toBeGreaterThan(0);
  const re = /<div\b[^>]*?(\/)?>|<\/div>/g;
  re.lastIndex = start;
  let depth = 0;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (m[0] === '</div>') depth--;
    else if (!m[1]) depth++;
    if (depth === 0) return [start, m.index + m[0].length];
  }
  throw new Error(`${open} never closes`);
}
/** The band's right inset at a viewport width: its own, or a `@media (max-width: …)` rule's that applies. */
function bandRightInset(width: number): number {
  const own = rule('.map-top-band').match(/(?:^|[;\s])right:\s*(\d+)(?:px)?\s*;/);
  expect(own, 'the band\'s own right').toBeTruthy();
  let inset = Number(own![1]);
  for (const [cond, sel, body] of mediaWith) {
    if (!sel.split(',').some((part) => part.trim() === '.map-top-band')) continue;
    const max = cond.match(/max-width:\s*(\d+)px/);
    const right = body.match(/(?:^|[;\s])right:\s*(\d+)px/);
    expect(max && !/min-width/.test(cond), `the band's ${cond}`).toBeTruthy();
    if (right && width <= Number(max![1])) inset = Number(right[1]);
  }
  return inset;
}
/** A length the stylesheet writes here, at a viewport width `vw` in a box `pct` wide: Npx, Nvw, N%, calc(100% - Npx), min(…). */
function length(value: string, vw: number, pct: number): number {
  const v = value.trim();
  const min = v.match(/^min\((.*)\)$/);
  if (min) {
    const parts: string[] = [];
    let depth = 0;
    let cur = '';
    for (const ch of min[1]) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
    }
    parts.push(cur);
    return Math.min(...parts.map((p) => length(p, vw, pct)));
  }
  let m: RegExpMatchArray | null;
  if ((m = v.match(/^(-?[\d.]+)px$/))) return Number(m[1]);
  if ((m = v.match(/^(-?[\d.]+)vw$/))) return (Number(m[1]) / 100) * vw;
  if ((m = v.match(/^(-?[\d.]+)%$/))) return (Number(m[1]) / 100) * pct;
  if ((m = v.match(/^calc\(100% - (\d+)px\)$/))) return pct - Number(m[1]);
  throw new Error(`a length this test doesn't read: ${v}`);
}
const decl = (body: string, prop: string) => body.match(new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+);`))?.[1];

const [wrapStart, wrapEnd] = divSpan('<div class="map-wrapper">');
const inWrapper = (at: number) => at > wrapStart && at < wrapEnd;
const [bandStart, bandEnd] = divSpan('<div class="map-top-band">');
const [slotStart, slotEnd] = divSpan('<div class="map-banner-slot">');
/** The line's place on the map: its margins in the band (top right bottom left). */
function lineMargins(): { top: number; left: number } {
  const m = rule('.guardian-managed-line').match(/(?:^|[;\s])margin:\s*(\d+)px\s+(\d+)\s+(\d+)px\s+(\d+)px\s*;/);
  expect(m, 'the line\'s margin: top right bottom left').toBeTruthy();
  return { top: Number(m![1]), left: Number(m![4]) };
}

const onMap = src.search(/<Show when=\{authStore\.user\(\)\?\.guardian_managed && !sidebarOpen\(\)\}>\s*\{guardianLine\(false\)\}\s*<\/Show>/);
const inSidebar = src.search(/<Show when=\{authStore\.user\(\)\?\.guardian_managed && sidebarOpen\(\)\}>\s*\{guardianLine\(true\)\}\s*<\/Show>/);

describe('the guardian line, wherever it is on top', () => {
  it('reads the markup as it is: the map in the wrapper, the sidebar outside it', () => {
    expect(inWrapper(src.indexOf('<div class="map" ref={mapContainer} />'))).toBe(true);
    expect(inWrapper(src.indexOf('<aside class={`floating-sidebar'))).toBe(false);
  });

  it('is on the map only while the sidebar is closed', () => {
    expect(onMap, 'the map\'s line, shown only with !sidebarOpen()').toBeGreaterThan(0);
    expect(inWrapper(onMap)).toBe(true);
  });

  it('on the map, is the first item of the top band, and every banner is in the slot that follows it', () => {
    expect(inWrapper(bandStart)).toBe(true);
    expect(onMap).toBeGreaterThan(bandStart);
    expect(onMap).toBeLessThan(slotStart);
    expect(slotStart).toBeGreaterThan(onMap);
    expect(slotEnd).toBeLessThan(bandEnd);
    for (const banner of ['<HistoryExpiryBanner />', '<SyncErrorBanner />', '<NeedsAttentionBanner ', 'class="push-banner"', 'class="push-limit-wrap"']) {
      const at = src.indexOf(banner, wrapStart);
      expect(at, banner).toBeGreaterThan(slotStart);
      expect(at, banner).toBeLessThan(slotEnd);
      expect(src.indexOf(banner, slotEnd), `${banner} once, in the slot`).toBe(-1);
    }
  });

  it('covers nothing and nothing covers it: the line is in the band\'s flow, the banners placed only inside the slot, which starts under it', () => {
    const band = rule('.map-top-band');
    expect(band).toMatch(/(?:^|[;\s])display:\s*flex\s*;/);
    expect(band).toMatch(/(?:^|[;\s])flex-direction:\s*column\s*;/);
    expect(band).toMatch(/(?:^|[;\s])position:\s*absolute\s*;/);
    expect(rule('.map-banner-slot')).toMatch(/(?:^|[;\s])position:\s*relative\s*;/);
    // The line is not positioned: in the flow, ahead of the slot.
    const line = rule('.guardian-managed-line');
    expect(line).not.toMatch(/(?:^|[;\s])(position|top|left|z-index)\s*:/);
    // No banner reaches above its slot's top, at any width.
    for (const sel of ['.history-expiry-banner', '.push-banner', '.attention-banners', '.push-limit-wrap']) {
      const bodies = [...top, ...media].filter(([s]) => s.split(',').some((part) => part.trim() === sel)).map(([, b]) => b);
      expect(bodies.length, sel).toBeGreaterThan(0);
      for (const b of bodies) {
        const t = b.match(/(?:^|[;\s])top:\s*(-?\d+)px/);
        if (t) expect(Number(t[1]), `${sel} top`).toBeGreaterThanOrEqual(0);
        expect(b, `${sel} placed by bottom or a negative margin`).not.toMatch(/(?:^|[;\s])(bottom:|margin-top:\s*-)/);
      }
    }
    // The band is over the map's other layers.
    expect(num(band, 'z-index')).toBeGreaterThan(num(rule('.location-details-panel'), 'z-index'));
  });

  it('is in the sidebar while it is open: under its header, outside the part that scrolls', () => {
    expect(inSidebar, 'the sidebar\'s line, shown only with sidebarOpen()').toBeGreaterThan(0);
    const aside = src.indexOf('<aside class={`floating-sidebar');
    const header = src.indexOf('<div class="sidebar-header">', aside);
    const scroll = src.indexOf('<div class="sidebar-scroll"', aside);
    expect(aside).toBeGreaterThan(0);
    expect(inSidebar).toBeGreaterThan(header);
    expect(inSidebar).toBeLessThan(scroll);
    expect(inWrapper(inSidebar)).toBe(false);
  });

  it('is one button, met once: shown in two places on opposite conditions, written nowhere else', () => {
    expect(src.match(/\{guardianLine\((true|false)\)\}/g)).toEqual(['{guardianLine(false)}', '{guardianLine(true)}']);
    // The class is written once, in guardianLine itself.
    expect(src.match(/guardian-managed-line/g)?.length).toBe(1);
    expect(src).toMatch(/const guardianLine = \(inSidebar: boolean\) => \(\s*<button[\s\S]*?class=\{`guardian-managed-line\$\{inSidebar \? ' in-sidebar' : ''\}/);
    // A button that opens the detail, said so: no role taking the button's place (ARIA in HTML
    // allows no `note` on a button, and it would hide that it opens anything).
    const button = src.slice(src.indexOf('const guardianLine = '), src.indexOf('</button>', src.indexOf('const guardianLine = ')));
    expect(button).toContain('aria-haspopup="dialog"');
    expect(button).not.toMatch(/\srole=/);
  });

  it('opens its detail above the sidebar: the dialog is outside .map-wrapper, with the others', () => {
    const detail = src.indexOf('<Show when={showGuardianDetail()}>');
    expect(detail).toBeGreaterThan(0);
    expect(inWrapper(detail)).toBe(false);
    expect(num(rule('.modal-overlay'), 'z-index')).toBeGreaterThan(num(rule('.floating-sidebar'), 'z-index'));
  });

  for (const width of [1440, 390]) {
    it(`is never covered, at ${width}px wide: the geometry from the stylesheet`, () => {
      const wrapper = rule('.map-wrapper');
      const sidebar = rule('.floating-sidebar');
      const collapsed = rule('.floating-sidebar.collapsed');
      const toggle = rule('.toggle-sidebar-btn');
      // Nothing here changes with the width but the line's own floor.
      for (const [selector, body] of media) {
        if (/\.floating-sidebar|\.toggle-sidebar-btn|\.map-wrapper|\.guardian-managed-line/.test(selector)) {
          expect(body, `${selector} at some width`).not.toMatch(/(?:^|[;\s])(position|top|left|right|width|transform|z-index|opacity)\s*:/);
        }
      }
      // Anything in the wrapper is under the open sidebar ...
      expect(num(wrapper, 'z-index')).toBeLessThan(num(sidebar, 'z-index'));
      // ... and the open sidebar covers the line's corner of the map.
      const side = { left: px(sidebar, 'left'), top: px(sidebar, 'top'), right: px(sidebar, 'left') + px(sidebar, 'width') };
      const at = lineMargins();
      expect(at.left >= side.left && at.left < side.right && at.top >= side.top, `the open sidebar covers (${at.left}, ${at.top}) at ${width}`).toBe(true);
      // Closed, it is gone from over the line: moved past its own right edge, invisible, and not hit.
      const moved = Number(collapsed.match(/translateX\((-?\d+)px\)/)?.[1]);
      expect(side.right + moved, 'the closed sidebar\'s right edge').toBeLessThanOrEqual(at.left);
      expect(num(collapsed, 'opacity')).toBe(0);
      expect(collapsed).toMatch(/pointer-events:\s*none/);
      // The open-menu button (above the wrapper) ends above the line.
      expect(num(toggle, 'z-index')).toBeGreaterThan(num(wrapper, 'z-index'));
      expect(px(toggle, 'top') + px(toggle, 'height')).toBeLessThanOrEqual(at.top);
      // In the sidebar it is in the flow: nothing positioned over it, and it pushes what follows.
      expect(rule('.guardian-managed-line.in-sidebar')).toMatch(/(?:^|[;\s])position:\s*static\s*;/);
    });
  }

  // The map's controls are fixed, outside .map-wrapper, so over everything in it: unlimited, the
  // line, "Not now" and the countdown's Dismiss would run under centre-on-members on a narrow
  // phone.
  for (const width of [360, 390, 640, 735, 736, 900, 1440]) {
    it(`reaches under none of the map's controls, nor does any banner, at ${width}px wide`, () => {
      const controls = rule('.map-controls');
      expect(controls).toMatch(/(?:^|[;\s])position:\s*fixed\s*;/);
      expect(inWrapper(src.indexOf('class="map-controls'))).toBe(false);
      const controlsLeft = width - px(controls, 'right') - px(rule('.map-control-btn'), 'width');
      const band = width - bandRightInset(width);
      // The line: its left margin, then at most its max-width, whatever its words (it wraps).
      const lineMax = length(decl(rule('.guardian-managed-line'), 'max-width')!, width, band);
      expect(lineMargins().left + lineMax, `the line's widest right edge at ${width}`).toBeLessThanOrEqual(controlsLeft);
      // Every banner of the slot: centred in it, its width clamped by its max-width.
      for (const sel of ['.history-expiry-banner', '.push-banner', '.attention-banners', '.push-limit-wrap']) {
        const b = rule(sel);
        expect(decl(b, 'left'), sel).toBe('50%');
        const w = Math.min(length(decl(b, 'width')!, width, band), length(decl(b, 'max-width')!, width, band));
        expect(band / 2 + w / 2, `${sel}'s right edge at ${width}`).toBeLessThanOrEqual(controlsLeft);
        for (const [cond, msel, body] of mediaWith) {
          if (msel.split(',').some((part) => part.trim() === sel)) {
            expect(body, `${sel} in ${cond}`).not.toMatch(/(?:^|[;\s])(width|max-width|left|right|transform)\s*:/);
          }
        }
      }
    });
  }
});

/** Every style rule in source order, with its @media / @supports condition (null outside one); @keyframes skipped. */
function ordered(): Array<{ cond: string | null; selector: string; body: string; order: number }> {
  const out: Array<{ cond: string | null; selector: string; body: string; order: number }> = [];
  let depth = 0;
  let start = 0;
  let cond: string | null = null;
  let skipFrom = -1;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === '{') {
      const selector = css.slice(start, i).trim();
      if (skipFrom < 0) {
        if (/^@(media|supports)\b/.test(selector)) cond = selector;
        else if (selector.startsWith('@')) skipFrom = depth;
        else out.push({ cond, selector, body: css.slice(i + 1, css.indexOf('}', i)), order: out.length });
      }
      depth++;
      start = i + 1;
    } else if (c === '}') {
      depth--;
      if (skipFrom >= 0 && depth === skipFrom) skipFrom = -1;
      if (depth === 0) cond = null;
      start = i + 1;
    }
  }
  return out;
}
const ALL = ordered();
/** A width condition applies at `w`; any other condition is taken as applying (so nothing hides behind one). */
function appliesAt(cond: string | null, w: number): boolean {
  if (!cond) return true;
  const max = cond.match(/max-width:\s*(\d+)px/);
  const min = cond.match(/min-width:\s*(\d+)px/);
  return (!max || w <= Number(max[1])) && (!min || w >= Number(min[1]));
}
/** [ids, classes and pseudo-classes, :not's argument counted as its own] folded into one number: enough here. */
function specificity(sel: string): number {
  const notArgs = [...sel.matchAll(/:not\(([^)]*)\)/g)].map((m) => m[1]).join(' ');
  const rest = sel.replace(/:not\([^)]*\)/g, ' ');
  const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
  return 100 * count(rest + notArgs, /#[\w-]+/g) + count(rest, /[.:][\w-]+/g) + count(notArgs, /[.:][\w-]+/g);
}
/**
 * What wins for `prop` on an element at viewport width `w`: `matches(part)` says which selector parts reach it. The
 * highest specificity, then the later rule; shorthands are not resolved (each caller names what it reads).
 */
function winner(matches: (part: string) => boolean, prop: string, w: number): string | undefined {
  let best: { spec: number; order: number; value: string } | undefined;
  for (const r of ALL) {
    if (!appliesAt(r.cond, w)) continue;
    const value = r.body.match(new RegExp(`(?:^|[;\\s{])${prop}:\\s*([^;]+);`))?.[1]?.trim();
    if (value === undefined) continue;
    expect(value, `${r.selector} ${prop}`).not.toContain('!important');
    for (const part of r.selector.split(',').map((p) => p.trim())) {
      if (!matches(part)) continue;
      const spec = specificity(part);
      if (!best || spec > best.spec || (spec === best.spec && r.order > best.order)) best = { spec, order: r.order, value };
    }
  }
  return best?.value;
}
/**
 * Whether a selector part reaches an element with these classes, a child of the slot: a compound of its classes (and
 * `:not(.x)` of others), alone or after `.map-banner-slot > `. Any other ancestor or combinator reaches none of these.
 */
function reaches(part: string, classes: string[]): boolean {
  let p = part.trim();
  const child = p.startsWith('.map-banner-slot > ');
  if (child) p = p.slice('.map-banner-slot > '.length);
  if (/[\s>+~]/.test(p)) return false;
  if (p === '*') return child;
  const nots = [...p.matchAll(/:not\(\.([\w-]+)\)/g)].map((m) => m[1]);
  const rest = p.replace(/:not\(\.[\w-]+\)/g, '');
  if (!/^(\.[\w-]+)+$/.test(rest)) return false;
  return rest.split('.').filter(Boolean).every((c) => classes.includes(c)) && nots.every((c) => !classes.includes(c));
}
/** A banner element `cls` (with no other class), a child of the slot. */
const inSlot = (cls: string) => (part: string) => reaches(part, [cls.slice(1)]);
/** The sync-error banner: the countdown's classes and its own (`history-expiry-banner sync-error-banner`). */
const syncError = (part: string) => reaches(part, ['history-expiry-banner', 'sync-error-banner']);

describe('the banners\' slot: one column, no banner over another', () => {
  const FLOW = ['.history-expiry-banner', '.push-banner', '.push-limit-wrap'];
  const WIDTHS = [360, 390, 640, 735, 736, 900, 1440];

  it('the countdown comes first in the slot, then the push banner, then its limit prompt', () => {
    const order = ['<HistoryExpiryBanner />', 'class="push-banner"', 'class="push-limit-wrap"'].map((s) => src.indexOf(s, slotStart));
    for (const at of order) {
      expect(at).toBeGreaterThan(slotStart);
      expect(at).toBeLessThan(slotEnd);
    }
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  for (const w of WIDTHS) {
    it(`at ${w}px wide, those three are in the slot's flow, a column: no two intersect`, () => {
      const slot = (part: string) => part === '.map-banner-slot';
      expect(winner(slot, 'display', w)).toBe('flex');
      expect(winner(slot, 'flex-direction', w)).toBe('column');
      expect(Number(winner(slot, 'gap', w)?.match(/^(\d+)px$/)?.[1])).toBeGreaterThanOrEqual(0);
      for (const cls of FLOW) {
        const at = inSlot(cls);
        expect(['relative', 'static'], `${cls} position at ${w}`).toContain(winner(at, 'position', w));
        for (const prop of ['top', 'bottom']) expect(winner(at, prop, w) ?? 'auto', `${cls} ${prop} at ${w}`).toBe('auto');
        expect(winner(at, 'transform', w) ?? 'none', `${cls} transform at ${w}`).toBe('none');
        for (const prop of ['margin', 'margin-top', 'margin-bottom']) {
          expect(winner(at, prop, w) ?? '0', `${cls} ${prop} at ${w}`).not.toMatch(/(^|\s)-/);
        }
      }
    });
  }

  it('their slide-in in the flow moves them down only: never by their own half width, the old centring', () => {
    for (const cls of ['.push-banner', '.push-limit-wrap']) {
      const name = winner(inSlot(cls), 'animation-name', 1440);
      expect(name, cls).toBe('banner-flow-in');
      expect(specificity(`.map-banner-slot > ${cls}`)).toBeGreaterThan(specificity(cls));
    }
    const frames = css.match(/@keyframes banner-flow-in\s*\{([\s\S]*?)\n\}/)?.[1];
    expect(frames, 'the keyframes').toBeTruthy();
    expect(frames).not.toMatch(/translateX/);
  });

  it('the sync-error and attention banners stay overlays over the column\'s top, as their rules say', () => {
    for (const w of WIDTHS) {
      expect(winner(syncError, 'position', w), `the sync-error banner at ${w}`).toBe('absolute');
      expect(winner(inSlot('.attention-banners'), 'position', w), `the attention banners at ${w}`).toBe('absolute');
    }
    const top = (b: string) => Number(b.match(/(?:^|[;\s])top:\s*(\d+)px/)?.[1]);
    expect(top(rule('.history-expiry-banner'))).toBe(px(rule('.map-banner-slot'), 'padding-top'));
    expect(top(rule('.attention-banners'))).toBe(px(rule('.map-banner-slot'), 'padding-top'));
    expect(num(rule('.sync-error-banner'), 'z-index')).toBeGreaterThan(num(rule('.history-expiry-banner'), 'z-index'));
    expect(num(rule('.attention-banners'), 'z-index')).toBeGreaterThan(num(rule('.sync-error-banner'), 'z-index'));
  });

  for (const w of WIDTHS) {
    it(`at ${w}px wide the menu button covers no banner's start: under it with no line over the slot, or right of it`, () => {
      const toggle = rule('.toggle-sidebar-btn');
      const below = px(toggle, 'top') + px(toggle, 'height');
      const right = px(toggle, 'left') + px(toggle, 'width');
      const band = w - bandRightInset(w);
      const startsRightOfIt = [...FLOW, '.attention-banners'].every((sel) => {
        const b = rule(sel);
        const width = Math.min(length(decl(b, 'width')!, w, band), length(decl(b, 'max-width')!, w, band));
        return band / 2 - width / 2 >= right;
      });
      if (startsRightOfIt) return;
      // Below the button: the slot, first in the band (no line), starts 8px under it.
      const first = (part: string) => part === '.map-top-band > .map-banner-slot:first-child';
      const margin = Number(winner(first, 'margin-top', w)?.match(/^(\d+)px$/)?.[1] ?? 0);
      expect(margin + px(rule('.map-banner-slot'), 'padding-top'), `the slot's first banner at ${w}`).toBeGreaterThanOrEqual(below + 8);
      // With the line, the slot follows it, and the line starts under the button already.
      expect(lineMargins().top).toBeGreaterThanOrEqual(below);
    });
  }
});
