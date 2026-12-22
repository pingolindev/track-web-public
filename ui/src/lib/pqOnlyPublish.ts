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

import { errorLine } from './errorLine';

/**
 * This account publishes its post-quantum-only statement for Track. Only where /auth/me says
 * the account is opted in (`pq_only_publish`, auth's `PQ_ONLY_PUBLISHERS`), only on the dev
 * site, and only after the sweep. Nothing here publishes by itself after a time: the
 * statement is permanent.
 *
 * The sweep is what the readers' rule leans on. Every statement the account signed with the
 * Ed25519 half alone gains its ML-DSA half, and on every chain its own head is served back
 * signed as a pair. Both only add halves that are valid whether or not a statement follows, so
 * the sweep can stop anywhere and start again from the top at the next page load.
 *
 * The statements' halves are added before the account's statement and never after it. Until it
 * exists, what this account signed with one half is its own. Once it exists a statement with
 * one half proves nothing, to this browser as little as to anyone, and adding a half to one
 * would turn a forgery into the real thing.
 */

/** Track readiness "reads a seal alone" | "writes pairs" (auth pq_reads). */
export const READS_ALONE_AND_WRITES_PAIRS = 8 | 32;

/** The publishing switch of this build: the dev site only. */
export function publishingSwitchOn(hostname: string | undefined = globalThis.location?.hostname): boolean {
  const host = (hostname ?? '').toLowerCase();
  return host === 'pingolindev.com' || host.endsWith('.pingolindev.com');
}

/** What decides whether this browser sweeps and publishes now. */
export interface PublishState {
  /** The build's switch (`publishingSwitchOn`). */
  site: boolean;
  /** /auth/me says the account is opted in. */
  asked: boolean;
  /** /auth/me's readiness for Track, every session of the account. */
  reads: number;
  /** /auth/me served a statement already. */
  served: boolean;
  /** A statement of this account's is kept here already (or the store cannot say). */
  held: boolean;
  /** The root and the real signing key are loaded. */
  keys: boolean;
}

/** Whether to sweep and publish: opted in, ready, on a build that may, and not done yet. */
export function toPublish(s: PublishState): boolean {
  return s.site && s.asked && s.keys && !s.served && !s.held
    && (s.reads & READS_ALONE_AND_WRITES_PAIRS) === READS_ALONE_AND_WRITES_PAIRS;
}

/** A statement as the server lists it: the canonical bytes and the Ed25519 signature, hex. */
export interface ListedStatement {
  statementHex: string;
  signatureHex: string;
}

/** What the statements' part of the sweep needs. */
export interface StatementSweep {
  /** `GET /api/v1/circles/statements/unpaired`; null when the read gave no answer. */
  list(): Promise<{ statements: ListedStatement[]; more: boolean } | null>;
  /** The ML-DSA half for a statement that is this account's under the key in use, or null (lib/crypto `ownStatementHalf`). */
  half(statement: ListedStatement): string | null;
  /** `PUT /api/v1/circles/statements/halves`; whether the server took the request. */
  add(halves: Array<{ statement: string; signature_mldsa: string }>): Promise<boolean>;
}

/** As many halves as one request carries (Track `MAX_STATEMENT_HALVES`). */
export const HALVES_PER_REQUEST = 50;

/** One list holds 500 statements; this many lists is far more than any account has signed. */
const MAX_LISTS = 8;

/**
 * The sweep, statements: every statement of this account's that the server keeps with the
 * Ed25519 half alone gains its ML-DSA half. `paired` only once a fresh list holds none that
 * this browser would sign and says there are no more. Anything else is `not-yet`, and the
 * account does not publish: a list that gave no answer, a request the server did not take, a
 * half that could not be made, a statement still listed after its half went up.
 *
 * A listed statement this browser does not sign (`half` gives null) is left alone and does not
 * hold the sweep up: it was signed with another identity's key, before a password reset, and
 * only this account's own devices count it, by that identity.
 */
export async function statementsPaired(io: StatementSweep): Promise<'paired' | 'not-yet'> {
  const sent = new Set<string>();
  for (let lists = 0; lists < MAX_LISTS; lists++) {
    const listed = await io.list();
    if (!listed) return 'not-yet';
    const halves: Array<{ statement: string; signature_mldsa: string }> = [];
    for (const st of listed.statements) {
      const half = io.half(st);
      if (half === null) continue;
      // Its half went up and the server still lists it: not kept. Stop here.
      if (sent.has(st.statementHex)) return 'not-yet';
      halves.push({ statement: st.statementHex, signature_mldsa: half });
    }
    if (halves.length === 0) {
      // A list cut short whose statements are all left alone hides the rest: not through.
      return listed.more ? 'not-yet' : 'paired';
    }
    for (let i = 0; i < halves.length; i += HALVES_PER_REQUEST) {
      const some = halves.slice(i, i + HALVES_PER_REQUEST);
      if (!(await io.add(some))) return 'not-yet';
      for (const h of some) sent.add(h.statement);
    }
  }
  return 'not-yet';
}

export type PublishOutcome =
  /** Not opted in, not ready, not this build's to do, or done already. */
  | 'not-asked'
  /** The sweep is not through: tried again at the next start. */
  | 'sweeping'
  /** Stored, and read back from /auth/me. */
  | 'published'
  /** auth did not take it (a session not ready, or the route closed). */
  | 'refused'
  /** It could not be signed or sent. */
  | 'failed';

/** What publishing needs from the app. */
export interface Publisher {
  state(): PublishState;
  /** The sweep, heads: served back as pairs at the head of every chain (lib/refreshRecords `ownHeadsPaired`). */
  headsPaired(): Promise<'paired' | 'not-yet'>;
  /** The sweep, statements (`statementsPaired` over the app's requests). */
  statementsPaired(): Promise<'paired' | 'not-yet'>;
  /** The statement, signed with both keys (lib/crypto `signOwnPqOnlyStatement`). */
  sign(): Promise<{ signatureB64: string; mldsaSignatureB64: string } | null>;
  /** `PUT /api/v1/auth/pq-only`. */
  put(signed: { signatureB64: string; mldsaSignatureB64: string }): Promise<'stored' | 'refused' | 'failed'>;
  /** Read /auth/me again and keep what it serves (never the request's own copy). */
  readBack(): Promise<void>;
}

/**
 * Sweep, then publish. Returns what happened; never throws.
 *
 * The statements come last before the signature: the list that says "none left" is read as
 * late as it can be. The state is asked again after the sweep, which takes several requests: a
 * sign-out, another tab or another device may have moved things meanwhile, and a statement
 * that /auth/me serves by then means the statements' pass must not have run after it. This
 * browser's own check is the one before the sweep starts; another device publishing in the
 * same minute is what `held` and `served` catch at the second look.
 */
export async function publishWhenSwept(p: Publisher): Promise<PublishOutcome> {
  try {
    if (!toPublish(p.state())) return 'not-asked';
    if ((await p.headsPaired()) !== 'paired') return 'sweeping';
    if (!toPublish(p.state())) return 'not-asked';
    if ((await p.statementsPaired()) !== 'paired') return 'sweeping';
    if (!toPublish(p.state())) return 'not-asked';
    const signed = await p.sign();
    if (!signed) return 'failed';
    const stored = await p.put(signed);
    if (stored !== 'stored') return stored;
    await p.readBack();
    return 'published';
  } catch (e) {
    console.warn('[pq-only] publishing stopped:', errorLine(e));
    return 'failed';
  }
}
