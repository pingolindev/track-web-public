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
import { createEffect, createRoot, createSignal, untrack } from 'solid-js';
import { redrawWhenLoaded } from '../lib/redrawWhenLoaded';
import { readCode } from '../lib/readCode.fixture';

/**
 * The redraws of the member markers (on a members or own position change, and
 * after a history load) and of the destination markers must not do nothing while
 * the map is loading tiles (`if (map && map.loaded()) { … }`), or a change that
 * lands then is not drawn until the next one. They ask lib/redrawWhenLoaded,
 * which draws at once or once on the map's next 'idle' (tested there). The page
 * lives in one component with no DOM in these tests, so these pin how it uses it,
 * as MapView.approximate.test.ts does.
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

describe('map redraws wait for a loading map instead of being dropped', () => {
  it('no redraw is guarded by map.loaded() any more', () => {
    expect(page).not.toContain('map.loaded()');
  });

  it('the member markers: one redraw, the one the effects ran before (trails cleared, markers updated in place)', () => {
    expect(flat(page)).toContain('const memberRedraw = redrawWhenLoaded(() => map, () => { clearTrails(); addMemberMarkers(); });');
    expect(page.split('redrawWhenLoaded(() => map, () => {').length - 1).toBe(1);
  });

  it('the members/personal effect asks for it, with no guard of its own, and follows the history filter itself', () => {
    // And a circle's frozen locations, which a read can change with no member change, and every
    // picture shown (stores/avatars), which arrives, changes and goes with none too.
    expect(flat(page)).toContain(
      "createEffect(() => { const _members = members(); const _personal = personalLocation(); const _filter = historyFilterMemberId(); const _frozen = locationsStore.frozenIn(selectedCircle()); const _pictures = avatarsStore.revision(); memberRedraw.request(); });",
    );
  });

  it('a history load asks for the same redraw, after the fetch, outside tracking (log line included)', () => {
    const history = between('const updateMarkersWithHistory = async () => {', '    updateMarkersWithHistory();');
    expect(history.indexOf('memberRedraw.request();')).toBeGreaterThan(history.indexOf('await fetchLocationHistory(circleId, start, end);'));
    expect(flat(history)).toContain(
      'untrack(() => { console.log(`[MapView] Re-rendering markers, members count: ${members().length}, personal history: ${personalLocationHistory().length}`); memberRedraw.request(); });',
    );
  });

  it('the members effect keeps following what the draw reads: a new history filter has no other redraw', () => {
    // In history mode "View history" on a member sets only the filter, which
    // addTrailLines reads; the members effect is what draws it.
    expect(page).toContain('const filterMemberId = historyFilterMemberId();');
    expect(flat(between('const viewMemberHistory = (memberId: string) => {', '\n  };'))).toContain(
      "setHistoryFilterMemberId(memberId); if (timeRange.isLive()) { timeRange.setTimePreset('last-24h'); }",
    );
    expect(flat(page)).not.toContain('untrack(() => memberRedraw.request())');
  });

  it('the destination markers have a redraw of their own, asked for by both of their effects', () => {
    expect(page).toContain('const destinationRedraw = redrawWhenLoaded(() => map, () => addDestinationMarkers());');
    const fetched = between('destinationsStore.fetchCircleDestinations(circle).then(() => {', '});');
    expect(flat(fetched)).toContain("if (mapLayers.isFeatureVisible('destinations')) { destinationRedraw.request(); }");
    expect(flat(page)).toContain('createEffect(() => { const _destinations = destinationsStore.destinations(); destinationRedraw.request(); });');
  });

  it('a redraw still waiting is dropped when the page goes away', () => {
    expect(page).toContain('onCleanup(() => memberRedraw.cancel());');
    expect(page).toContain('onCleanup(() => destinationRedraw.cancel());');
  });
});

/**
 * In live mode the time-range effect reaches the redraw with no await, so on a
 * loaded map a draw running inside that effect would make its reads the
 * effect's dependencies, and every member change would draw twice. The two
 * effects as MapView has them (pinned above), with the real scheduler and
 * Solid's own tracking.
 */
