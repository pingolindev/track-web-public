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
 * Approximate members are shown as approximate on the map. Drawn as an exact
 * pin, a member sharing a 1-mile Bubble would seem to be at a street corner
 * they may be nowhere near, and a click would look up that corner's street
 * address.
 *
 * The rules themselves (area or pin, 1.25 ×, the largest radius seen) are
 * lib/approximateLocation's and tested there; the store carrying them is
 * stores/locations.approximate.test.ts. The page lives in one component with no
 * DOM in these tests, so these pin how it uses them, as
 * MapView.sharingRow.test.ts does.
 */

const page = readCode(join(__dirname, 'MapView.tsx'));
const between = (from: string, to: string) => {
  const start = page.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = page.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return page.slice(start, end + to.length);
};
const flat = (s: string) => s.replace(/\s+/g, ' ');

describe('an approximate member is an area, not a pin', () => {
  it('one question decides it everywhere, and never for your own entry', () => {
    expect(page).toContain('const memberArea = (m: Member): number | null => approximateAreaOf(m, sameId(m.id, getCurrentUserId()));');
  });

  it('both refreshes carry the row\'s word: the store\'s poll, and the page\'s own read of /locations/latest', () => {
    // Read for every decoded row, before the history and replay branches that
    // carry an older point forward, so a carried point takes it too.
    const loop = between('const d = decoded.row;\n            areaMap.set(', 'locationMap.set(d.userId, { lat: d.lat, lng: d.lng, timestamp });');
    expect(loop).toContain('areaMap.set(d.userId, locationsStore.approximateArea(circleId, d.userId, d.sharing));');
    expect(loop.indexOf('areaMap.set(')).toBeLessThan(loop.indexOf('if (!d.current) {'));
    // My own entry is my own reading; with no answer from /locations the carried point keeps its shape.
    expect(flat(page)).toContain(
      'const areaRadiusMeters = sameId(userId, me) || !location ? null : locationsOk ? areaMap.get(userId) ?? null : prior?.areaRadiusMeters ?? null;',
    );
    // The poll's merge: a switch between a pin and an area is a change, and is taken.
    expect(page).toContain('(member.areaRadiusMeters ?? null) !== loc.areaRadiusMeters;');
    expect(page).toContain('areaRadiusMeters: loc.areaRadiusMeters,');
  });

  it('the marker set draws the area under the avatar, which stays at its centre', () => {
    const spec = between('const area = memberArea(member);\n        desiredMembers.set(member.id, {', '));');
    expect(spec).toContain('\n          area,\n');
    // Every marker is named, a button a keyboard reaches; the approximate
    // one says so. A frozen location says it is one.
    expect(spec).toContain("label: member.frozen\n            ? member.nameKnown\n              ? t('sharingStatus.detailOff', { name: member.name })\n              : t('sharingStatus.detailOffUnnamed')\n            : area !== null ? t('circles.approximateMarkerLabel', { name: member.name }) : member.name,");
    expect(flat(spec)).toContain(
      'drawApproximateAreas([...desiredMembers.values()].flatMap((spec) => spec.area === null ? [] : [{ lng: spec.member.lng!, lat: spec.member.lat!, radiusMeters: spec.area, color: spec.color }]',
    );
    // The avatar is still placed on the point that arrived (the area's centre).
    expect(page).toContain('existing.marker.setLngLat([spec.member.lng!, spec.member.lat!]);');
    // Drawn as a circle of that radius around that point, translucent, with a dashed edge.
    const draw = between('const drawApproximateAreas = (', '\n  };');
    expect(draw).toContain('const feature = generateCirclePolygon(a.lng, a.lat, a.radiusMeters);');
    expect(draw).toContain("'fill-opacity': 0.15,");
    expect(draw).toContain("'line-dasharray': [2, 2],");
    // Cleared with the markers, so a style change or a hidden member layer leaves none behind.
    expect(between('const clearMarkers = () => {', '\n  };')).toContain('clearApproximateAreas();');
  });

  it('the marker is named for assistive technology, on creation and when it changes', () => {
    expect(en.circles.approximateMarkerLabel).toBe('{name}, approximate location');
    expect(page).toContain('if (spec.label) applyMarkerLabel(el, spec.label);');
    expect(page).toContain('applied: { color: spec.color, content: spec.content, picture: spec.picture, gray: spec.gray, fontSize: spec.fontSize, ping: spec.ping, label: spec.label },');
    const apply = between('function applyMarkerVisuals(', '\n}');
    expect(apply).toContain('applyMarkerLabel(el, next.label ?? null);');
    expect(between('function applyMarkerLabel(', '\n}')).toContain("el.setAttribute('aria-label', label);");
  });

  it('"center on all members" fits each area whole', () => {
    expect(between('const centerOnMembers = () => {', '\n  };')).toContain(
      '.flatMap(m => fitPointsOf(m, sameId(m.id, getCurrentUserId())));',
    );
  });

  it('a click on their row, or "View history", shows the whole area, not street level on their point', () => {
    const row = between('if (memberSharingDetail(member) !== null) {', 'map.flyTo({ center: [member.lng, member.lat], zoom: 16 });');
    expect(row).toContain('const area = memberArea(member);\n                          if (area !== null) {\n                            fitMemberArea(member, area);\n                            return;');
    const menu = between('const handleViewMemberHistory = () => {', '\n  };');
    expect(menu).toContain('if (area !== null) {\n          fitMemberArea(member, area);\n        } else if');
  });
});

