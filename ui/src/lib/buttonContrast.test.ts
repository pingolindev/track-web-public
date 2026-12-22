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
import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { readCode } from './readCode.fixture';

/**
 * Every filled control in track carries text that clears WCAG AA.
 *
 * A token background with a hardcoded `white` does not, for example:
 *
 *   .btn.danger / .btn-danger    --error + white              4.23 light  2.77 dark
 *   .btn.danger:hover            --on-error-container + white             1.45 dark
 *   .btn.primary                 --accent-color + white                   3.32 dark
 *   .map-control-btn.check-in    --success + white            2.54 light  1.92 dark
 *
 * `.btn-danger` is the shared primitive's
 * (theme/generated/primitives.css:59); index.css overrides it beside
 * `.btn.danger`, and that later rule is the one read here.
 *
 * This recomputes from the real stylesheets (index.css for the rules, track.css
 * for the tokens they resolve to), so a later colour tweak that drops below AA
 * fails here rather than shipping. The hardcoded-white test below catches a new
 * offender, whichever rule it is in.
 */
const SRC = new URL('..', import.meta.url).pathname;
/** Comments are stripped first: a `/* … *\/` between two rules otherwise ends up
 *  glued to the front of the next selector, which silently stops it matching. */
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const CSS = strip(readCode(join(SRC, 'index.css')));
const THEME = strip(readCode(join(SRC, '..', '..', 'theme', 'generated', 'track.css')));

/** WCAG 2.1 relative luminance. */
function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const chan = [0, 2, 4].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Declarations of every top-level block whose selector matches `test`. */
function blocks(css: string, test: (selector: string) => boolean): string[] {
  const out: string[] = [];
  // Top-level only: skip anything nested inside an at-rule, so the media
  // query's own :root does not overwrite the base one.
  let depth = 0;
  let selStart = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === '{') {
      if (depth === 0) {
        const selector = css.slice(selStart, i).trim();
        const end = css.indexOf('}', i);
        if (!selector.startsWith('@') && test(selector)) out.push(css.slice(i + 1, end));
      }
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) selStart = i + 1;
    }
  }
  return out;
}

function varsFrom(bodies: string[]): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const body of bodies) {
    for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
  }
  return vars;
}

/** Token table for one theme, index.css layered over the generated theme. */
function tokens(mode: 'light' | 'dark'): Record<string, string> {
  const isRoot = (s: string) => s === ':root';
  const isDark = (s: string) => /(^|,)\s*\.dark\b/.test(s);
  const light = { ...varsFrom(blocks(THEME, isRoot)), ...varsFrom(blocks(CSS, isRoot)) };
  if (mode === 'light') return light;
  return { ...light, ...varsFrom(blocks(THEME, isDark)), ...varsFrom(blocks(CSS, isDark)) };
}

/** Follow `var(--x)` until a literal colour falls out. */
function resolve(value: string, vars: Record<string, string>): string {
  let v = value.trim();
  for (let i = 0; i < 10; i++) {
    const m = v.match(/^var\(\s*(--[\w-]+)\s*\)$/);
    if (!m) break;
    const next = vars[m[1]];
    expect(next, `token ${m[1]} is not defined in either stylesheet`).toBeTruthy();
    v = next.trim();
  }
  if (v === 'white') v = '#ffffff';
  if (v === 'black') v = '#000000';
  return v;
}

/** background + color out of the first rule whose selector list contains `selector`. */
function rule(selector: string): { bg?: string; fg?: string } {
  const bodies = blocks(CSS, (s) =>
    s.split(',').some((part) => part.trim() === selector));
  expect(bodies.length, `no rule for \`${selector}\` in index.css`).toBeGreaterThan(0);
  const body = bodies[0];
  return {
    bg: body.match(/background(?:-color)?:\s*([^;]+);/)?.[1],
    fg: body.match(/(?:^|[^-\w])color:\s*([^;]+);/)?.[1],
  };
}

/** The pairs that have to carry text. `fg`/`bg` override the rule's own. */
const FILLED: { selector: string; need: number; what: string; bg?: string }[] = [
  { selector: '.btn.danger', need: 4.5, what: 'destructive button' },
  { selector: '.btn.danger:hover:not(:disabled)', need: 4.5, what: 'destructive button, hovered' },
  { selector: '.notification-badge', need: 4.5, what: '11px bold count' },
  { selector: '.btn.primary', need: 4.5, what: 'primary button' },
  { selector: '.btn-primary', need: 4.5, what: 'primary button (shared primitive)' },
  { selector: '.circle-avatar', need: 4.5, what: 'circle avatar initials' },
  { selector: '.own-photo-picture', need: 4.5, what: 'your initials in the settings' },
  { selector: '.badge.owner', need: 4.5, what: 'owner badge' },
  { selector: '.onboarding-step .step-number', need: 4.5, what: 'onboarding step number' },
  { selector: '.map-control-btn.check-in-btn', need: 4.5, what: 'check-in control' },
  { selector: '.place-form .form-actions .btn-danger:hover', need: 4.5, what: 'outline danger, hovered' },
  // Its only mark is its icon, drawn in currentColor: a control's mark owes 3:1. With no colour of
  // its own it would take the browser's button black, 1.23:1 on the dark fill.
  { selector: '.toggle-sidebar-btn', need: 3, what: 'open-menu button' },
];

