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
 * A map redraw that waits for the map instead of being dropped.
 *
 * MapLibre's `loaded()` is false while any tile or source is still loading
 * (`!this._styleDirty && !this._sourcesDirty && !!this.style &&
 * this.style.loaded()`), and a marker redraw can do nothing then. Dropped,
 * a member list that changed while tiles loaded would not be drawn until
 * the next change: a member who resumed sharing would be listed with their
 * position while the map showed no marker for them.
 *
 * So a redraw asked for while the map isn't loaded runs once on the map's
 * next 'idle', which MapLibre fires only when `loaded()` is true. Asked again
 * before then, it still runs once: the draw reads the page's current state,
 * so the latest ask is the one drawn. The retry asks again rather than
 * drawing blind: MapLibre runs the map's `on('idle')` listeners, and `once`
 * ones added earlier, before it, and one that sets new data has the map
 * loading again, so it waits for the next 'idle'. A redraw that can run at
 * once makes the waiting one unnecessary and drops it, and `cancel()` drops
 * it too (the page's cleanup). With no map yet nothing waits: the map's
 * 'load' draws everything.
 */

/** The part of a MapLibre map this needs (a fake in tests). */
export interface LoadingMap {
  loaded(): boolean;
  once(type: 'idle', listener: () => void): unknown;
  off(type: 'idle', listener: () => void): unknown;
}

export interface RedrawWhenLoaded {
  /** Draw now if the map is loaded; otherwise once, on its next 'idle'. */
  request(): void;
  /** Drop a redraw that is waiting for 'idle'. */
  cancel(): void;
}

export function redrawWhenLoaded(map: () => LoadingMap | undefined, draw: () => void): RedrawWhenLoaded {
  let waiting: { on: LoadingMap; run: () => void } | null = null;

  const cancel = () => {
    if (waiting) waiting.on.off('idle', waiting.run);
    waiting = null;
  };

  const request = () => {
    const m = map();
    if (!m) return;
    if (m.loaded()) {
      cancel();
      draw();
      return;
    }
    if (waiting) return;
    const run = () => {
      waiting = null;
      request();
    };
    waiting = { on: m, run };
    m.once('idle', run);
  };

  return { request, cancel };
}
