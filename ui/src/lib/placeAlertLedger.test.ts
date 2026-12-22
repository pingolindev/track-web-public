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
 * Tests for the in-memory place-alert ledger.
 *
 * The rule that a given crossing surfaces at most once, and the cross-path
 * de-duplication both live here. The two filters in `alreadySurfacedNearby` are
 * both needed, so both are asserted directly.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  alreadySurfacedNearby,
  claim,
  claimServerCrossing,
  clearLedger,
  lastLocalSurfacedAt,
  ledgerSize,
  memberState,
  setMemberState,
} from './placeAlertLedger';
import { CROSS_PATH_DEDUPE_WINDOW_MS, type Crossing } from './placeAlertRules';

const crossing = (over: Partial<Crossing> = {}): Crossing => ({
  placeId: 'p1',
  userId: 'u1',
  transition: 'enter',
  crossedAt: 1_000_000,
  ...over,
});

beforeEach(() => clearLedger());

describe('claim — Rule 4', () => {
  it('claims a crossing exactly once', () => {
    expect(claim(crossing())).toBe(true);
    expect(claim(crossing())).toBe(false);
    expect(ledgerSize()).toBe(1);
  });

  it('treats a different crossing time as a different crossing', () => {
    expect(claim(crossing({ crossedAt: 1_000_000 }))).toBe(true);
    expect(claim(crossing({ crossedAt: 1_000_001 }))).toBe(true);
  });

  it('treats each direction separately', () => {
    expect(claim(crossing({ transition: 'enter' }))).toBe(true);
    expect(claim(crossing({ transition: 'exit' }))).toBe(true);
  });

  it('advances lastLocalSurfacedAt only for a shown local crossing', () => {
    expect(lastLocalSurfacedAt()).toBe(0);
    claim(crossing({ crossedAt: 1 }), 'local', 5000, true); // silent
    expect(lastLocalSurfacedAt()).toBe(0);
    claim(crossing({ crossedAt: 2 }), 'local', 7000, false);
    expect(lastLocalSurfacedAt()).toBe(7000);
    claim(crossing({ crossedAt: 3 }), 'server', 9000, false);
    expect(lastLocalSurfacedAt()).toBe(7000); // a server row is not a local surface
  });
});

describe('alreadySurfacedNearby — cross-path de-duplication', () => {
  const at = 1_000_000;

  it('sees the OTHER path\'s recent row', () => {
    claim(crossing({ crossedAt: at }), 'server', at);
    expect(alreadySurfacedNearby('p1', 'u1', 'enter', 'server', at, CROSS_PATH_DEDUPE_WINDOW_MS)).toBe(true);
  });

  it('does NOT let a path suppress itself — a real second arrival must still fire', () => {
    // An enter 14 minutes after a previous enter must not match the first
    // enter's own row, or a user who left and came back loses their alert.
    claim(crossing({ crossedAt: at }), 'local', at);
    expect(alreadySurfacedNearby('p1', 'u1', 'enter', 'server', at + 30_000, CROSS_PATH_DEDUPE_WINDOW_MS)).toBe(false);
  });

  it('ignores SILENT rows — history must not suppress a live crossing', () => {
    claim(crossing({ crossedAt: at }), 'server', at, true);
    expect(alreadySurfacedNearby('p1', 'u1', 'enter', 'server', at, CROSS_PATH_DEDUPE_WINDOW_MS)).toBe(false);
  });

  it('is anchored on the crossing time and bounded only below', () => {
    claim(crossing({ crossedAt: at }), 'server', at);
    // A crossing just inside the window matches...
    expect(alreadySurfacedNearby('p1', 'u1', 'enter', 'server', at + CROSS_PATH_DEDUPE_WINDOW_MS, CROSS_PATH_DEDUPE_WINDOW_MS)).toBe(true);
    // ...one beyond it does not.
    expect(alreadySurfacedNearby('p1', 'u1', 'enter', 'server', at + CROSS_PATH_DEDUPE_WINDOW_MS + 1, CROSS_PATH_DEDUPE_WINDOW_MS)).toBe(false);
    // No upper bound: the other path's view may land before ours too.
    expect(alreadySurfacedNearby('p1', 'u1', 'enter', 'server', at - 60_000, CROSS_PATH_DEDUPE_WINDOW_MS)).toBe(true);
  });

  it('scopes to place, member and direction', () => {
    claim(crossing({ crossedAt: at }), 'server', at);
    expect(alreadySurfacedNearby('p2', 'u1', 'enter', 'server', at, CROSS_PATH_DEDUPE_WINDOW_MS)).toBe(false);
    expect(alreadySurfacedNearby('p1', 'u2', 'enter', 'server', at, CROSS_PATH_DEDUPE_WINDOW_MS)).toBe(false);
    expect(alreadySurfacedNearby('p1', 'u1', 'exit', 'server', at, CROSS_PATH_DEDUPE_WINDOW_MS)).toBe(false);
  });
});

describe('claimServerCrossing — separate id namespace', () => {
  it('does not consume the id a real local crossing at the same millisecond would use', () => {
    const now = 1_000_000;
    expect(claimServerCrossing('p1', 'u1', 'enter', now)).toBe(true);
    // The local path must still be able to claim its own identity for that ms;
    // otherwise a genuine crossing would be silently swallowed by the server row.
    expect(claim(crossing({ crossedAt: now }), 'local', now)).toBe(true);
    expect(ledgerSize()).toBe(2);
  });

  it('records a row the local path can see', () => {
    const now = 1_000_000;
    claimServerCrossing('p1', 'u1', 'enter', now);
    expect(alreadySurfacedNearby('p1', 'u1', 'enter', 'server', now, CROSS_PATH_DEDUPE_WINDOW_MS)).toBe(true);
  });
});

describe('member state — Rule 1', () => {
  it('round-trips per (place, member)', () => {
    setMemberState('p1', 'u1', { isInside: true, lastLocationAt: 500 });
    expect(memberState('p1', 'u1')).toEqual({ isInside: true, lastLocationAt: 500 });
    expect(memberState('p1', 'u2')).toBeNull();
    expect(memberState('p2', 'u1')).toBeNull();
  });

  it('never moves the watermark backward', () => {
    // Two feeds race (the circle poll and MapView's discrete refresh). Letting an
    // older batch lower the watermark would let an accounted-for point replay
    // through reconcile and re-drive a transition that already surfaced.
    setMemberState('p1', 'u1', { isInside: true, lastLocationAt: 900 });
    setMemberState('p1', 'u1', { isInside: false, lastLocationAt: 400 });
    expect(memberState('p1', 'u1')).toEqual({ isInside: true, lastLocationAt: 900 });
    setMemberState('p1', 'u1', { isInside: false, lastLocationAt: 1200 });
    expect(memberState('p1', 'u1')).toEqual({ isInside: false, lastLocationAt: 1200 });
  });
});

describe('clearLedger', () => {
  it('drops state, rows and the local watermark (logout / account switch)', () => {
    setMemberState('p1', 'u1', { isInside: true, lastLocationAt: 900 });
    claim(crossing(), 'local', 1000);
    clearLedger();
    expect(memberState('p1', 'u1')).toBeNull();
    expect(ledgerSize()).toBe(0);
    expect(lastLocalSurfacedAt()).toBe(0);
    expect(claim(crossing(), 'local', 1000)).toBe(true); // claimable again
  });
});