describe('a member change after a history load draws once', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const loadedMap = { loaded: () => true, once: () => undefined, off: () => undefined };

  const mount = (timeRangeRedraw: (request: () => void) => void) => {
    const [members, setMembers] = createSignal(['a']);
    const [start] = createSignal<Date | null>(null);
    let draws = 0;
    const dispose = createRoot((dispose) => {
      // The draw reads the members, as addMemberMarkers does.
      const redraw = redrawWhenLoaded(() => loadedMap, () => {
        members();
        draws++;
      });
      createEffect(() => {
        members();
        redraw.request();
      });
      createEffect(() => {
        start();
        timeRangeRedraw(() => redraw.request());
      });
      return dispose;
    });
    return { setMembers, draws: () => draws, reset: () => { draws = 0; }, dispose };
  };

  it('live mode, asked for outside tracking: one draw per member change', async () => {
    const m = mount((request) => untrack(request));
    await tick();
    m.reset();
    m.setMembers(['a', 'b']);
    await tick();
    expect(m.draws()).toBe(1);
    m.dispose();
  });

  it('live mode, asked for inside the effect (as it was): two', async () => {
    const m = mount((request) => request());
    await tick();
    m.reset();
    m.setMembers(['a', 'b']);
    await tick();
    expect(m.draws()).toBe(2);
    m.dispose();
  });
});

/**
 * The members effect reads the history filter itself. Following it only
 * through the draw's reads would work only when its last run drew at once: a
 * run that finds the map loading leaves the draw to 'idle', outside any
 * tracking, and "View history" on a member (in history mode, where it sets
 * only the filter) would wait for the next poll. The effect as MapView has it
 * (pinned above), the real scheduler, Solid's own tracking.
 */
describe('a new history filter redraws even when the last member update waited for the map', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  const mount = (readsFilter: boolean) => {
    let loaded = false;
    const idle = new Set<() => void>();
    const map = {
      loaded: () => loaded,
      once: (_type: 'idle', fn: () => void) => { idle.add(fn); },
      off: (_type: 'idle', fn: () => void) => { idle.delete(fn); },
    };
    const settle = () => {
      loaded = true;
      const fns = [...idle];
      idle.clear();
      fns.forEach((fn) => fn());
    };
    const [members] = createSignal(['a']);
    const [filter, setFilter] = createSignal<string | null>(null);
    let draws = 0;
    const dispose = createRoot((dispose) => {
      // The draw reads the filter, as addTrailLines does.
      const redraw = redrawWhenLoaded(() => map, () => {
        filter();
        draws++;
      });
      createEffect(() => {
        members();
        if (readsFilter) filter();
        redraw.request();
      });
      return dispose;
    });
    return { settle, setFilter, draws: () => draws, dispose };
  };

  it('the map loading on the last run, then a filter: one redraw', async () => {
    const m = mount(true);
    await tick();
    m.settle();
    expect(m.draws()).toBe(1);
    m.setFilter('b');
    await tick();
    expect(m.draws()).toBe(2);
    m.dispose();
  });

  it('without the effect\'s own read (as it was): none until something else changes', async () => {
    const m = mount(false);
    await tick();
    m.settle();
    m.setFilter('b');
    await tick();
    expect(m.draws()).toBe(1);
    m.dispose();
  });
});

/**
 * A picture arrives after the roster that names it, with no member change
 * (stores/avatars fetches it), and goes the same way. The effect follows the
 * store's revision itself, so it is drawn even when the last draw found the map
 * loading; a picture store that changes nothing draws nothing.
 */
describe('a picture that arrives, or goes, redraws the markers with no member change', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  const mount = (readsPictures: boolean) => {
    let loaded = false;
    const idle = new Set<() => void>();
    const map = {
      loaded: () => loaded,
      once: (_type: 'idle', fn: () => void) => { idle.add(fn); },
      off: (_type: 'idle', fn: () => void) => { idle.delete(fn); },
    };
    const settle = () => {
      loaded = true;
      const fns = [...idle];
      idle.clear();
      fns.forEach((fn) => fn());
    };
    const [members] = createSignal(['a']);
    const [revision, setRevision] = createSignal(0);
    const drawn: number[] = [];
    const dispose = createRoot((dispose) => {
      // The draw reads the pictures, as addMemberMarkers does.
      const redraw = redrawWhenLoaded(() => map, () => { drawn.push(revision()); });
      createEffect(() => {
        members();
        if (readsPictures) revision();
        redraw.request();
      });
      return dispose;
    });
    return { settle, changed: () => setRevision((n) => n + 1), drawn, dispose };
  };

  it('one redraw for each change, the map loading on the last run or not', async () => {
    const m = mount(true);
    await tick();
    m.settle();
    expect(m.drawn).toEqual([0]);
    m.changed();
    await tick();
    m.changed();
    await tick();
    expect(m.drawn).toEqual([0, 1, 2]);
    m.dispose();
  });

  it('without the effect\'s own read: none until something else changes', async () => {
    const m = mount(false);
    await tick();
    m.settle();
    m.changed();
    await tick();
    expect(m.drawn).toEqual([0]);
    m.dispose();
  });
});
