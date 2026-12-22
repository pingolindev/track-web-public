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

import { describe, it, expect, vi } from 'vitest';
import { redrawWhenLoaded, type LoadingMap } from './redrawWhenLoaded';

/**
 * A redraw asked for while the map is loading tiles still happens. Dropped, it
 * would leave a member listed with a position and no marker until the next
 * change.
 */

/** As MapLibre does it: a one-time listener is removed before it is called, and 'idle' fires only once loaded. */
class FakeMap implements LoadingMap {
  isLoaded = false;
  private idleListeners = new Set<() => void>();
  readonly once = vi.fn((_type: 'idle', listener: () => void) => {
    this.idleListeners.add(listener);
  });
  readonly off = vi.fn((_type: 'idle', listener: () => void) => {
    this.idleListeners.delete(listener);
  });
  loaded() {
    return this.isLoaded;
  }
  /**
   * The tiles finish loading: the map is loaded and fires 'idle'. MapLibre
   * calls its other 'idle' listeners before the one-time ones; `before` is
   * what those do first.
   */
  settle(before?: () => void) {
    this.isLoaded = true;
    before?.();
    const listeners = [...this.idleListeners];
    this.idleListeners.clear();
    for (const l of listeners) l();
  }
  get waiting() {
    return this.idleListeners.size;
  }
}

describe('redrawWhenLoaded', () => {
  it('loaded: drawn at once, nothing waits', () => {
    const map = new FakeMap();
    map.isLoaded = true;
    const draw = vi.fn();
    redrawWhenLoaded(() => map, draw).request();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(map.once).not.toHaveBeenCalled();
  });

  it('still loading at the update: nothing drawn yet; the next idle draws it exactly once', () => {
    const map = new FakeMap();
    const draw = vi.fn();
    redrawWhenLoaded(() => map, draw).request();
    expect(draw).not.toHaveBeenCalled();
    expect(map.waiting).toBe(1);

    map.settle();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(map.waiting).toBe(0);
    // A later idle (any pan or zoom ends in one) draws nothing more.
    map.settle();
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it('two updates while loading: one retry, one draw', () => {
    const map = new FakeMap();
    const draw = vi.fn();
    const redraw = redrawWhenLoaded(() => map, draw);
    redraw.request();
    redraw.request();
    expect(map.once).toHaveBeenCalledTimes(1);
    expect(map.waiting).toBe(1);

    map.settle();
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it('a draw that can run now drops the one waiting', () => {
    const map = new FakeMap();
    const draw = vi.fn();
    const redraw = redrawWhenLoaded(() => map, draw);
    redraw.request();
    map.isLoaded = true;
    redraw.request();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(map.waiting).toBe(0);
    map.settle();
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it('waits again after a retry has run', () => {
    const map = new FakeMap();
    const draw = vi.fn();
    const redraw = redrawWhenLoaded(() => map, draw);
    redraw.request();
    map.settle();
    map.isLoaded = false;
    redraw.request();
    expect(map.waiting).toBe(1);
    map.settle();
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it('loading again by the time the retry runs (another idle listener set new data): it waits for the next idle', () => {
    const map = new FakeMap();
    const draw = vi.fn();
    const redraw = redrawWhenLoaded(() => map, draw);
    redraw.request();
    map.settle(() => {
      map.isLoaded = false;
    });
    expect(draw).not.toHaveBeenCalled();
    expect(map.waiting).toBe(1);
    map.settle();
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it('cancel (the page goes away): the waiting redraw is dropped', () => {
    const map = new FakeMap();
    const draw = vi.fn();
    const redraw = redrawWhenLoaded(() => map, draw);
    redraw.request();
    redraw.cancel();
    expect(map.off).toHaveBeenCalledTimes(1);
    expect(map.waiting).toBe(0);
    map.settle();
    expect(draw).not.toHaveBeenCalled();
  });

  it('two redraws on one map (member and destination markers): each has its own retry, and neither swallows the other', () => {
    const map = new FakeMap();
    const drawMembers = vi.fn();
    const drawDestinations = vi.fn();
    const members = redrawWhenLoaded(() => map, drawMembers);
    const destinations = redrawWhenLoaded(() => map, drawDestinations);
    members.request();
    destinations.request();
    members.request();
    expect(map.waiting).toBe(2);
    map.settle();
    expect(drawMembers).toHaveBeenCalledTimes(1);
    expect(drawDestinations).toHaveBeenCalledTimes(1);

    // Dropping one leaves the other waiting.
    map.isLoaded = false;
    members.request();
    destinations.request();
    members.cancel();
    map.settle();
    expect(drawMembers).toHaveBeenCalledTimes(1);
    expect(drawDestinations).toHaveBeenCalledTimes(2);
  });

  it('no map yet: nothing drawn and nothing waits (the map\'s load draws everything)', () => {
    const draw = vi.fn();
    const redraw = redrawWhenLoaded(() => undefined, draw);
    redraw.request();
    redraw.cancel();
    expect(draw).not.toHaveBeenCalled();
  });
});
