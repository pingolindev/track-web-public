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
import en from './i18n/locales/en.json';
import de from './i18n/locales/de.json';
import es from './i18n/locales/es.json';
import fr from './i18n/locales/fr.json';
import ja from './i18n/locales/ja.json';
import ko from './i18n/locales/ko.json';
import pt from './i18n/locales/pt.json';
import zh from './i18n/locales/zh.json';
import { readCode } from './readCode.fixture';

/**
 * The map's "Protomaps © OpenStreetMap" credit and its zoom buttons must not
 * be hidden by a CSS rule: the licence asks for the credit, and a person
 * without a wheel or pinch needs the buttons to zoom. The map is Solid +
 * MapLibre with no DOM in these tests, so this pins the source, as the other
 * *.sources tests do.
 */

const css = readCode(join(__dirname, '..', 'index.css'));
const map = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));

/** Every CSS rule whose selector names one of MapLibre's control corners, with its body. */
const cornerRules = (): Array<{ selector: string; body: string }> =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((m) => ({ selector: m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] }))
    .filter((r) => /maplibregl-ctrl-(top|bottom)-(left|right)|maplibregl-ctrl-attrib|maplibregl-ctrl-group/.test(r.selector));

describe('the map shows its data credit and zoom buttons', () => {
  it('no rule hides a control corner, the credit or the button group', () => {
    for (const r of cornerRules()) {
      expect(r.body, r.selector).not.toMatch(/display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?![.\d])/);
    }
  });

  it('adds the zoom buttons (no compass: the top-right button resets north) and the credit, bottom right, clear of the sidebar', () => {
    expect(map).toContain("map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');");
    expect(map).toContain("map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');");
    // The bottom-left corner sits under the sidebar on a laptop.
    expect(map).not.toMatch(/addControl\([^;]*'bottom-left'\)/);
    // The map still owns its credit rather than MapLibre's default control.
    expect(map).toContain('attributionControl: false,');
  });

  it('the browser\'s own position control is not added: the web shares no position of its own', () => {
    expect(map).not.toContain('new maplibregl.GeolocateControl(');
  });

  it('the controls speak the person\'s language', () => {
    expect(map).toContain("'NavigationControl.ZoomIn': t('map.zoomIn'),");
    expect(map).toContain("'NavigationControl.ZoomOut': t('map.zoomOut'),");
    expect(map).toContain("'AttributionControl.ToggleAttribution': t('map.toggleCredits'),");
    for (const [locale, dict] of Object.entries({ en, de, es, fr, ja, ko, pt, zh })) {
      const m = (dict as { map?: Record<string, unknown> }).map ?? {};
      for (const key of ['zoomIn', 'zoomOut', 'toggleCredits']) {
        expect(typeof m[key], `${locale} map.${key}`).toBe('string');
        expect((m[key] as string).length, `${locale} map.${key}`).toBeGreaterThan(0);
      }
    }
    expect((en as { map: Record<string, string> }).map.zoomIn).toBe('Zoom in');
  });
});
