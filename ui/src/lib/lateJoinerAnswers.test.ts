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
import { keepLateJoinerAnswer, lateJoinerAnswered, LATE_JOINER_ANSWERS_PREFIX } from './lateJoinerAnswers';
import { PER_ACCOUNT_PREFIXES } from './localState';

/**
 * The late-joiner answers kept per account and circle (lib/lateJoinerAnswers).
 * Answers that can't be read are none at all, and then nothing is asked;
 * nothing is ever written over them.
 */

const A = 'aaaaaaaa-1111-4222-8333-444444444444';
const C = 'cccccccc-1111-4222-8333-444444444444';
const P = '0b5f5bf1-0000-4000-8000-000000000001';

function memory(): Storage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => map.clear(),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() { return map.size; },
  };
}

const invitation = (id: string, person = 'quinn@example.test') => ({ statementId: id, signerUserId: P, person, issuedAt: 1792900000 });

describe('the late-joiner answers this browser keeps', () => {
  it('none at first; an answer is kept, read back, and once per statement id', () => {
    const s = memory();
    expect(lateJoinerAnswered(s, A, C)).toEqual([]);
    expect(keepLateJoinerAnswer(s, A, C, invitation('st-1'))).toBe(true);
    expect(keepLateJoinerAnswer(s, A, C, invitation('ST-1'))).toBe(true);
    expect(lateJoinerAnswered(s, A, C)).toEqual([invitation('st-1')]);
  });

  it('per account and circle, each by its canonical id', () => {
    const s = memory();
    keepLateJoinerAnswer(s, A.toUpperCase(), C.toUpperCase(), invitation('st-1'));
    expect(lateJoinerAnswered(s, A, C)).toHaveLength(1);
    expect(lateJoinerAnswered(s, A, 'dddddddd-1111-4222-8333-444444444444')).toEqual([]);
    expect(lateJoinerAnswered(s, 'bbbbbbbb-1111-4222-8333-444444444444', C)).toEqual([]);
    expect(Array.from(s.map.keys())).toEqual([`${LATE_JOINER_ANSWERS_PREFIX}.${A}`]);
  });

  it('what can\'t be read is none at all (null), and nothing is written over it', () => {
    for (const bad of ['{', '[]', '{"v":2,"circles":{}}', `{"v":1,"circles":{"${C}":[{"id":""}]}}`, '{"v":1,"circles":[]}']) {
      const s = memory();
      s.setItem(`${LATE_JOINER_ANSWERS_PREFIX}.${A}`, bad);
      expect(lateJoinerAnswered(s, A, C), bad).toBeNull();
      expect(keepLateJoinerAnswer(s, A, C, invitation('st-1')), bad).toBe(false);
      expect(s.getItem(`${LATE_JOINER_ANSWERS_PREFIX}.${A}`), bad).toBe(bad);
    }
  });

  it('no storage, or one that throws: unreadable, and nothing kept', () => {
    expect(lateJoinerAnswered(null, A, C)).toBeNull();
    expect(keepLateJoinerAnswer(null, A, C, invitation('st-1'))).toBe(false);
    const throwing = { ...memory(), getItem: () => { throw new Error('denied'); } } as unknown as Storage;
    expect(lateJoinerAnswered(throwing, A, C)).toBeNull();
    const full = memory();
    full.setItem = () => { throw new Error('quota'); };
    expect(keepLateJoinerAnswer(full, A, C, invitation('st-1'))).toBe(false);
  });

  it('it is a per-account store the sign-in and the forget route both clear', () => {
    expect(PER_ACCOUNT_PREFIXES).toContain(LATE_JOINER_ANSWERS_PREFIX);
  });
});
