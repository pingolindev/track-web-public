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
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { momentMs, shownAt, withoutPointsBeforeTheirMoment, withoutTrailPointsBeforeTheirMoment } from './historyShownFrom';
import { sharingStatusFromRoster } from './memberSharing';

/**
 * A minor's history from the moment they turn it on. The answers in history-shown-from-vectors.json
 * are pinned here; Track Android and Track iOS pin the same file.
 */
const FILE = readFileSync(join(__dirname, 'history-shown-from-vectors.json'));
const VECTORS = JSON.parse(FILE.toString('utf8'));

type Case = { name: string; member: { history_shown_from?: unknown }; points: { t_ms: number | null; shown: boolean }[] };

describe('history_shown_from (history_shown_from.py vectors)', () => {
  it('the vectors are the ones history_shown_from.py writes', () => {
    expect(createHash('sha256').update(FILE).digest('hex')).toBe(
      '98e589421dc01b1fb00a562693905ee0a25c213f974f7d0d8a0c7652b318d53a',
    );
    expect(momentMs(VECTORS.moment)).toBe(VECTORS.moment_ms);
  });

  it('every point shows or not as the rule says', () => {
    expect(VECTORS.readers.length).toBeGreaterThanOrEqual(26);
    for (const c of VECTORS.readers as Case[]) {
      for (const p of c.points) {
        expect(shownAt(c.member.history_shown_from, p.t_ms), `${c.name}, t_ms ${p.t_ms}`).toBe(p.shown);
      }
    }
  });

  it('the roster keeps the value as sent, so a bad one still hides every point', () => {
    expect(sharingStatusFromRoster({}).historyShownFrom).toBeUndefined();
    expect(sharingStatusFromRoster({ history_shown_from: null }).historyShownFrom).toBeUndefined();
    expect(sharingStatusFromRoster({ history_shown_from: VECTORS.moment }).historyShownFrom).toBe(VECTORS.moment);
    expect(sharingStatusFromRoster({ history_shown_from: 42 }).historyShownFrom).toBe(42);
  });
});

describe('withoutPointsBeforeTheirMoment', () => {
  const me = '00000000-0000-4000-8000-000000000001';
  const minor = '00000000-0000-4000-8000-000000000002';
  const adult = '00000000-0000-4000-8000-000000000003';
  const at = (ms: number) => ({ timestamp: new Date(ms) });
  const moment = VECTORS.moment as string;
  const m = VECTORS.moment_ms as number;

  it('drops the points sealed before a member\'s moment, and only theirs', () => {
    const history = new Map([
      [minor, [at(m - 1), at(m), at(m + 60_000)]],
      [adult, [at(m - 86_400_000), at(m + 1)]],
      [me, [at(m - 1)]],
    ]);
    const members = [
      { id: minor, sharing: { historyShownFrom: moment } },
      { id: adult, sharing: {} },
      { id: me, sharing: { historyShownFrom: moment } },
    ];
    const out = withoutPointsBeforeTheirMoment(history, members, me);
    expect(out.get(minor)!.map((p) => p.timestamp.getTime())).toEqual([m, m + 60_000]);
    expect(out.get(adult)).toBe(history.get(adult));
    expect(out.get(me)).toBe(history.get(me));
  });

  it('a bad value hides every point of that member', () => {
    const history = new Map([[minor, [at(m + 1)]]]);
    expect(withoutPointsBeforeTheirMoment(history, [{ id: minor, sharing: { historyShownFrom: 'yesterday' } }], me).get(minor)).toEqual([]);
  });

  it('returns the same map when nothing goes', () => {
    const history = new Map([[minor, [at(m), at(m + 1)]]]);
    expect(withoutPointsBeforeTheirMoment(history, [{ id: minor, sharing: { historyShownFrom: moment } }], me)).toBe(history);
    expect(withoutPointsBeforeTheirMoment(history, [], me)).toBe(history);
  });
});

describe('withoutTrailPointsBeforeTheirMoment', () => {
  const me = '00000000-0000-4000-8000-000000000001';
  const minor = '00000000-0000-4000-8000-000000000002';
  const m = VECTORS.moment_ms as number;
  const at = (ms: number) => ({ timestamp: new Date(ms) });

  it('trims a held trail to the moment, and returns the same array when nothing changes', () => {
    const list = [
      { id: minor, sharing: { historyShownFrom: VECTORS.moment as string }, locationHistory: [at(m - 1), at(m)] },
      { id: me, sharing: { historyShownFrom: VECTORS.moment as string }, locationHistory: [at(m - 1)] },
    ];
    const out = withoutTrailPointsBeforeTheirMoment(list, me);
    expect(out[0].locationHistory!.map((p) => p.timestamp.getTime())).toEqual([m]);
    expect(out[1]).toBe(list[1]);
    expect(withoutTrailPointsBeforeTheirMoment(out, me)).toBe(out);
  });
});
