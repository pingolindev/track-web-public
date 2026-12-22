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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { refreshWhileVisible, VISIBLE_REFRESH_MS, type VisibilitySource } from './visibleRefresh';

/**
 * The open map's rhythm: every 30 s while the tab is visible, at once when it
 * becomes visible again, nothing while it is hidden.
 */

class FakeDocument implements VisibilitySource {
  visibilityState = 'visible';
  private listeners = new Set<() => void>();
  addEventListener(_type: 'visibilitychange', listener: () => void) {
    this.listeners.add(listener);
  }
  removeEventListener(_type: 'visibilitychange', listener: () => void) {
    this.listeners.delete(listener);
  }
  /** What the browser does when the tab is shown or hidden. */
  become(state: 'visible' | 'hidden') {
    this.visibilityState = state;
    for (const l of [...this.listeners]) l();
  }
  get listening() {
    return this.listeners.size;
  }
}

describe('refreshWhileVisible', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('is every 30 seconds', () => {
    expect(VISIBLE_REFRESH_MS).toBe(30_000);
  });

  it('visible: at once, then every 30 s', () => {
    const doc = new FakeDocument();
    const refresh = vi.fn();
    const stop = refreshWhileVisible(refresh, { doc });
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(29_999);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    expect(refresh).toHaveBeenCalledTimes(4);
    stop();
  });

  it('hidden: nothing, however long it stays hidden', () => {
    const doc = new FakeDocument();
    doc.visibilityState = 'hidden';
    const refresh = vi.fn();
    const stop = refreshWhileVisible(refresh, { doc });
    vi.advanceTimersByTime(10 * 60_000);
    expect(refresh).not.toHaveBeenCalled();
    stop();
  });

  it('becoming visible: at once, then every 30 s from then', () => {
    const doc = new FakeDocument();
    doc.visibilityState = 'hidden';
    const refresh = vi.fn();
    const stop = refreshWhileVisible(refresh, { doc });
    vi.advanceTimersByTime(45_000);
    doc.become('visible');
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(29_999);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
  });

  it('hidden again: it stops; shown again: at once', () => {
    const doc = new FakeDocument();
    const refresh = vi.fn();
    const stop = refreshWhileVisible(refresh, { doc });
    vi.advanceTimersByTime(30_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    doc.become('hidden');
    vi.advanceTimersByTime(5 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    doc.become('visible');
    expect(refresh).toHaveBeenCalledTimes(3);
    stop();
  });

  it('started without "at once": the first refresh is 30 s later', () => {
    const doc = new FakeDocument();
    const refresh = vi.fn();
    const stop = refreshWhileVisible(refresh, { doc, immediate: false });
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    stop();
  });

  it('with a hidden rate: hidden, every 2 min; shown, at once and back to its own rate', () => {
    const doc = new FakeDocument();
    doc.visibilityState = 'hidden';
    const refresh = vi.fn();
    const stop = refreshWhileVisible(refresh, { doc, intervalMs: 20_000, hiddenIntervalMs: 120_000 });
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(119_999);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(120_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    doc.become('visible');
    expect(refresh).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(20_000);
    expect(refresh).toHaveBeenCalledTimes(4);
    stop();
  });

  it('with a hidden rate: hidden again, the slow rate counts from then', () => {
    const doc = new FakeDocument();
    const refresh = vi.fn();
    const stop = refreshWhileVisible(refresh, { doc, intervalMs: 20_000, hiddenIntervalMs: 120_000, immediate: false });
    vi.advanceTimersByTime(30_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    doc.become('hidden');
    vi.advanceTimersByTime(119_999);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
    vi.advanceTimersByTime(10 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('stopped: no timer and no listener left behind', () => {
    const doc = new FakeDocument();
    const refresh = vi.fn();
    const stop = refreshWhileVisible(refresh, { doc });
    expect(doc.listening).toBe(1);
    stop();
    expect(doc.listening).toBe(0);
    vi.advanceTimersByTime(5 * 60_000);
    doc.become('hidden');
    doc.become('visible');
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