describe('"Approximate location", and nothing finer than the area', () => {
  it('the words, with no number in them', () => {
    expect(en.circles.approximateLocation).toBe('Approximate location');
    expect(en.circles.approximateLocation).not.toMatch(/\d|mile|km/i);
  });

  it('their row, and the privacy dialog\'s roster, say it before when their location came', () => {
    const line = between('const memberLocationLine = (m: Member): string => {', '\n  };');
    expect(line).toContain("return memberArea(m) !== null ? `${t('circles.approximateLocation')} · ${when}` : when;");
    expect(page).toContain(': memberSharingText(member) ?? memberLocationLine(member)}');
    expect(page).toContain('lastSeen: memberLocationLine(m),');
  });

  it('the hover and click popups say it', () => {
    // The popup a hover (and a keyboard focus) shows.
    const hover = between('const showHover = () => {', '.addTo(map!);');
    expect(hover).toContain('const approximate = memberArea(member) !== null;');
    expect(hover).toContain("${approximate ? `<div style=\"color: #ddd; font-size: 12px;\">${escapeHtml(t('circles.approximateLocation'))}</div>` : ''}");
    const click = between('const showHighlightedSegments = (data: PointData) => {', '.addTo(map);');
    expect(click).toContain("${data.approximate ? `<div style=\"color: #ddd; font-size: 12px;\">${escapeHtml(t('circles.approximateLocation'))}</div>` : ''}");
  });

  it('a click on the marker looks up no address: the panel opens finished, with none', () => {
    const click = between("el.addEventListener('blur', hideHover);\n      el.addEventListener('click', (e) => {", "el.addEventListener('contextmenu'");
    const early = click.indexOf('if (approximate) {');
    expect(early).toBeGreaterThan(-1);
    const branch = click.slice(early, click.indexOf('return;', early));
    expect(flat(branch)).toContain('address: null, featureType: null, isLoading: false, memberId: member.id, memberName: member.name,');
    // The only lookup of the member's point comes after the approximate member has gone.
    expect(click.indexOf('geocodingStore.reverseGeocode(member.lat!, member.lng!)')).toBeGreaterThan(early);
    expect(click.split('reverseGeocode(').length - 1).toBe(1);
  });

  it('the panel decides by the member as they are NOW, so one opened on an exact pin drops its address too', () => {
    const memo = between('const panelIsApproximate = createMemo(() => {', '\n  });');
    expect(memo).toContain('const member = members().find((m) => m.id === id);');
    // As drawn, so a frozen location shared as an area is one too.
    expect(memo).toContain('return !!member && memberArea(asDrawn(member)) !== null;');
  });

  it('the panel: "Approximate location" in place of an address; no address, details, coordinates, or place actions', () => {
    expect(page).toContain('<Show when={mapSearch.selectedLocation()?.address && !panelIsApproximate()}>');
    expect(page).toContain("<Show when={panelIsApproximate()}>\n                  <div class=\"location-address-secondary\">{t('circles.approximateLocation')}</div>");
    expect(page).toContain('<Show when={!panelIsApproximate() && !mapSearch.selectedLocation()?.address && !mapSearch.selectedLocation()?.name}>');
    const details = between('const approximate = panelIsApproximate();', '\n                    </>');
    expect(details).toContain('const hasDetails = !approximate && (loc?.city || loc?.state || loc?.postcode || loc?.country);');
    // Coordinates appear in exactly two places, both inside these guards: the
    // expanded details (behind hasDetails) and the bare line.
    expect(details).toContain('<Show when={!hasDetails && !approximate}>\n                        <div class="location-coords">');
    expect(details).toContain('<Show when={mapSearch.locationDetailsExpanded() && hasDetails}>');
    // "Add to Places" and "Share destination" start from the point: not offered.
    const actions = between('<Show when={!approximate}>', '</Show>');
    expect(actions).toContain("{t('places.addToPlaces')}");
    expect(actions).toContain("{t('contextMenu.shareDestination')}");
    expect(flat(page).split("{t('places.addToPlaces')}").length - 1).toBe(1);
  });
});

describe('the strings are plain', () => {
  it('no key talk and no "SOS" in what was added', () => {
    for (const s of [en.circles.approximateLocation, en.circles.approximateMarkerLabel]) {
      expect(s).not.toMatch(/\bkey\b|encrypt|SOS/i);
    }
  });

  it('the page reads the strings it uses', () => {
    const used = [...page.matchAll(/t\('circles\.(approximate\w+)'/g)].map((m) => m[1]);
    expect(new Set(used)).toEqual(new Set(['approximateLocation', 'approximateMarkerLabel']));
  });
});

describe('AMENDMENT 1 on the map: the point at the centre of an area', () => {
  it('the page\'s own read holds the row\'s word and has the store place every point it shows for a member', () => {
    expect(page).toContain('sharingMap.set(d.userId, d.sharing);');
    expect(flat(page)).toContain(
      'const location = found && sharingNow ? { ...found, ...locationsStore.approximatePoint(circleId, userId, { lat: found.lat, lng: found.lng, timestampMs: (found.timestamp ?? rebuiltAt).getTime(), }, sharingNow), } : found;',
    );
    expect(page).toContain('const sharingNow = sameId(userId, me) ? undefined : sharingMap.get(userId);');
    // What the member is built from is that point, never the one found.
    const build = between('const location = found && sharingNow', 'areaRadiusMeters,\n        }, me, rebuiltAt);');
    expect(build).toContain('lat: location?.lat,');
    expect(build).toContain('lng: location?.lng,');
    // `found` is read for the point handed to the store, and nowhere else.
    expect(build.split('found.lat').length - 1).toBe(1);
    expect(build.split('found.lng').length - 1).toBe(1);
    expect(build).not.toContain('found?.');
  });
});
