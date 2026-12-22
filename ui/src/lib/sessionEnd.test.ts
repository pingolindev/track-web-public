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
import { announceSessionEnd, hearSessionEnds, sessionIsGone, SESSION_CHANNEL } from './sessionEnd';

/** The session's end, its proof and the word between tabs. */

const answer = (status: number, contentType = 'application/json') =>
  async () => ({ status, headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? contentType : null) } }) as unknown as Response;

describe('is the session really gone?', () => {
  it('only a JSON 401 or 403 from /auth/me says so', async () => {
    expect(await sessionIsGone(answer(401))).toBe(true);
    expect(await sessionIsGone(answer(403, 'application/json; charset=utf-8'))).toBe(true);
  });
  it('a 200, a WAF page, a 5xx, a 429 or no answer says nothing', async () => {
    for (const f of [answer(200), answer(401, 'text/html'), answer(403, 'text/html'), answer(503), answer(429)]) {
      expect(await sessionIsGone(f)).toBe(false);
    }
    expect(await sessionIsGone(async () => { throw new TypeError('Failed to fetch'); })).toBe(false);
  });
});

describe('the word between this browser\'s Track tabs', () => {
  type Msg = { data: unknown };
  const pair = () => {
    const sent: unknown[] = [];
    const listeners: Array<(e: Msg) => void> = [];
    const open = (name: string) => {
      expect(name).toBe(SESSION_CHANNEL);
      const ch = {
        onmessage: null as ((e: Msg) => void) | null,
        postMessage: (m: unknown) => { sent.push(m); for (const l of listeners) l({ data: m }); },
        close: () => {},
      };
      queueMicrotask(() => { if (ch.onmessage) listeners.push(ch.onmessage); });
      return ch;
    };
    return { open, sent, listeners };
  };

  it('says which, and whose', () => {
    const p = pair();
    announceSessionEnd('erased', 'acct-1', p.open);
    expect(p.sent).toEqual([{ type: 'erased', account: 'acct-1' }]);
  });

  it('hears the two kinds with an account, and nothing else', async () => {
    const p = pair();
    const heard: Array<[string, string]> = [];
    const stop = hearSessionEnds((k, a) => heard.push([k, a]), p.open);
    await Promise.resolve();
    for (const l of p.listeners) {
      l({ data: { type: 'signedOut', account: 'a' } });
      l({ data: { type: 'erased', account: 'b' } });
      l({ data: { type: 'erased' } });
      l({ data: { type: 'other', account: 'c' } });
      l({ data: null });
      l({ data: 'erased' });
    }
    expect(heard).toEqual([['signedOut', 'a'], ['erased', 'b']]);
    stop();
  });

  it('no channel in this browser: nothing told, nothing heard, nothing thrown', () => {
    expect(() => announceSessionEnd('signedOut', 'a', () => null)).not.toThrow();
    const stop = hearSessionEnds(() => { throw new Error('heard'); }, () => null);
    expect(() => stop()).not.toThrow();
  });
});
