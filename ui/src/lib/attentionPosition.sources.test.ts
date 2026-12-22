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
 * The position in a "needs attention" alert can change while it is open: the
 * raiser's phone reseals it with a newer fix. The page has to follow it without
 * alarming anyone twice. The rules are
 * proven in stores/needsAttention.test.ts and lib/attentionWhere.test.ts; this
 * pins the two components that draw them, which the node test run can't
 * render:
 * - the banner keys its rows by id, so an update changes a row in place
 *   instead of inserting a new role="alert" (announced again);
 * - only who asked, where and when is the row's alert; the position line is
 *   outside it, and a newer position is said in a polite region;
 * - an alert acknowledged here gets a quiet toast that shows it on the map;
 * - the map's pin follows the store's alert by id, not the object it was
 *   given (which would keep the pin where the first position put it).
 */

const SRC = resolve(__dirname, '..');
const read = (file: string) => readCode(resolve(SRC, file));

describe('the banner', () => {
  const banner = read('components/NeedsAttentionBanner.tsx');

  it('keys its rows by the alert\'s id, and reads the alert as the store holds it now', () => {
    expect(banner).toContain('const showingIds = () => needsAttentionStore.showing().map((a) => a.id);');
    expect(banner).toContain('<For each={showingIds()}>');
    expect(banner).not.toContain('<For each={needsAttentionStore.showing()}>');
    expect(banner).toContain('needsAttentionStore.showing().find((a) => a.id === id)');
  });

  it('the row\'s alert is who asked, in which circle and when; the position line is not in it', () => {
    expect(banner).not.toMatch(/class="attention-banner"[^>]*role="alert"/);
    const said = banner.match(/<div class="attention-banner-said" role="alert">([\s\S]*?)<\/div>/);
    expect(said).not.toBeNull();
    expect(said![1]).toContain("t('namedNotifications.needsAttention'");
    expect(said![1]).toContain("t('needsAttention.askedAt'");
    expect(said![1]).not.toContain('where()');
    expect(said![1]).not.toContain('said()');
    expect(banner).toContain('<span class="attention-banner-where" data-testid="needs-attention-where">{where()}</span>');
  });

  it('a newer position is said politely, once per change', () => {
    expect(banner).toContain('<span class="visually-hidden" aria-live="polite">{said()}</span>');
    expect(banner).toContain("if (positionMoved(was, now)) say(t('needsAttention.locationUpdatedFor'");
  });

  it('an alert acknowledged here: a quiet toast, whose button shows it on the map', () => {
    expect(banner).toContain('onCleanup(needsAttentionStore.onLocationUpdated((alert) => {');
    expect(banner).toMatch(/showToast\(t\('needsAttention\.locationUpdatedFor', \{ person: personOf\(alert\) \}\), undefined, 'info', \{/);
    expect(banner).toContain('run: () => needsAttentionStore.requestFocus(alert.id),');
  });
});

describe('the toast\'s button', () => {
  it('runs its action and dismisses the toast, without the toast\'s own click', () => {
    const toasts = read('components/ToastContainer.tsx');
    expect(toasts).toMatch(/<Show when=\{toast\.action\}>[\s\S]*?e\.stopPropagation\(\);\s*action\(\)\.run\(\);\s*handleDismiss\(toast\.id\);/);
  });
});

describe('the map\'s pin', () => {
  const map = read('pages/MapView.tsx');

  it('holds the alert\'s id, and draws the alert the store holds now', () => {
    expect(map).toContain('const [attentionOnMap, setAttentionOnMap] = createSignal<string | null>(null);');
    expect(map).toContain("return id ? needsAttentionStore.alerts().find((a) => a.id === id) ?? null : null;");
    const draw = map.slice(map.indexOf('createEffect(() => {\n    const id = attentionOnMap();'));
    expect(draw.indexOf('const alert = attentionShown();')).toBeGreaterThan(0);
    expect(draw.indexOf('.setLngLat([alert.point.lng, alert.point.lat])')).toBeGreaterThan(draw.indexOf('const alert = attentionShown();'));
    expect(map).toContain('setAttentionOnMap(now.id);');
  });

  it('labels it from the position\'s own time and accuracy', () => {
    expect(map).toContain("const lines = attentionPinLines(t, alert, attentionPersonName(alert, t('namedNotifications.aMember')));");
  });

  it('a fix less sure than 100 m is an area with its label at the centre, never a pin', () => {
    const draw = map.slice(map.indexOf('createEffect(() => {\n    const id = attentionOnMap();'));
    expect(draw).toContain('const area = attentionArea(alert);');
    expect(draw).toContain('if (area) drawAttentionArea(area);');
    expect(draw).toMatch(/if \(!area\) \{\s*const dot = document\.createElement\('div'\);\s*dot\.className = 'attention-marker-dot';/);
    expect(draw).toContain("anchor: area ? 'center' : 'bottom'");
    // "View on map" fits the whole area in view.
    expect(map).toMatch(/const area = attentionArea\(now\);\s*if \(area\) \{[\s\S]*?map\?\.fitBounds\(bounds/);
  });

  it('a new style (a theme switch, a retry) draws the area again', () => {
    expect(map).toContain("map.on('style.load', () => setStyleLoads((n) => n + 1));");
    const draw = map.slice(map.indexOf('createEffect(() => {\n    const id = attentionOnMap();'));
    expect(draw.indexOf('const _styleLoads = styleLoads();')).toBeGreaterThan(0);
    expect(draw.indexOf('const _styleLoads = styleLoads();')).toBeLessThan(draw.indexOf('drawAttentionArea(area)'));
  });
});
