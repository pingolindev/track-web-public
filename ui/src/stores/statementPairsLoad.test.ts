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

// Every membership statement this tab signs goes with its signature's ML-DSA half, which it
// can make only once ./pqSign is loaded. The statement signers are synchronous, inside
// sections that await nothing up to the signature, so each function that calls one awaits
// loadMlDsa() before it. Signed first and loaded after, an invitation would be stored without
// its half.

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { readCode } from '../lib/readCode.fixture';

const source = readCode(join(__dirname, 'circles.ts'));
const SIGNERS = ['signInvitationToAccount', 'signInvitationToEmail', 'signRenewal', 'signAdmission'];
// A function of the store: `  const name = async (` at the store's own indent.
const FUNCTION_START = /\n  const [A-Za-z]+ = async \(/g;

function enclosingStart(at: number): number {
  let start = -1;
  for (const m of source.matchAll(FUNCTION_START)) {
    if ((m.index ?? 0) >= at) break;
    start = m.index ?? -1;
  }
  return start;
}

describe("the statement signers' ML-DSA code", () => {
  const calls = SIGNERS.flatMap((name) =>
    [...source.matchAll(new RegExp(`\\b${name}\\(`, 'g'))].map((m) => ({ name, at: m.index ?? 0 })));

  it('finds every signing call (a new signer or call is added here too)', () => {
    expect(calls.map((c) => c.name).sort()).toEqual([
      'signAdmission', 'signAdmission', 'signAdmission', 'signInvitationToAccount', 'signInvitationToEmail', 'signRenewal',
    ]);
  });

  it('is awaited in each signing function before its signature, on the path to it', () => {
    const indentAt = (at: number) => {
      const line = source.slice(source.lastIndexOf('\n', at) + 1);
      return line.length - line.trimStart().length;
    };
    for (const { name, at } of calls) {
      const start = enclosingStart(at);
      expect(start, `${name} at ${at} has an enclosing store function`).toBeGreaterThan(-1);
      // A load in a block the call is not in (deeper than the call's line) does not count: a
      // load in the account branch never runs for the address branch's invitation.
      const loads = [...source.slice(start, at).matchAll(/await loadMlDsa\(\);/g)].map((m) => start + (m.index ?? 0));
      expect(loads.some((l) => indentAt(l) <= indentAt(at)), `${name} at ${at}: await loadMlDsa() on the path before it`).toBe(true);
    }
  });
});

describe("the record builders' ML-DSA code", () => {
  const BUILDERS = ['prepareRecordedChange', 'prepareTransition', 'prepareGenesis'];
  const calls = BUILDERS.flatMap((name) =>
    [...source.matchAll(new RegExp(`\\b${name}\\(`, 'g'))].map((m) => ({ name, at: m.index ?? 0 })));
  const indentAt = (at: number) => {
    const line = source.slice(source.lastIndexOf('\n', at) + 1);
    return line.length - line.trimStart().length;
  };

  it('finds every call that builds a record', () => {
    expect(calls.map((c) => c.name).sort()).toEqual([
      'prepareGenesis', 'prepareRecordedChange', 'prepareRecordedChange', 'prepareRecordedChange', 'prepareRecordedChange',
      'prepareTransition', 'prepareTransition',
    ]);
  });

  it('is awaited in each function that builds one, on the path to it', () => {
    for (const { name, at } of calls) {
      const start = enclosingStart(at);
      expect(start, `${name} at ${at} has an enclosing store function`).toBeGreaterThan(-1);
      const loads = [...source.slice(start, at).matchAll(/await loadMlDsa\(\);/g)].map((m) => start + (m.index ?? 0));
      expect(loads.some((l) => indentAt(l) <= indentAt(at)), `${name} at ${at}: await loadMlDsa() on the path before it`).toBe(true);
    }
  });
});

describe("every statement this tab sends goes with its signature's ML-DSA half", () => {
  // A half can be made and then dropped, with statement_signature set and statement_signature_mldsa
  // not. Each place that sends a signature sends the half right beside it.
  const sends = [...source.matchAll(/statement_signature(?::| =) signed\.signatureHex/g)].map((m) => m.index ?? 0);

  it('finds every place a statement is sent (a new one is counted here too)', () => {
    expect(sends.length).toBe(5);
  });

  it('sends the half beside each signature', () => {
    for (const at of sends) {
      const next = source.slice(at, at + 400);
      expect(next.includes('statement_signature_mldsa'), `the statement sent at ${at} carries its half`).toBe(true);
    }
  });
});
