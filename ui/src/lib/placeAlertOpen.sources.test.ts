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
import { existsSync } from 'fs';
import { join } from 'path';
import en from './i18n/locales/en.json';
import { readCode } from './readCode.fixture';

/**
 * A place's alert icon opens the editor directly. An existing alert for this
 * person opens in edit mode; a place without one opens the create form.
 * There is no separate place-alert list.
 *
 * Solid with no DOM here, so this pins the wiring.
 */
const src = join(__dirname, '..');
const map = readCode(join(src, 'pages', 'MapView.tsx'));
const modal = readCode(join(src, 'components', 'PlaceAlertModal.tsx'));
const store = readCode(join(src, 'stores', 'placeAlerts.ts'));

describe('a place\'s alert icon opens its place alert editor', () => {
  it('uses the alert this person already has for the place, or creates one', () => {
    const open = map.slice(map.indexOf('const placeAlertFor ='));
    expect(open).toContain('placeAlertsStore.getAlertsForPlace(placeId)[0] ?? null;');
    expect(open).toMatch(
      /setPlaceAlertSelectedPlace\(place\);\s*setPlaceAlertEditingAlert\(placeAlertFor\(place\.id\)\);\s*setShowPlaceAlertModal\(true\);/,
    );
    expect(modal).toContain(
      "{props.editingAlert ? t('placeAlerts.editAlert') : t('placeAlerts.createAlert')}",
    );
    expect(open).not.toContain('setShowPlaceAlertsListModal');
  });

  it('both ways in use it: the sidebar bell and the popup\'s Alert button', () => {
    expect(map.match(/openPlaceAlerts\(place\);/g)?.length).toBe(2);
    const popup = map.slice(map.indexOf(`popupEl.querySelector('[data-action="alert"]')`));
    expect(popup.slice(0, popup.indexOf('});'))).toContain('openPlaceAlerts(place);');
  });

  it('the bell labels the action as edit or create and is marked for an existing alert', () => {
    expect(map).toContain("class={`place-action-btn ${placeAlertFor(place.id) ? 'has-alerts' : ''}`}");
    expect(map).toContain(
      "title={placeAlertFor(place.id) ? t('placeAlerts.editAlert') : t('placeAlerts.createAlert')}",
    );
    expect(en.placeAlerts.editAlert).toBe('Edit place alert');
    expect(en.placeAlerts.createAlert).toBe('Create place alert');
  });

  it('no longer mounts or keeps the separate list of place alerts', () => {
    expect(map).not.toContain('PlaceAlertsListModal');
    expect(map).not.toContain('showPlaceAlertsListModal');
    expect(existsSync(join(src, 'components', 'PlaceAlertsListModal.tsx'))).toBe(false);
  });

  it('the store list is this person\'s alerts: the API list is filtered by the server', () => {
    expect(store).toContain("apiGet<PlaceAlertApiResponse[]>('/api/v1/place-alerts')");
    expect(store).toContain('userId: response.user_id,');
    expect(store).toContain('return alerts().filter(a => a.placeId === placeId);');
  });
});
