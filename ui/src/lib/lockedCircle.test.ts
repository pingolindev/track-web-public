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
import en from './i18n/locales/en.json';
import { lockedCircleCause, LOCKED_CAUSE_TEXT_KEY, type LockedCircleFacts } from './lockedCircle';

/**
 * "Locked circle" explanations are chosen by cause. The reset case needs its
 * own: after an email reset the data looks gone, and few people would think of
 * the only way back, which is restoring the pre-reset keys with the recovery
 * key in the account portal.
 */

const base: LockedCircleFacts = {
  hasWrap: true,
  memberKeyVersion: 3,
  circleKeyVersion: 3,
  importOutcome: 'unreadable',
  heldButStale: false,
  accountWasReset: false,
};

describe('lockedCircleCause', () => {
  it('no wrap at all: just joined, any member hands it over', () => {
    expect(lockedCircleCause({ ...base, hasWrap: false, memberKeyVersion: null })).toBe('awaiting-key');
  });

  it('our wrap is older than the circle: a newer key has not reached us', () => {
    expect(lockedCircleCause({ ...base, memberKeyVersion: 2 })).toBe('behind');
  });

  it('a refused wrap says so — not "wait for the owner"', () => {
    expect(lockedCircleCause({ ...base, importOutcome: 'refused' })).toBe('unverified');
  });

  it('a key older than one already accepted is stale, not merely unreadable', () => {
    expect(lockedCircleCause({ ...base, importOutcome: undefined, heldButStale: true })).toBe('stale');
  });

  it('after the user\'s own reset, point to the recovery restore', () => {
    expect(lockedCircleCause({ ...base, accountWasReset: true })).toBe('reset');
    expect(lockedCircleCause({ ...base })).toBe('unreadable');
  });

  it('every cause has English copy, without key talk, and the reset copy says where to restore access', () => {
    const lookup = (key: string): unknown =>
      key.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), en);
    for (const { title, body } of Object.values(LOCKED_CAUSE_TEXT_KEY)) {
      expect(typeof lookup(title), `${title} missing from en.json`).toBe('string');
      expect(typeof lookup(body), `${body} missing from en.json`).toBe('string');
      // Say what happens, never keys ("recovery key" is a product noun).
      expect(`${String(lookup(title))} ${String(lookup(body))}`.replace(/recovery key/gi, ''))
        .not.toMatch(/\bkeys?\b|re-?key|rotat/i);
    }
    expect(lookup(LOCKED_CAUSE_TEXT_KEY.reset.body)).toMatch(/restore access in your account settings/);
    // The words for a browser that is behind or cannot open its copy.
    expect(lookup(LOCKED_CAUSE_TEXT_KEY.behind.title)).toBe('Waiting to sync');
    expect(lookup(LOCKED_CAUSE_TEXT_KEY.unverified.body)).toBe(
      'Awaiting sync for circle settings from another member. Locations will be queued until synced.',
    );
    // A newcomer is not waiting for anyone in particular ("Almost ready").
    expect(lookup(LOCKED_CAUSE_TEXT_KEY['awaiting-key'].body)).toMatch(/as soon as another member's app is online/);
    // Nothing tells anyone to wait for "the owner": they may be the owner.
    for (const { body } of Object.values(LOCKED_CAUSE_TEXT_KEY)) {
      expect(String(lookup(body))).not.toMatch(/wait for the (circle )?owner|owner or admin/i);
    }
  });
});
