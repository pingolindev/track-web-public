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
import en from '../lib/i18n/locales/en.json';
import { readCode } from '../lib/readCode.fixture';

/**
 * Every circle card, member row and marker is a Tab stop, so a keyboard or
 * switch user can choose a second circle and centre on a member, and the close
 * button has a name. The page lives in one component with no DOM in these
 * tests, so these pin the wiring, as MapView.approximate.test.ts does; the
 * marker helper itself is lib/markerKeyboard.test.ts.
 */

const page = readCode(join(__dirname, 'MapView.tsx'));
const css = readCode(join(__dirname, '..', 'index.css'));
const between = (from: string, to: string) => {
  const start = page.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = page.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return page.slice(start, end + to.length);
};

describe('circle cards and member rows have a button', () => {
  it('a circle card: its name is a button, marked when it is the chosen circle', () => {
    const card = between('class={`circle-item ', '</h3>');
    expect(card).toMatch(/<button\s+type="button"\s+class="circle-select-btn"\s+aria-current=\{selectedCircle\(\) === circle\.id \? 'true' : undefined\}\s*>\s*\{circle\.name\}\s*<\/button>/);
    // No handler of its own: the click (from Enter or Space too) reaches the
    // card's onClick, which chooses the circle or centres on it.
    const button = card.slice(card.indexOf('class="circle-select-btn"'), card.indexOf('</button>'));
    expect(button).not.toContain('onClick');
    expect(card).toContain('setSelectedCircle(circle.id);');
  });

  it('a member row: its name is a button, saying whether the why-not-sharing note is open', () => {
    const row = between('class="member-item"', '</h4>');
    expect(row).toMatch(/<button\s+type="button"\s+class="member-select-btn"\s+aria-expanded=\{memberSharingDetail\(member\) !== null \? sharingNoteFor\(\) === member\.id : undefined\}\s*>/);
    const button = row.slice(row.indexOf('class="member-select-btn"'), row.indexOf('</button>'));
    expect(button).not.toContain('onClick');
    expect(row).toContain('map.flyTo({ center: [member.lng, member.lat], zoom: 16 });');
  });

  it('they still look like the name, and the focus ring goes round the row', () => {
    expect(css).toMatch(/\.circle-select-btn,\s*\.member-select-btn \{[^}]*font: inherit;[^}]*\}/);
    expect(css).toMatch(/\.circle-item:has\(\.circle-select-btn:focus-visible\),\s*\.member-item:has\(\.member-select-btn:focus-visible\) \{\s*outline: 2px solid var\(--accent-color\);/);
  });
});

describe('map markers are within a keyboard\'s reach, and named', () => {
  it('members: every marker, named by the member, "approximate location" when that is all they share', () => {
    expect(page).toContain("label: member.frozen\n            ? member.nameKnown\n              ? t('sharingStatus.detailOff', { name: member.name })\n              : t('sharingStatus.detailOffUnnamed')\n            : area !== null ? t('circles.approximateMarkerLabel', { name: member.name }) : member.name,");
    expect(page).toMatch(/drawMarkerFace\(el, spec\);\s*makeMarkerKeyboardReachable\(el\);\s*if \(spec\.label\) applyMarkerLabel\(el, spec\.label\);/);
  });

  it('your own marker', () => {
    expect(between('const personalVisuals: MarkerVisuals = {', '};')).toContain("label: t('circles.yourLocationHeader'),");
    expect(page).toMatch(/drawMarkerFace\(el, personalVisuals\);\s*makeMarkerKeyboardReachable\(el\);\s*applyMarkerLabel\(el, personalVisuals\.label \?\? null\);/);
    expect(en.circles.yourLocationHeader).toBe('Your location');
  });

  it('places and destinations', () => {
    expect(page).toMatch(/place-marker-label">\$\{escapeHtml\(place\.name\)\}<\/div>`;\s*makeMarkerKeyboardReachable\(el\);\s*applyMarkerLabel\(el, place\.name\);/);
    expect(page).toMatch(/destination-marker-circle">🎯<\/div>`;\s*makeMarkerKeyboardReachable\(el\);\s*applyMarkerLabel\(el, dest\.name \|\| t\('destinations\.unnamedDestination'\)\);/);
  });

  it('a name never makes a marker an image again: it is a button', () => {
    const label = between('function applyMarkerLabel(', '\n}');
    expect(label).not.toContain("'role'");
    expect(css).toMatch(/\.map-marker:focus-visible,\s*\.place-marker:focus-visible,\s*\.destination-marker:focus-visible \{\s*outline: 3px solid var\(--accent-color\);/);
  });
});

describe('the location panel\'s close button has a name', () => {
  it('Close, in every language the app has', () => {
    expect(page).toContain(`<button class="location-close-btn" onClick={closeLocationDetails} title={t('circles.close')} aria-label={t('circles.close')}>`);
    for (const lang of ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
      const strings = JSON.parse(readCode(join(__dirname, '..', 'lib', 'i18n', 'locales', `${lang}.json`)));
      expect(strings.circles.close, lang).toBeTruthy();
    }
  });
});