describe('button contrast', () => {
  for (const mode of ['light', 'dark'] as const) {
    const vars = tokens(mode);

    it(`every filled control clears AA in ${mode} mode`, () => {
      for (const { selector, need, what, bg: bgOverride } of FILLED) {
        const r = rule(selector);
        // A hover rule may restate only the background; the ink comes from the
        // base rule, so the pair has to be computed from both.
        const base = selector.includes(':hover')
          ? rule(selector.replace(/:hover.*$/, ''))
          : {};
        const bg = resolve(bgOverride ?? r.bg ?? base.bg ?? '', vars);
        const fg = resolve(r.fg ?? base.fg ?? '', vars);
        expect(bg, `${selector} resolves to no background`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(fg, `${selector} resolves to no colour`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(
          contrast(bg, fg),
          `${what} (${selector}) is ${contrast(bg, fg).toFixed(2)}:1 in ${mode} — ${fg} on ${bg}`,
        ).toBeGreaterThanOrEqual(need);
      }
    });

    it(`the check-in hover keeps its ink legible in ${mode} mode`, () => {
      // The hover restates only the fill, so it inherits the base rule's
      // ink. It is the tightest of the three success fills and the one a
      // future tweak is most likely to break.
      const hover = rule('.map-control-btn.check-in-btn:hover');
      const ink = resolve(rule('.map-control-btn.check-in-btn').fg!, vars);
      expect(contrast(resolve(hover.bg!, vars), ink)).toBeGreaterThanOrEqual(4.5);
    });

    it(`the destructive fill stays findable against its card in ${mode} mode`, () => {
      // AA on the label is not enough if the button itself vanishes.
      const bg = resolve(rule('.btn.danger').bg!, vars);
      expect(contrast(bg, resolve('var(--bg-primary)', vars))).toBeGreaterThanOrEqual(3);
    });
  }

  for (const mode of ['light', 'dark'] as const) {
    it(`--outline is visible enough to BE a control edge in ${mode} mode`, () => {
      // WCAG 1.4.11: the border that identifies a text input or an interactive
      // chip owes 3:1. Checked against every surface it can sit on, including
      // surface-container-high, which is the tightest.
      const vars = tokens(mode);
      const outline = resolve('var(--outline)', vars);
      for (const surface of ['--bg-primary', '--surface-container', '--surface-container-high']) {
        const bg = resolve(`var(${surface})`, vars);
        expect(contrast(outline, bg), `--outline ${outline} on ${surface} ${bg}`)
          .toBeGreaterThanOrEqual(3);
      }
    });

    it(`--success-text carries text in ${mode} mode, where --success does not`, () => {
      // Two tokens on purpose. `--success` is a fill and stays as it is, so no
      // filled control shifts; `--success-text` is the darker green for the
      // same meaning rendered as ink or as a small graphic on a surface.
      const vars = tokens(mode);
      const text = resolve('var(--success-text)', vars);
      for (const surface of ['--bg-primary', '--surface-container']) {
        const bg = resolve(`var(${surface})`, vars);
        expect(contrast(text, bg), `--success-text ${text} on ${surface} ${bg}`)
          .toBeGreaterThanOrEqual(4.5);
      }
      // And the pair that makes the token necessary: the fill fails as text, so
      // call sites must not use it for that.
      if (mode === 'light') {
        const fill = resolve('var(--success)', vars);
        const bg = resolve('var(--surface-container)', vars);
        expect(contrast(fill, bg)).toBeLessThan(4.5);
      }
    });
  }

  it('no rule uses --success as ink — that is what --success-text is for', () => {
    const offenders: string[] = [];
    let depth = 0; let selStart = 0;
    for (let i = 0; i < CSS.length; i++) {
      const c = CSS[i];
      if (c === '{') {
        if (depth === 0) {
          const end = CSS.indexOf('}', i);
          const body = CSS.slice(i + 1, end);
          if (/(?:^|[^-\w])color:\s*var\(--success\)/.test(body)) {
            offenders.push(CSS.slice(selStart, i).trim().split('\n').pop() ?? '?');
          }
        }
        depth++;
      } else if (c === '}') {
        depth--;
        if (depth === 0) selStart = i + 1;
      }
    }
    expect(offenders, `these are ~2.5:1 on a light surface: ${offenders.join(', ')}`).toEqual([]);
  });

  it('no rule paints hardcoded white on a semantic fill', () => {
    // The regression guard: `color: white` written by hand on a coloured
    // button, in any rule.
    const offenders: string[] = [];
    // `--accent-color` is in this list because white is
    // 5.15 on the light accent and 3.32 on the dark one:
    // every primary action in the app (buttons, avatars,
    // badges, selected chips) would be below AA in dark
    // mode. The rules that paint the accent use
    // `var(--on-primary)`.
    const SEMANTIC = /var\(--(error|success|warning|accent-color|on-error-container)\)/;
    for (const body of blocks(CSS, () => true)) {
      const bg = body.match(/background(?:-color)?:\s*([^;]+);/)?.[1] ?? '';
      const fg = body.match(/(?:^|[^-\w])color:\s*([^;]+);/)?.[1]?.trim() ?? '';
      if (SEMANTIC.test(bg) && /^(white|#fff|#ffffff)$/i.test(fg)) {
        offenders.push(`${bg.trim()} + ${fg}`);
      }
    }
    expect(offenders, `hardcoded white on a semantic fill: ${offenders.join('; ')}`).toEqual([]);
  });

  it('no component reintroduces a bare white on a token background', () => {
    // Same defect, written inline in a component instead of the stylesheet.
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry.startsWith('.')) continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.tsx$/.test(entry)) {
          readCode(full).split('\n').forEach((line, i) => {
            if (/background:\s*var\(--(error|success|warning)\)/.test(line) &&
                /color:\s*(white|#fff)/i.test(line)) {
              offenders.push(`${full.replace(SRC, '')}:${i + 1}`);
            }
          });
        }
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });
});

/**
 * Text and marks on their own surfaces: the guardian line, the "Encrypted
 * data unavailable" band, the hints, the small accent text, the "Shared"
 * badge. A token that exists nowhere always draws its fallback, chosen for
 * one theme and illegible in the other. cssTokens.test.ts keeps such tokens
 * out; this keeps the colours in use legible, from the real rules.
 */
describe('text on its own surface', () => {
  const SRC_FILE = (path: string) => readCode(join(SRC, path));
  /** A colour value as a hex: a token, or an rgba() tint laid over `under`. */
  const colour = (value: string, vars: Record<string, string>, under?: string): string => {
    // A token that exists never draws its fallback.
    const named = value.trim().match(/^var\(\s*(--[\w-]+)\s*,/);
    if (named && vars[named[1]]) value = `var(${named[1]})`;
    const v = value.trim().replace(/var\(\s*(--[\w-]+)\s*\)/g, (whole, name) => (/^rgba?\(/.test(value.trim()) ? vars[name] ?? whole : whole));
    const tint = v.match(/^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/);
    if (!tint) return resolve(v, vars);
    expect(under, `${value} needs a surface under it`).toBeTruthy();
    const base = resolve(under!, vars);
    const [r, g, b, a] = tint.slice(1).map(Number);
    const ch = (i: number, c: number) => Math.round(c * a + parseInt(base.slice(1 + 2 * i, 3 + 2 * i), 16) * (1 - a));
    return '#' + [r, g, b].map((c, i) => ch(i, c).toString(16).padStart(2, '0')).join('');
  };
  /** `fg` at `alpha` over `bg`, both hex. */
  const faded = (fg: string, alpha: number, bg: string): string =>
    '#' + [0, 1, 2].map((i) => {
      const f = parseInt(fg.slice(1 + 2 * i, 3 + 2 * i), 16);
      const b = parseInt(bg.slice(1 + 2 * i, 3 + 2 * i), 16);
      return Math.round(f * alpha + b * (1 - alpha)).toString(16).padStart(2, '0');
    }).join('');
  const opacity = (selector: string): number => {
    const bodies = blocks(CSS, (s) => s.split(',').some((part) => part.trim() === selector));
    const o = bodies.map((b) => b.match(/(?:^|[^-\w])opacity:\s*([\d.]+)\s*;/)?.[1]).find(Boolean);
    return o ? Number(o) : 1;
  };
  /** Text, its own background or the surface it sits on (`on`: the rule that paints it). */
  const ON_SURFACE: { selector: string; what: string; on?: string; fgFrom?: string }[] = [
    { selector: '.keys-unavailable-notice', what: '"Encrypted data unavailable" band' },
    { selector: '.keys-unavailable-unlock', what: 'its Unlock' },
    { selector: '.ownership-claim-error', what: 'an ownership claim\'s error' },
    { selector: '.guardian-managed-line', what: 'the guardian line on the map' },
    { selector: '.guardian-managed-line.in-sidebar', what: 'the guardian line in the sidebar', fgFrom: '.guardian-managed-line' },
    { selector: '.member-targeting-hint', what: '"No members selected", in the member list\'s box', on: '.member-targeting-list' },
    { selector: '.shared-circles-empty', what: '"Not shared with any circle"', on: '.modal' },
    { selector: '.place-create-loading', what: '"Searching…"', on: '.modal' },
    { selector: '.place-create-section-header', what: 'a place search\'s 11px section header', on: '.modal' },
    { selector: '.places-new-place-btn', what: '"New place"', on: '.floating-sidebar' },
    { selector: '.place-quick-shared-badge', what: 'the 11px "Shared" badge', on: '.floating-sidebar' },
    { selector: '.own-photo-hint', what: '"People in your circles see it."', on: '.settings-section-panel' },
    { selector: '.photo-error', what: 'why a photo can\'t be used, in the settings', on: '.settings-section-panel' },
    { selector: '.photo-error', what: 'why it wasn\'t saved, on the crop screen', on: '.modal' },
    { selector: '.avatar-crop-zoom', what: 'the crop screen\'s "Zoom"', on: '.modal' },
  ];

  for (const mode of ['light', 'dark'] as const) {
    const vars = tokens(mode);

    it(`each clears AA in ${mode} mode`, () => {
      for (const { selector, what, on, fgFrom } of ON_SURFACE) {
        const r = rule(selector);
        const surface = on ? rule(on).bg : undefined;
        const ownBg = r.bg && !/^transparent$/.test(r.bg.trim()) ? r.bg : undefined;
        const bg = colour(ownBg ?? surface ?? '', vars, surface);
        const fg = resolve((r.fg ?? (fgFrom ? rule(fgFrom).fg : undefined)) ?? '', vars);
        expect(bg, `${selector} resolves to no background`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(fg, `${selector} resolves to no colour`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(contrast(fg, bg), `${what} (${selector}) is ${contrast(fg, bg).toFixed(2)}:1 in ${mode}: ${fg} on ${bg}`)
          .toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`the guardian line's handover words clear AA where the line sits, in ${mode} mode`, () => {
      const fg = resolve(rule('.guardian-managed-line.guardian-handover-due').fg!, vars);
      for (const where of ['.guardian-managed-line', '.guardian-managed-line.in-sidebar']) {
        const bg = resolve(rule(where).bg!, vars);
        expect(contrast(fg, bg), `handover line on ${where}: ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`the band's explanation and its × stay legible at their opacity, in ${mode} mode`, () => {
      const band = rule('.keys-unavailable-notice');
      const bg = resolve(band.bg!, vars);
      const ink = resolve(band.fg!, vars);
      // At opacity 0.9 the explanation would fall to 4.35:1 on the light
      // band.
      const body = faded(ink, opacity('.keys-unavailable-text span'), bg);
      expect(contrast(body, bg), `explanation ${body} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      // The × is a control's only mark: 3:1 (WCAG 1.4.11). At opacity 0.7: 2.97.
      const mark = faded(ink, opacity('.keys-unavailable-dismiss'), bg);
      expect(contrast(mark, bg), `× ${mark} on ${bg}`).toBeGreaterThanOrEqual(3);
    });

    it(`colours written in a component clear their bar too, in ${mode} mode`, () => {
      const dialog = resolve(rule('.modal').bg!, vars);
      const sidebar = resolve(rule('.floating-sidebar').bg!, vars);
      // The single-member history chip (MapView), on the sidebar.
      const chip = SRC_FILE('pages/MapView.tsx').match(/class="member-history-filter-chip"\s*style="([^"]+)"/)?.[1] ?? '';
      const chipBg = colour(chip.match(/background:\s*([^;]+);/)?.[1] ?? '', vars, `#${sidebar.slice(1)}`);
      const chipFg = resolve(chip.match(/(?:^|[^-\w])color:\s*([^;]+);/)?.[1] ?? '', vars);
      expect(contrast(chipFg, chipBg), `history chip ${chipFg} on ${chipBg}`).toBeGreaterThanOrEqual(4.5);
      // The devices dialog's "manage sessions" link (text) and its device icon (a mark: 3:1).
      const devices = SRC_FILE('components/DevicesModal.tsx');
      const link = resolve(devices.match(/style="color:\s*([^;"]+);?"/)?.[1] ?? '', vars);
      expect(contrast(link, dialog), `sessions link ${link} on ${dialog}`).toBeGreaterThanOrEqual(4.5);
      const icon = resolve(devices.match(/<svg[^>]*stroke="(var\([^"]+\))"/)?.[1] ?? '', vars);
      expect(contrast(icon, dialog), `device icon ${icon} on ${dialog}`).toBeGreaterThanOrEqual(3);
    });
  }
});
