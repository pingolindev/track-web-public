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

import { describe, it, expect, beforeEach } from 'vitest';
import { PendingEngine, type KindHandler, type LookAnswer } from './engine';
import { MemoryPendingStorage, storageKey } from './storage';
import type { Sealer } from './records';
import {
  AGE_LIMIT_MS,
  LOOK_AFTER_SEND_MS,
  UNREADABLE_INVITE_KEPT_MS,
  MAX_PER_ACCOUNT,
  MAX_PER_CIRCLE,
  MAX_SIGNED_IDS,
  type LiveResult,
  type PendingChange,
  type PendingKind,
  type Recheck,
  type RunContext,
} from './model';

/**
 * The runner against an in-memory store and a seal that checks its
 * associated data like the real one: the order, the age limits, the
 * backoff, Cancel, the states that need the person again and the saved
 * statement ids, each with the break that must make it fail.
 */

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const C1 = 'c1c1c1c1-0000-4000-8000-000000000001';
const C2 = 'c2c2c2c2-0000-4000-8000-000000000002';

/** A seal that opens only with the exact associated data it was made with. */
function fakeSealer(): Sealer & { count: number } {
  const s = {
    count: 0,
    seal(domain: string, bind: { account: string; id: string; extra: string }, plaintext: string) {
      s.count++;
      const body = JSON.stringify({ ad: [domain, bind.account, bind.id, bind.extra], p: plaintext });
      return { nonce: `n${s.count}`, ciphertext: Buffer.from(body, 'utf8').toString('base64') };
    },
    open(domain: string, bind: { account: string; id: string; extra: string }, sealed: { nonce: string; ciphertext: string }) {
      try {
        const o = JSON.parse(Buffer.from(sealed.ciphertext, 'base64').toString('utf8'));
        return JSON.stringify(o.ad) === JSON.stringify([domain, bind.account, bind.id, bind.extra]) ? o.p : null;
      } catch {
        return null;
      }
    },
  };
  return s;
}

let uuidCounter = 0;
const nextStatementId = () => {
  uuidCounter++;
  return `aaaaaaaa-bbbb-4ccc-8ddd-${String(uuidCounter).padStart(12, '0')}`;
};

interface Harness {
  storage: MemoryPendingStorage;
  sealer: ReturnType<typeof fakeSealer>;
  engine: PendingEngine;
  handlers: Map<PendingKind, KindHandler>;
  current: Set<string>;
  gone: Set<string>;
  account: { id: string | null };
  clock: { now: number };
  /** What the server really holds (the primary), for the look. */
  held: Set<string>;
  lookCalls: string[][];
  lookFails: { next: number; gone?: boolean };
  settled: Array<{ change: string; held: string | null; dead: string[] }>;
  /** This account's real signing key is loaded (the password was given). */
  signing: { ready: boolean };
  /** Whether settling's write reaches the browser's storage (false: a full quota). */
  durable: { ok: boolean };
}

/**
 * A seal that names the personal key it was made under (`nonce`), and opens
 * only under keys still held: a password reset (the key gone), an adoption
 * (retired, then gone at a reload) and a restore (back) are just edits of `keys`.
 */
function taggedSealer() {
  const keys = { inUse: 'A', held: new Set(['A']) };
  const sealer: Sealer = {
    seal(domain, bind, plaintext) {
      return { nonce: keys.inUse, ciphertext: Buffer.from(JSON.stringify({ ad: [domain, bind.account, bind.id, bind.extra], p: plaintext }), 'utf8').toString('base64') };
    },
    open(domain, bind, sealed) {
      if (!keys.held.has(sealed.nonce)) return null;
      const o = JSON.parse(Buffer.from(sealed.ciphertext, 'base64').toString('utf8'));
      return JSON.stringify(o.ad) === JSON.stringify([domain, bind.account, bind.id, bind.extra]) ? o.p : null;
    },
    openInUse(domain, bind, sealed) {
      return sealed.nonce === keys.inUse ? sealer.open(domain, bind, sealed) : null;
    },
  };
  return { keys, sealer };
}

function harness(sealer?: Sealer): Harness {
  const h = {
    storage: new MemoryPendingStorage(),
    sealer: (sealer ?? fakeSealer()) as ReturnType<typeof fakeSealer>,
    handlers: new Map<PendingKind, KindHandler>(),
    current: new Set([C1, C2]),
    gone: new Set<string>(),
    account: { id: ACCOUNT as string | null },
    clock: { now: 1_790_000_000_000 },
    held: new Set<string>(),
    lookCalls: [] as string[][],
    lookFails: { next: 0 } as { next: number; gone?: boolean },
    settled: [] as Array<{ change: string; held: string | null; dead: string[] }>,
    signing: { ready: false },
    durable: { ok: true },
  } as Omit<Harness, 'engine'> as Harness;
  h.engine = new PendingEngine({
    storage: h.storage,
    sealer: h.sealer,
    now: () => h.clock.now,
    account: () => h.account.id,
    keysReady: () => true,
    holdsCurrent: (id) => h.current.has(id),
    signingReady: () => h.signing.ready,
    circleState: (id) => (h.gone.has(id) ? 'gone' : 'member'),
    handler: (k) => h.handlers.get(k),
    look: async (_circle, ids): Promise<LookAnswer> => {
      h.lookCalls.push([...ids]);
      if (h.lookFails.next > 0) {
        h.lookFails.next--;
        return h.lookFails.gone ? { ok: false, gone: true } : { ok: false };
      }
      return { ok: true, held: new Set(ids.filter((id) => h.held.has(id))) };
    },
    settle: (c, held, dead) => {
      h.settled.push({ change: c.id, held: held?.id ?? null, dead: [...dead] });
      return h.durable.ok;
    },
    changed: () => undefined,
  });
  return h;
}

/** A kind whose runs follow a script, recording each call. */
function scripted(h: Harness, kind: PendingKind, script: Array<LiveResult | ((ctx: RunContext, c: PendingChange) => Promise<LiveResult> | LiveResult)>, recheck: () => Recheck = () => ({ status: 'run' })) {
  const calls: Array<{ requestId: string; change: PendingChange; ctx: RunContext }> = [];
  h.handlers.set(kind, {
    recheck: async () => recheck(),
    run: async (change, ctx) => {
      calls.push({ requestId: ctx.requestId, change, ctx });
      const step = script.shift() ?? { status: 'done' };
      ctx.result = typeof step === 'function' ? await step(ctx, change) : step;
    },
  });
  return calls;
}

/** One run of a signing kind: sign (a fresh id, saved first), send, and the server answers `answer`; `stores` says whether it kept it. */
function signingRun(h: Harness, signedLog: string[], answer: LiveResult['status'] | 'lost-but-stored', extra: Partial<LiveResult> = {}) {
  return async (ctx: RunContext): Promise<LiveResult> => {
    const id = nextStatementId();
    await ctx.beforeSend!({ id, subject: null, expiresAt: h.clock.now + 7 * 86400_000 });
    signedLog.push(id);
    if (answer === 'lost-but-stored') {
      h.held.add(id);
      return { status: 'transient', sent: true };
    }
    if (answer === 'done') {
      h.held.add(id);
      return { status: 'done', heldId: id };
    }
    return { status: answer, sent: true, ...extra } as LiveResult;
  };
}

const queue = (h: Harness, kind: PendingKind, inputs: Record<string, unknown> = {}, circleId = C1, seen?: Record<string, unknown>) =>
  h.engine.queue({ circleId, kind, inputs, seen });

const stored = (h: Harness) => [...h.storage.changes.values()];
const noticeKeys = async (h: Harness) => (await h.engine.notices(ACCOUNT)).map((n) => n.line.key);

beforeEach(() => {
  uuidCounter = 0;
});

describe('what is kept', () => {
  it('seals inputs, seen and signed; nothing the person typed is readable in the store', async () => {
    const h = harness();
    await queue(h, 'invite', { email: 'ana@example.com', labels: { email: 'ana@example.com', circle: 'Family' } });
    const [s] = stored(h);
    const raw = JSON.stringify(s);
    expect(raw).not.toContain('ana@example.com');
    expect(raw).not.toContain('Family');
    expect(s.key).toBe(storageKey(ACCOUNT, s.id));
    const [c] = await h.engine.load(ACCOUNT);
    expect(c.inputs.email).toBe('ana@example.com');
  });

  for (const field of ['expiresAt', 'createdAt', 'kind', 'circleId'] as const) {
    it(`a record whose ${field} was edited does not open: deleted unrun, with the "couldn't be read" line`, async () => {
      const h = harness();
      const calls = scripted(h, 'destination', [{ status: 'done' }]);
      await queue(h, 'destination', { name: 'x' });
      const [s] = stored(h);
      const edited = { ...s } as Record<string, unknown>;
      if (field === 'kind') edited.kind = 'arrived';
      else if (field === 'circleId') edited.circleId = C2;
      else edited[field] = (s[field] as number) + 86_400_000;
      h.storage.changes.set(s.key, edited as never);
      await h.engine.runAll();
      expect(calls).toHaveLength(0);
      expect(stored(h)).toHaveLength(0);
      expect(await noticeKeys(h)).toEqual(['pending.unreadable']);
    });
  }

  it('a record sealed for another account does not open under this one', async () => {
    const h = harness();
    await queue(h, 'destination', { name: 'x' });
    const [s] = stored(h);
    h.storage.changes.delete(s.key);
    h.storage.changes.set(storageKey(OTHER, s.id), { ...s, key: storageKey(OTHER, s.id), account: OTHER });
    h.account.id = OTHER;
    expect(await h.engine.load(OTHER)).toHaveLength(0);
  });

  it('a done change leaves no record, and a dropped one only its notice', async () => {
    const h = harness();
    scripted(h, 'destination', [{ status: 'done' }, { status: 'permanent' }]);
    await queue(h, 'destination', { name: 'a' });
    h.clock.now += 3000;
    await queue(h, 'destination', { name: 'b' });
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.notDone']);
  });

  it('while the personal key is not in use here, nothing is kept (refused as today) and nothing is deleted', async () => {
    const h = harness();
    await queue(h, 'destination', { name: 'a' });
    const engine = new PendingEngine({
      storage: h.storage, sealer: { seal: () => { throw new Error('No personal key in use'); }, open: () => null },
      now: () => h.clock.now, account: () => ACCOUNT, keysReady: () => false, holdsCurrent: () => true, signingReady: () => false,
      circleState: () => 'member', handler: () => undefined, look: async () => ({ ok: false }), settle: () => true, changed: () => undefined,
    });
    expect((await engine.queue({ circleId: C1, kind: 'destination', inputs: {} })).status).toBe('refused');
    expect(await engine.load(ACCOUNT)).toHaveLength(0);
    expect(stored(h)).toHaveLength(1);
  });
});

describe('queuing', () => {
  it('two identical taps within 2 s are one; a third later is its own event', async () => {
    const h = harness();
    const a = await queue(h, 'destination', { name: 'a' });
    h.clock.now += 1500;
    const b = await queue(h, 'destination', { name: 'a' });
    expect(a.status === 'queued' && b.status === 'queued' && a.change.id === b.change.id).toBe(true);
    h.clock.now += 1000;
    await queue(h, 'destination', { name: 'a' });
    expect(stored(h)).toHaveLength(2);
  });

  it('an invitation merges per circle and email; the newest inputs win and signed ids stay', async () => {
    const h = harness();
    const first = await queue(h, 'invite', { email: 'Ana@Example.com', note: 1 });
    // Pretend a run signed an id meanwhile.
    const c = (await h.engine.load(ACCOUNT))[0];
    h.storage.changes.set(storageKey(ACCOUNT, c.id), (await import('./records')).sealChange(h.sealer, { ...c, signed: [{ id: 'aaaaaaaa-bbbb-4ccc-8ddd-000000000099', at: 1 }] }));
    h.clock.now += 5000;
    await queue(h, 'invite', { email: 'ana@example.com', note: 2 });
    const all = await h.engine.load(ACCOUNT);
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe(first.status === 'queued' ? first.change.id : '');
    expect(all[0].inputs.note).toBe(2);
    expect(all[0].signed.map((s) => s.id)).toEqual(['aaaaaaaa-bbbb-4ccc-8ddd-000000000099']);
  });

  it('a place edit and an alert change merge their fields; the first seen stays', async () => {
    const h = harness();
    await queue(h, 'editPlace', { placeId: 'p1', fields: { name: 'A', radius: 50 } }, C1, { updatedAt: 111 });
    h.clock.now += 5000;
    await queue(h, 'editPlace', { placeId: 'p1', fields: { name: 'B' } }, C1, { updatedAt: 222 });
    const [c] = await h.engine.load(ACCOUNT);
    expect(c.inputs.fields).toEqual({ name: 'B', radius: 50 });
    expect(c.seen.updatedAt).toBe(111);
  });

  it(`refuses the ${MAX_PER_CIRCLE + 1}th change of a circle (the "20 already waiting" line), and past ${MAX_PER_ACCOUNT} in all`, async () => {
    const h = harness();
    for (let i = 0; i < MAX_PER_CIRCLE; i++) {
      h.clock.now += 3000;
      expect((await queue(h, 'destination', { name: `d${i}` })).status).toBe('queued');
    }
    h.clock.now += 3000;
    expect((await queue(h, 'destination', { name: 'one more' })).status).toBe('tooMany');
    expect((await queue(h, 'destination', { name: 'elsewhere' }, C2)).status).toBe('queued');
    for (let i = 0; stored(h).length < MAX_PER_ACCOUNT; i++) {
      h.clock.now += 3000;
      await queue(h, 'destination', { name: `e${i}` }, `c${String(i % 9).padStart(7, '0')}-0000-4000-8000-00000000000${i % 9}`);
    }
    h.clock.now += 3000;
    expect((await queue(h, 'destination', { name: 'over' }, C2)).status).toBe('refused');
  });
});

describe('a merge and the age limit', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('never gone out: a merge on day 6 restarts the limit — still waiting on day 8, dropped with the "too long" line after day 13', async () => {
    const h = harness();
    h.current.delete(C1); // behind the whole time: nothing runs
    scripted(h, 'sharePlace', []);
    const start = h.clock.now;
    await queue(h, 'sharePlace', { placeId: 'p1' });
    h.clock.now = start + 6 * DAY;
    await queue(h, 'sharePlace', { placeId: 'p1', labels: { place: 'Home' } });
    expect(stored(h)).toHaveLength(1);
    h.clock.now = start + 8 * DAY;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    h.clock.now = start + 13 * DAY + 1;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.tooOld']);
  });

  it('…with no merge: dropped after day 7', async () => {
    const h = harness();
    h.current.delete(C1);
    const start = h.clock.now;
    await queue(h, 'sharePlace', { placeId: 'p1' });
    h.clock.now = start + 7 * DAY + 1;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.tooOld']);
  });

  // `scripted` declares no `seesOwnLanding`: a kind that can't look, so "may have gone out" (it was sent, unanswered).
  it('sent with no answer on day 1, merged on day 6: keeps its own limit — dropped after day 7 as "may have gone out", never sent after day 7', async () => {
    const h = harness();
    const sends: number[] = [];
    scripted(h, 'sharePlace', [async (ctx) => {
      await ctx.beforeRequest!();
      sends.push(h.clock.now);
      return { status: 'transient', sent: true };
    }, async (ctx) => {
      await ctx.beforeRequest!();
      sends.push(h.clock.now);
      return { status: 'done' };
    }]);
    const start = h.clock.now;
    await queue(h, 'sharePlace', { placeId: 'p1' });
    h.clock.now = start + DAY;
    await h.engine.runAll();
    expect(sends).toHaveLength(1);
    h.current.delete(C1);
    h.clock.now = start + 6 * DAY;
    await queue(h, 'sharePlace', { placeId: 'p1', labels: { place: 'Home' } });
    const [c] = await h.engine.load(ACCOUNT);
    expect(c.expiresAt).toBe(start + AGE_LIMIT_MS.sharePlace);
    h.clock.now = start + 7 * DAY + 1;
    h.current.add(C1);
    await h.engine.runAll();
    expect(sends).toHaveLength(1);
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.tooOldMayHaveGone']);
  });

  /** A kind kept past its limit for its look; its look can't answer until `readable`; `ran` records what went out. */
  const keptForLook = (h: Harness, kind: PendingKind, ran: PendingChange[], readable: { now: boolean }) =>
    h.handlers.set(kind, {
      seesOwnLanding: true,
      recheck: async () => {
        if (!readable.now) throw new Error('the list could not be read');
        return { status: 'run' };
      },
      run: async (c, ctx) => {
        ran.push(c);
        ctx.result = { status: 'done' };
      },
    });

  it('a tap on a change past its limit that may have gone out (kept for its look): a new change, a new id, carrying both taps\' fields and what this tap saw; the old one gone with no line', async () => {
    const h = harness();
    const ran: PendingChange[] = [];
    const readable = { now: false };
    keptForLook(h, 'editPlace', ran, readable);
    h.current.delete(C1);
    const start = h.clock.now;
    const first = await h.engine.queue({ circleId: C1, kind: 'editPlace', inputs: { placeId: 'p1', fields: { name: 'Gym' } }, seen: { name: 'Gm', color: 'red' }, sent: true });
    const firstId = first.status === 'queued' ? first.change.id : '';
    h.clock.now = start + AGE_LIMIT_MS.editPlace;
    await h.engine.runAll(); // past its limit: it can't look, so it is kept
    expect(stored(h)).toHaveLength(1);
    h.clock.now += 60_000;
    const second = await h.engine.queue({ circleId: C1, kind: 'editPlace', inputs: { placeId: 'p1', fields: { color: 'blue' } }, seen: { name: 'Gym', color: 'red' } });
    expect(second.status).toBe('queued');
    expect(stored(h)).toHaveLength(1);
    const [c] = await h.engine.load(ACCOUNT);
    expect(c.id).not.toBe(firstId);
    expect(c.inputs.fields).toEqual({ name: 'Gym', color: 'blue' });
    expect(c.seen).toEqual({ name: 'Gym', color: 'red' });
    expect(c.expiresAt).toBe(h.clock.now + AGE_LIMIT_MS.editPlace);
    expect(c.marks).toEqual({});
    expect(await noticeKeys(h)).toEqual([]);
    // Caught up: the new change goes out, once, with both taps' fields.
    readable.now = true;
    h.current.add(C1);
    await h.engine.runAll();
    expect(ran.map((r) => [r.id, r.inputs.fields])).toEqual([[c.id, { name: 'Gym', color: 'blue' }]]);
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual([]);
  });

  it('…a place share re-tapped past its limit: the same; the new tap\'s share goes out when caught up', async () => {
    const h = harness();
    const ran: PendingChange[] = [];
    const readable = { now: false };
    keptForLook(h, 'sharePlace', ran, readable);
    h.current.delete(C1);
    const first = await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1' }, sent: true });
    const old = first.status === 'queued' ? first.change : undefined;
    h.clock.now = old!.expiresAt;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1', labels: { place: 'Gym' } } });
    const [c] = await h.engine.load(ACCOUNT);
    expect(c.id).not.toBe(old!.id);
    expect(c.inputs).toEqual({ placeId: 'p1', labels: { place: 'Gym' } });
    expect(stored(h)).toHaveLength(1);
    expect(await noticeKeys(h)).toEqual([]);
    readable.now = true;
    h.current.add(C1);
    await h.engine.runAll();
    expect(ran.map((r) => r.id)).toEqual([c.id]);
    expect(stored(h)).toHaveLength(0);
  });

  it('before its limit, a maybe-sent change is still merged into (the same id, its own limit); never sent and past it, merged into with its limit restarted, as before', async () => {
    const h = harness();
    h.current.delete(C1);
    scripted(h, 'sharePlace', []);
    const a = await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1' }, sent: true });
    const aChange = a.status === 'queued' ? a.change : undefined;
    h.clock.now = aChange!.expiresAt - 1;
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1', labels: { place: 'Gym' } } });
    let [c] = await h.engine.load(ACCOUNT);
    expect([c.id, c.expiresAt]).toEqual([aChange!.id, aChange!.expiresAt]);
    const b = await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p2' } });
    const bChange = b.status === 'queued' ? b.change : undefined;
    h.clock.now = bChange!.expiresAt + 1000;
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p2', labels: { place: 'Pool' } } });
    [c] = (await h.engine.load(ACCOUNT)).filter((x) => x.inputs.placeId === 'p2');
    expect([c.id, c.expiresAt]).toEqual([bChange!.id, h.clock.now + AGE_LIMIT_MS.sharePlace]);
  });

  it('an invitation, promotion or let-in past its limit is left to end as it does: the tap is a change of its own', async () => {
    const h = harness();
    h.current.delete(C1);
    scripted(h, 'invite', []);
    const first = await h.engine.queue({ circleId: C1, kind: 'invite', inputs: { email: 'ana@example.com' }, sent: true });
    const old = first.status === 'queued' ? first.change : undefined;
    h.clock.now = old!.expiresAt + 1000;
    const second = await h.engine.queue({ circleId: C1, kind: 'invite', inputs: { email: 'ana@example.com' } });
    expect(second.status).toBe('queued');
    const ids = (await h.engine.load(ACCOUNT)).map((x) => x.id);
    expect(ids).toHaveLength(2);
    expect(ids).toContain(old!.id);
  });

  it('found running after a restart: may have gone out — a merge keeps its limit', async () => {
    const h = harness();
    scripted(h, 'sharePlace', [{ status: 'behind' }]);
    const start = h.clock.now;
    await queue(h, 'sharePlace', { placeId: 'p1' });
    // The page closed mid-run: the record is left 'running', with no mark.
    const [rec] = stored(h);
    h.storage.changes.set(rec.key, { ...rec, state: 'running' });
    await h.engine.runAll();
    expect((await h.engine.load(ACCOUNT))[0].marks.sent).toBe(true);
    h.current.delete(C1);
    h.clock.now = start + 6 * DAY;
    await queue(h, 'sharePlace', { placeId: 'p1', labels: { place: 'Home' } });
    expect((await h.engine.load(ACCOUNT))[0].expiresAt).toBe(start + AGE_LIMIT_MS.sharePlace);
  });

  it('a signing kind with a saved statement id keeps its limit too', async () => {
    const h = harness();
    const signed: string[] = [];
    scripted(h, 'invite', [signingRun(h, signed, 'transient')]);
    const start = h.clock.now;
    await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    h.current.delete(C1);
    h.clock.now = start + 6 * DAY;
    await queue(h, 'invite', { email: 'a@example.com', labels: { email: 'a@example.com' } });
    expect((await h.engine.load(ACCOUNT))[0].expiresAt).toBe(start + AGE_LIMIT_MS.invite);
  });
});

describe('"may have gone out" is sealed before a request leaves, and fails closed', () => {
  it('its write failing sends nothing', async () => {
    const h = harness();
    const sends: number[] = [];
    scripted(h, 'destination', [async (ctx) => {
      await ctx.beforeRequest!();
      sends.push(1);
      return { status: 'done' };
    }]);
    await queue(h, 'destination', { name: 'Gym' });
    const real = h.storage.update.bind(h.storage);
    let calls = 0;
    h.storage.update = async (account, id, fn) => {
      calls++;
      // The mark-running write goes through; the "may have gone out" one fails.
      if (calls === 2) throw new Error('QuotaExceededError');
      return real(account, id, fn);
    };
    await h.engine.runAll();
    expect(sends).toEqual([]);
    h.storage.update = real;
    const [c] = await h.engine.load(ACCOUNT);
    expect(c.state).toBe('waiting');
    expect(c.marks.sent).toBeUndefined();
  });

  it('the mark is sealed: the stored record shows it nowhere in the clear', async () => {
    const h = harness();
    scripted(h, 'destination', [async (ctx) => {
      await ctx.beforeRequest!();
      return { status: 'transient', sent: true };
    }]);
    await queue(h, 'destination', { name: 'Gym' });
    const sentAt = h.clock.now;
    await h.engine.runAll();
    const [rec] = stored(h);
    expect(JSON.stringify(rec)).not.toContain('"sent":true');
    expect(JSON.stringify(rec)).not.toContain('sentAt');
    // With the time its request last left, for the window it may still land in.
    expect((await h.engine.load(ACCOUNT))[0].marks).toEqual({ sent: true, sentAt });
  });

  it('refused outright (couldNotRun): it waits, ends the pass, and takes back only the mark it set itself', async () => {
    const h = harness();
    const ran: string[] = [];
    scripted(h, 'sharePlace', [async (ctx) => {
      await ctx.beforeRequest!();
      ran.push('share');
      return { status: 'couldNotRun', httpStatus: 404 };
    }]);
    scripted(h, 'destination', [{ status: 'done' }]);
    await queue(h, 'sharePlace', { placeId: 'p1' });
    h.clock.now += 3000;
    await queue(h, 'destination', { name: 'later' });
    await h.engine.runAll();
    expect(ran).toEqual(['share']);
    const all = await h.engine.load(ACCOUNT);
    expect(all.map((c) => [c.kind, c.state])).toEqual([['sharePlace', 'waiting'], ['destination', 'waiting']]);
    expect(all[0].marks.sent).toBe(false);
    expect(all[0].nextAttemptAt).toBeGreaterThan(h.clock.now);
    expect(await noticeKeys(h)).toEqual([]);
  });

  it('…but a mark an earlier lost answer set stays', async () => {
    const h = harness();
    scripted(h, 'sharePlace', [
      async (ctx) => {
        await ctx.beforeRequest!();
        return { status: 'transient', sent: true };
      },
      async (ctx) => {
        await ctx.beforeRequest!();
        return { status: 'couldNotRun', httpStatus: 403 };
      },
    ]);
    await queue(h, 'sharePlace', { placeId: 'p1' });
    await h.engine.runAll();
    h.clock.now += 3_600_000;
    await h.engine.runAll();
    expect((await h.engine.load(ACCOUNT))[0].marks.sent).toBe(true);
  });
});

describe('a maybe-sent change is not judged absent while a request of it may still land', () => {
  const NOT_DONE = { key: 'pending.notDone' };
  /** A kind whose re-check drops it as not done, or finds it done, as `state.found` says. */
  const dropsOnAbsence = (h: Harness, kind: PendingKind, state: { found: boolean }, script: Parameters<typeof scripted>[2] = []) =>
    scripted(h, kind, script, () => (state.found ? { status: 'alreadyDone' } : { status: 'drop', line: NOT_DONE }));

  it('kept marked sent: absent inside the window, it waits with no line; absent after it, dropped with its line', async () => {
    const h = harness();
    const state = { found: false };
    dropsOnAbsence(h, 'sharePlace', state);
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1' }, sent: true });
    const keptAt = h.clock.now;
    expect((await h.engine.load(ACCOUNT))[0].marks).toEqual({ sent: true, sentAt: keptAt });
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    expect(stored(h)[0].state).toBe('waiting');
    expect(stored(h)[0].nextAttemptAt).toBe(keptAt + LOOK_AFTER_SEND_MS);
    expect(await noticeKeys(h)).toEqual([]);
    // A moment before the window ends: still waiting, still no line.
    h.clock.now = keptAt + LOOK_AFTER_SEND_MS - 1;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    expect(await noticeKeys(h)).toEqual([]);
    // At its end, still absent: dropped, with its line.
    h.clock.now = keptAt + LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.notDone']);
  });

  it('…found done inside the window: done at once, with no wait and no line', async () => {
    const h = harness();
    const state = { found: true };
    dropsOnAbsence(h, 'sharePlace', state);
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1' }, sent: true });
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual([]);
  });

  it('…landing late, inside the window: done, never "not done"', async () => {
    const h = harness();
    const state = { found: false };
    dropsOnAbsence(h, 'sharePlace', state);
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1' }, sent: true });
    const keptAt = h.clock.now;
    await h.engine.runAll();
    state.found = true;
    h.clock.now = keptAt + LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual([]);
  });

  it('any unsigned kind: the window runs from its LAST send, here a run long after it was kept', async () => {
    const h = harness();
    const state = { found: false };
    let drop = false;
    scripted(
      h,
      'destination',
      [async (ctx) => { await ctx.beforeRequest!(); return { status: 'transient', sent: true }; }],
      () => (drop ? (state.found ? { status: 'alreadyDone' } : { status: 'drop', line: NOT_DONE }) : { status: 'run' }),
    );
    await queue(h, 'destination', { name: 'Gym' });
    h.clock.now += 10 * 60_000;
    const sentAt = h.clock.now;
    await h.engine.runAll();
    expect((await h.engine.load(ACCOUNT))[0].marks).toEqual({ sent: true, sentAt });
    // Its re-check would now drop it: at its 30 s backoff the request may still land, so it waits.
    drop = true;
    h.clock.now = sentAt + 30_000;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    expect(stored(h)[0].nextAttemptAt).toBe(sentAt + LOOK_AFTER_SEND_MS);
    expect(await noticeKeys(h)).toEqual([]);
    h.clock.now = sentAt + LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.notDone']);
  });

  it('a resend moves the window: it runs from the newest send, not the first', async () => {
    const h = harness();
    let drop = false;
    const lost = async (ctx: RunContext): Promise<LiveResult> => {
      await ctx.beforeRequest!();
      return { status: 'transient', sent: true };
    };
    scripted(h, 'destination', [lost, lost], () => (drop ? { status: 'drop', line: NOT_DONE } : { status: 'run' }));
    await queue(h, 'destination', { name: 'Gym' });
    await h.engine.runAll();
    h.clock.now += 10 * 60_000;
    const resentAt = h.clock.now;
    await h.engine.runAll();
    expect((await h.engine.load(ACCOUNT))[0].marks.sentAt).toBe(resentAt);
    // Due again at its backoff (a minute: its second attempt), the re-check would drop it: it waits from the resend.
    drop = true;
    h.clock.now = stored(h)[0].nextAttemptAt;
    expect(h.clock.now - resentAt).toBeLessThan(LOOK_AFTER_SEND_MS);
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    expect(stored(h)[0].nextAttemptAt).toBe(resentAt + LOOK_AFTER_SEND_MS);
    expect(await noticeKeys(h)).toEqual([]);
  });

  it('a merge that keeps it marked sent moves the window to now', async () => {
    const h = harness();
    dropsOnAbsence(h, 'sharePlace', { found: false });
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1' }, sent: true });
    const first = h.clock.now;
    h.clock.now += 90_000;
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1' }, sent: true });
    expect(await h.engine.load(ACCOUNT)).toHaveLength(1);
    expect((await h.engine.load(ACCOUNT))[0].marks.sentAt).toBe(first + 90_000);
  });

  it('a change that never went out is dropped at once, as before', async () => {
    const h = harness();
    dropsOnAbsence(h, 'sharePlace', { found: false });
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1' } });
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.notDone']);
  });
});

describe('at its age limit, a change that may have gone out is looked at, never told "wasn\'t done" without it', () => {
  const NOT_DONE = { key: 'pending.notDone' };
  const DELETED = { key: 'pending.deletedPlace' };
  /** An unsigned kind that sees its own landing; `state` is what its re-check finds, `ran` counts sends. */
  const looking = (h: Harness, kind: PendingKind, state: { found: boolean | 'deleted' | 'unreadable' }, ran: { n: number }) => {
    h.handlers.set(kind, {
      seesOwnLanding: true,
      recheck: async () => {
        if (state.found === 'unreadable') throw new Error('the list could not be read');
        if (state.found === 'deleted') return { status: 'drop', line: DELETED };
        return state.found ? { status: 'alreadyDone' } : { status: 'drop', line: NOT_DONE };
      },
      run: async (_c, ctx) => {
        ran.n++;
        ctx.result = { status: 'done' };
      },
    });
  };
  /** Kept as maybe sent, then the clock past its age limit (and so past its window). */
  const keptThenTooOld = async (h: Harness, kind: PendingKind, extraMs = 0) => {
    await h.engine.queue({ circleId: C1, kind, inputs: { placeId: 'p1' }, sent: true });
    const [c] = await h.engine.load(ACCOUNT);
    h.clock.now = c.expiresAt + extraMs;
    return c;
  };

  it('found done: done, with no line, and never sent', async () => {
    const h = harness();
    const ran = { n: 0 };
    looking(h, 'sharePlace', { found: true }, ran);
    await keptThenTooOld(h, 'sharePlace');
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual([]);
    expect(ran.n).toBe(0);
  });

  it('not there, its window long gone: "took too long", and never sent', async () => {
    const h = harness();
    const ran = { n: 0 };
    looking(h, 'sharePlace', { found: false }, ran);
    await keptThenTooOld(h, 'sharePlace');
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.tooOld']);
    expect(ran.n).toBe(0);
  });

  it('…with its own reason when the re-check has one (deleted)', async () => {
    const h = harness();
    looking(h, 'sharePlace', { found: 'deleted' }, { n: 0 });
    await keptThenTooOld(h, 'sharePlace');
    await h.engine.runAll();
    expect(await noticeKeys(h)).toEqual(['pending.deletedPlace']);
  });

  it('not there, but a request of it may still land (sent a minute before its limit): kept, no line, until the window ends', async () => {
    const h = harness();
    let sends = 0;
    let absentAfterSend = false;
    h.handlers.set('destination', {
      seesOwnLanding: true,
      recheck: async () => (absentAfterSend ? { status: 'drop', line: NOT_DONE } : { status: 'run' }),
      run: async (_c, ctx) => {
        await ctx.beforeRequest!();
        sends++;
        ctx.result = { status: 'transient', sent: true };
      },
    });
    await queue(h, 'destination', { name: 'Gym' });
    const [c] = await h.engine.load(ACCOUNT);
    // Its one send, a minute before its age limit; the answer is lost.
    h.clock.now = c.expiresAt - 60_000;
    const sentAt = h.clock.now;
    await h.engine.runAll();
    expect(sends).toBe(1);
    absentAfterSend = true;
    h.clock.now = c.expiresAt;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    expect(stored(h)[0].nextAttemptAt).toBe(sentAt + LOOK_AFTER_SEND_MS);
    expect(await noticeKeys(h)).toEqual([]);
    h.clock.now = sentAt + LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.tooOld']);
    expect(sends).toBe(1);
  });

  it('it can\'t look now: kept, no line, looked at again later; found then, done', async () => {
    const h = harness();
    const state = { found: 'unreadable' as boolean | 'unreadable' };
    const ran = { n: 0 };
    looking(h, 'sharePlace', state, ran);
    const c = await keptThenTooOld(h, 'sharePlace');
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    expect(await noticeKeys(h)).toEqual([]);
    const next = stored(h)[0].nextAttemptAt;
    expect(next).toBeGreaterThan(h.clock.now);
    // Before then it isn't looked at again; at it, found.
    state.found = true;
    h.clock.now = next;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual([]);
    expect(ran.n).toBe(0);
    void c;
  });

  it('a kind that can\'t see its own landing, sent: "may have gone out" at once, never looked at or sent; one that never went out: "took too long"', async () => {
    const h = harness();
    const ran = { n: 0 };
    const looked = { n: 0 };
    for (const kind of ['destination', 'renew'] as const) {
      h.handlers.set(kind, { recheck: async () => { looked.n++; return { status: 'run' }; }, run: async (_c, ctx) => { ran.n++; ctx.result = { status: 'done' }; } });
    }
    looking(h, 'sharePlace', { found: true }, ran);
    await h.engine.queue({ circleId: C1, kind: 'destination', inputs: { name: 'Gym' }, sent: true });
    await h.engine.queue({ circleId: C1, kind: 'renew', inputs: { inviteId: 'i1' }, sent: true });
    await h.engine.queue({ circleId: C1, kind: 'destination', inputs: { name: 'Pool' } });
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p2' } });
    h.clock.now += 8 * 24 * 60 * 60 * 1000;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    const notices = await h.engine.notices(ACCOUNT);
    expect(notices.map((n) => [n.line.key, n.line.refs?.what?.key])).toEqual([
      ['pending.tooOldMayHaveGone', 'pending.what.destination'],
      ['pending.tooOldMayHaveGone', 'pending.what.renew'],
      ['pending.tooOld', 'pending.what.destination'],
      ['pending.tooOld', 'pending.what.sharePlace'],
    ]);
    expect(ran.n).toBe(0);
    expect(looked.n).toBe(0);
  });

  /** Kept past its limit because it can't look; the next look due (its backoff) at or after `at`. */
  const lookDueFrom = (h: Harness, at: number) => Math.max(at, stored(h)[0].nextAttemptAt);

  it('never kept forever: it can\'t look, kept with no line until `lookedForUntil` (as long again as its limit); still unanswered then: "may have gone out", never "wasn\'t done", never sent', async () => {
    const h = harness();
    const ran = { n: 0 };
    looking(h, 'editPlace', { found: 'unreadable' }, ran);
    const c = await keptThenTooOld(h, 'editPlace');
    const until = c.expiresAt + AGE_LIMIT_MS.editPlace;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    // A look every backoff, all along; none answers, and nothing ends it before the bound.
    h.clock.now = lookDueFrom(h, until - 60_000);
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    expect(await noticeKeys(h)).toEqual([]);
    h.clock.now = lookDueFrom(h, until);
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    const [n] = await h.engine.notices(ACCOUNT);
    expect(n.line.key).toBe('pending.tooOldMayHaveGone');
    expect(n.line.refs?.what).toEqual({ key: 'pending.what.editPlace', params: expect.any(Object) });
    expect(ran.n).toBe(0);
  });

  it('…an arrival\'s bound is its own: 2 hours past its 2-hour limit', async () => {
    const h = harness();
    looking(h, 'arrived', { found: 'unreadable' }, { n: 0 });
    const c = await keptThenTooOld(h, 'arrived');
    expect(AGE_LIMIT_MS.arrived).toBe(2 * 60 * 60 * 1000);
    await h.engine.runAll();
    h.clock.now = lookDueFrom(h, c.expiresAt + AGE_LIMIT_MS.arrived - 60_000);
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    h.clock.now = lookDueFrom(h, c.expiresAt + AGE_LIMIT_MS.arrived);
    await h.engine.runAll();
    expect(await noticeKeys(h)).toEqual(['pending.tooOldMayHaveGone']);
  });

  for (const [found, line] of [[true, []], [false, ['pending.tooOld']], ['deleted', ['pending.deletedPlace']]] as const) {
    it(`at its bound a look that answers still decides (${found === true ? 'found: done, no line' : found === false ? 'not there: "took too long"' : 'deleted: its own reason'})`, async () => {
      const h = harness();
      const state = { found: 'unreadable' as boolean | 'deleted' | 'unreadable' };
      looking(h, 'editPlace', state, { n: 0 });
      const c = await keptThenTooOld(h, 'editPlace');
      await h.engine.runAll();
      state.found = found;
      h.clock.now = lookDueFrom(h, c.expiresAt + AGE_LIMIT_MS.editPlace);
      await h.engine.runAll();
      expect(stored(h)).toHaveLength(0);
      expect(await noticeKeys(h)).toEqual(line);
    });
  }
});

describe('an invitation, promotion or let-in that can\'t be read is kept, inert, while its spares could count', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('a let-in: the "couldn\'t be read" line once; kept past its own expiry (admissions never expire); a restore that opens it settles it — its unheld id killed — and it goes, never run', async () => {
    const { keys, sealer } = taggedSealer();
    const h = harness(sealer);
    const signed: string[] = [];
    const calls = scripted(h, 'letIn', [signingRun(h, signed, 'transient')]);
    await queue(h, 'letIn', { userId: 'u1' });
    await h.engine.runAll(); // one admission sent, its answer lost
    expect(signed).toHaveLength(1);
    // A password reset without the old personal key: the record can't be read.
    keys.inUse = 'B';
    keys.held = new Set(['B']);
    expect(await h.engine.load(ACCOUNT)).toEqual([]);
    expect(await noticeKeys(h)).toEqual(['pending.unreadable']);
    expect(stored(h).map((r) => r.state)).toEqual(['unreadable']);
    await h.engine.load(ACCOUNT);
    expect((await h.engine.notices(ACCOUNT)).length).toBe(1); // shown once
    h.clock.now += 1000 * DAY;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    expect(await noticeKeys(h)).toEqual([]); // the old one aged out; no new one
    // A restore brings the old key back.
    keys.held.add('A');
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(h.settled.at(-1)).toEqual({ change: expect.any(String), held: null, dead: signed });
    expect(await noticeKeys(h)).toEqual([]);
  });

  it('…and if the look can\'t run when it opens, it is parked, sealed under the key in use, and settled later', async () => {
    const { keys, sealer } = taggedSealer();
    const h = harness(sealer);
    const signed: string[] = [];
    scripted(h, 'letIn', [signingRun(h, signed, 'transient')]);
    await queue(h, 'letIn', { userId: 'u1' });
    await h.engine.runAll();
    keys.inUse = 'B';
    keys.held = new Set(['B']);
    await h.engine.load(ACCOUNT);
    keys.held.add('A');
    h.clock.now += LOOK_AFTER_SEND_MS;
    h.lookFails.next = 1;
    await h.engine.runAll();
    expect(stored(h).map((r) => r.state)).toEqual(['settling']);
    expect(stored(h).every((r) => [r.inputs, r.seen, r.signed, r.marks].every((f) => f.nonce === 'B'))).toBe(true);
    keys.held.delete('A'); // a reload: the restored key needn't be here any more
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(h.settled.at(-1)).toEqual({ change: expect.any(String), held: null, dead: signed });
  });

  it('a promotion too is kept with no end', async () => {
    const { keys, sealer } = taggedSealer();
    const h = harness(sealer);
    const signed: string[] = [];
    scripted(h, 'promote', [signingRun(h, signed, 'transient')]);
    await queue(h, 'promote', { userId: 'u1' });
    await h.engine.runAll();
    keys.inUse = 'B';
    keys.held = new Set(['B']);
    await h.engine.load(ACCOUNT);
    h.clock.now += 5000 * DAY;
    await h.engine.load(ACCOUNT);
    expect(stored(h).map((r) => r.state)).toEqual(['unreadable']);
  });

  it('an invitation: kept until its expiresAt + 8 days (a spare invitation lives 7, and a day of skew), then deleted', async () => {
    const { keys, sealer } = taggedSealer();
    const h = harness(sealer);
    const signed: string[] = [];
    scripted(h, 'invite', [signingRun(h, signed, 'transient')]);
    await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    keys.inUse = 'B';
    keys.held = new Set(['B']);
    await h.engine.load(ACCOUNT);
    const [rec] = stored(h);
    h.clock.now = rec.expiresAt + UNREADABLE_INVITE_KEPT_MS - 1;
    await h.engine.load(ACCOUNT);
    expect(stored(h)).toHaveLength(1);
    h.clock.now = rec.expiresAt + UNREADABLE_INVITE_KEPT_MS;
    await h.engine.load(ACCOUNT);
    expect(stored(h)).toHaveLength(0);
    expect(UNREADABLE_INVITE_KEPT_MS).toBe(8 * DAY);
  });

  it('any other kind holds no statement: deleted at once, with the "couldn\'t be read" line', async () => {
    const { keys, sealer } = taggedSealer();
    const h = harness(sealer);
    await queue(h, 'destination', { name: 'Gym' });
    keys.inUse = 'B';
    keys.held = new Set(['B']);
    expect(await h.engine.load(ACCOUNT)).toEqual([]);
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.unreadable']);
  });
});

describe('a record sealed under a personal key since retired', () => {
  it('is sealed again under the key in use while the old one is still held, and opens after it is gone', async () => {
    const keys = { inUse: 'A', held: new Set(['A']) };
    const tagged: Sealer = {
      seal(domain, bind, plaintext) {
        return { nonce: keys.inUse, ciphertext: Buffer.from(JSON.stringify({ ad: [domain, bind.account, bind.id, bind.extra], p: plaintext }), 'utf8').toString('base64') };
      },
      open(domain, bind, sealed) {
        if (!keys.held.has(sealed.nonce)) return null;
        const o = JSON.parse(Buffer.from(sealed.ciphertext, 'base64').toString('utf8'));
        return JSON.stringify(o.ad) === JSON.stringify([domain, bind.account, bind.id, bind.extra]) ? o.p : null;
      },
      openInUse(domain, bind, sealed) {
        return sealed.nonce === keys.inUse ? this.open(domain, bind, sealed) : null;
      },
    };
    const h = harness();
    const engine = new PendingEngine({
      storage: h.storage, sealer: tagged, now: () => h.clock.now, account: () => ACCOUNT, keysReady: () => true,
      holdsCurrent: () => false, signingReady: () => false, circleState: () => 'member', handler: () => undefined,
      look: async () => ({ ok: false }), settle: () => true, changed: () => undefined,
    });
    await engine.queue({ circleId: C1, kind: 'destination', inputs: { name: 'Gym' } });
    // An adoption: the account moved to key B; A is retired, held for this page load only.
    keys.inUse = 'B';
    keys.held.add('B');
    expect(await engine.load(ACCOUNT)).toHaveLength(1);
    expect(stored(h).every((r) => [r.inputs, r.seen, r.signed, r.marks].every((f) => f.nonce === 'B'))).toBe(true);
    keys.held.delete('A'); // a reload: the retired key is gone
    const [c] = await engine.load(ACCOUNT);
    expect(c.inputs).toEqual({ name: 'Gym' });
    expect(await noticeKeys(h)).toEqual([]);
  });
});

describe('running', () => {
  it('runs nothing while behind; once current, runs through the live function once', async () => {
    const h = harness();
    const calls = scripted(h, 'destination', [{ status: 'done' }]);
    h.current.delete(C1);
    await queue(h, 'destination', { name: 'a' });
    await h.engine.runAll();
    expect(calls).toHaveLength(0);
    expect(stored(h)).toHaveLength(1);
    h.current.add(C1);
    await h.engine.runAll();
    await h.engine.runAll();
    expect(calls).toHaveLength(1);
    expect(stored(h)).toHaveLength(0);
  });

  it('the request id is the change id, and stays the same across runs (crash included)', async () => {
    const h = harness();
    const calls = scripted(h, 'destination', [{ status: 'transient', sent: true }, { status: 'done' }]);
    const q = await queue(h, 'destination', { name: 'a' });
    await h.engine.runAll();
    h.clock.now += AGE_LIMIT_MS.destination / 2;
    await h.engine.runAll();
    expect(calls.map((c) => c.requestId)).toEqual([q.status === 'queued' ? q.change.id : '', q.status === 'queued' ? q.change.id : '']);
  });

  it('a live "behind" puts it back to waiting and ends the pass; it is not lost', async () => {
    const h = harness();
    const calls = scripted(h, 'destination', [{ status: 'behind' }, { status: 'done' }]);
    await queue(h, 'destination', { name: 'a' });
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    expect(stored(h)[0].state).toBe('waiting');
    await h.engine.runAll();
    expect(calls).toHaveLength(2);
    expect(stored(h)).toHaveLength(0);
  });

  it('order: A, B, C in one circle; B transient → C does not run before B', async () => {
    const h = harness();
    const ran: string[] = [];
    let bFails = true;
    h.handlers.set('destination', {
      recheck: async () => ({ status: 'run' }),
      run: async (c, ctx) => {
        ran.push(String(c.inputs.name));
        ctx.result = c.inputs.name === 'B' && bFails ? { status: 'transient', sent: true } : { status: 'done' };
      },
    });
    for (const name of ['A', 'B', 'C']) {
      h.clock.now += 3000;
      await queue(h, 'destination', { name });
    }
    await h.engine.runAll();
    expect(ran).toEqual(['A', 'B']);
    await h.engine.runAll(); // B is in backoff: nothing overtakes it
    expect(ran).toEqual(['A', 'B']);
    bFails = false;
    h.clock.now += 31_000;
    await h.engine.runAll();
    expect(ran).toEqual(['A', 'B', 'B', 'C']);
  });

  it('backs off 30 s, then 1, 2, 4… minutes', async () => {
    const h = harness();
    scripted(h, 'destination', Array.from({ length: 5 }, () => ({ status: 'transient', sent: true }) as LiveResult));
    await queue(h, 'destination', { name: 'a' });
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      await h.engine.runAll();
      const next = stored(h)[0].nextAttemptAt - h.clock.now;
      waits.push(next);
      h.clock.now += next;
    }
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000]);
  });

  it('a permanent refusal drops that one with its line and the next runs', async () => {
    const h = harness();
    const ran: string[] = [];
    h.handlers.set('destination', {
      recheck: async () => ({ status: 'run' }),
      run: async (c, ctx) => {
        ran.push(String(c.inputs.name));
        ctx.result = c.inputs.name === 'A' ? { status: 'permanent', code: 'x' } : { status: 'done' };
      },
      refusalLine: (c) => ({ key: 'pending.deletedDestination', refs: { what: { key: 'pending.what.destination' } } }),
    });
    await queue(h, 'destination', { name: 'A' });
    h.clock.now += 3000;
    await queue(h, 'destination', { name: 'B' });
    await h.engine.runAll();
    expect(ran).toEqual(['A', 'B']);
    expect(await noticeKeys(h)).toEqual(['pending.deletedDestination']);
  });

  it('too old: dropped with its line and never sent — even while the circle stays behind', async () => {
    const h = harness();
    const calls = scripted(h, 'arrived', [{ status: 'done' }]);
    h.current.delete(C1);
    await queue(h, 'arrived', { destinationId: 'd1' });
    h.clock.now += AGE_LIMIT_MS.arrived + 1;
    await h.engine.runAll();
    expect(calls).toHaveLength(0);
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.tooOld']);
  });

  it('never runs for another account', async () => {
    const h = harness();
    const calls = scripted(h, 'destination', [{ status: 'done' }]);
    await queue(h, 'destination', { name: 'a' });
    h.account.id = OTHER;
    await h.engine.runAll();
    expect(calls).toHaveLength(0);
    h.account.id = ACCOUNT;
    await h.engine.runAll();
    expect(calls).toHaveLength(1);
  });

  it('stops at once when the account changes mid-pass', async () => {
    const h = harness();
    const ran: string[] = [];
    h.handlers.set('destination', {
      recheck: async () => ({ status: 'run' }),
      run: async (c, ctx) => {
        ran.push(String(c.inputs.name));
        // Signed out, and someone else signed in, while this one was going out.
        h.account.id = OTHER;
        ctx.result = { status: 'done' };
      },
    });
    await queue(h, 'destination', { name: 'A' });
    h.clock.now += 3000;
    await queue(h, 'destination', { name: 'B' });
    h.clock.now += 3000;
    await queue(h, 'arrived', { name: 'C' }, C2);
    // C (2 hours) is past its age by now, A and B (a day) are not.
    h.clock.now += AGE_LIMIT_MS.arrived + 1;
    await h.engine.runAll();
    expect(ran).toEqual(['A']);
    // Nothing more of this account is touched while another one is signed in.
    expect(stored(h).map((c) => c.kind).sort()).toEqual(['arrived', 'destination']);
  });

  it('crash: a change left running is re-checked and sent again with the same request id', async () => {
    const h = harness();
    const calls = scripted(h, 'destination', [{ status: 'done' }]);
    const q = await queue(h, 'destination', { name: 'a' });
    const [s] = stored(h);
    h.storage.changes.set(s.key, { ...s, state: 'running', attemptId: 'dead-tab', attempts: 1 });
    await h.engine.runAll();
    expect(calls.map((c) => c.requestId)).toEqual([q.status === 'queued' ? q.change.id : '']);
    expect(stored(h)).toHaveLength(0);
  });

  it('the circle is gone: dropped with the "circle is gone" line', async () => {
    const h = harness();
    scripted(h, 'destination', [{ status: 'done' }]);
    await queue(h, 'destination', { name: 'a' });
    h.gone.add(C1);
    await h.engine.runAll();
    expect(await noticeKeys(h)).toEqual(['pending.circleGone']);
  });

  it('the re-check drops, or finds it already done, with its line', async () => {
    const h = harness();
    let next: Recheck = { status: 'drop', line: { key: 'pending.memberLeft' } };
    const calls = scripted(h, 'batteryAlert', [], () => next);
    await queue(h, 'batteryAlert', { memberId: 'm' });
    await h.engine.runAll();
    next = { status: 'alreadyDone', line: { key: 'pending.alreadyShared' } };
    h.clock.now += 3000;
    await queue(h, 'batteryAlert', { memberId: 'n' });
    await h.engine.runAll();
    expect(calls).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.memberLeft', 'pending.alreadyShared']);
  });
});

describe('the person taps again', () => {
  it('waits for the person without holding up the next change; the answer lets it run, "no" drops it silently', async () => {
    const h = harness();
    let ask = true;
    const ran: string[] = [];
    h.handlers.set('letIn', {
      recheck: async () => (ask ? { status: 'needsPerson', needs: 'question' } : { status: 'run' }),
      run: async (c, ctx) => {
        ran.push(String(c.inputs.userId));
        await ctx.beforeSend!({ id: nextStatementId() });
        ctx.result = { status: 'done', heldId: `aaaaaaaa-bbbb-4ccc-8ddd-${String(uuidCounter).padStart(12, '0')}` };
      },
    });
    scripted(h, 'destination', [{ status: 'done' }, { status: 'done' }]);
    const a = await queue(h, 'letIn', { userId: 'u1' });
    h.clock.now += 3000;
    await queue(h, 'destination', { name: 'later' });
    await h.engine.runAll();
    expect(stored(h).map((s) => s.state)).toEqual(['needsPerson']);
    // A change queued after it still goes while the question waits.
    h.clock.now += 3000;
    await queue(h, 'destination', { name: 'later still' });
    await h.engine.runAll();
    expect(stored(h).map((s) => s.state)).toEqual(['needsPerson']);
    ask = false;
    await h.engine.answer(a.status === 'queued' ? a.change.id : '', { seen: { sharingKeyHex: 'bb' } });
    await h.engine.runAll();
    expect(ran).toEqual(['u1']);
    expect(stored(h)).toHaveLength(0);

    ask = true;
    const b = await queue(h, 'letIn', { userId: 'u2' });
    await h.engine.runAll();
    await h.engine.answer(b.status === 'queued' ? b.change.id : '', 'no');
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual([]);
  });

  it('"Waiting for your password" waits — nothing runs — until the real signing key is here, then it runs', async () => {
    const h = harness();
    const calls = scripted(h, 'invite', [{ status: 'needsPerson', needs: 'password' }, { status: 'done' }]);
    await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    expect((await h.engine.load(ACCOUNT))[0]).toMatchObject({ state: 'needsPerson', needs: 'password' });
    await h.engine.runAll();
    expect(calls).toHaveLength(1);
    h.signing.ready = true;
    await h.engine.runAll();
    expect(calls).toHaveLength(2);
    expect(stored(h)).toHaveLength(0);
  });

  it('a question does not run again when the signing key comes back: only its answer lets it go', async () => {
    const h = harness();
    let rechecks = 0;
    const calls = scripted(h, 'letIn', [{ status: 'needsPerson', needs: 'question', seen: { question: { userId: 'u1', sharingKeyHex: 'b1' } } }], () => {
      rechecks++;
      return { status: 'run' };
    });
    await queue(h, 'letIn', { userId: 'u1' });
    await h.engine.runAll();
    h.signing.ready = true;
    await h.engine.runAll();
    expect(calls).toHaveLength(1);
    expect(rechecks).toBe(1);
    expect((await h.engine.load(ACCOUNT))[0]).toMatchObject({ state: 'needsPerson', needs: 'question' });
  });

  it('the question is sealed with the change, and an answer binds exactly what it showed', async () => {
    const h = harness();
    scripted(h, 'letIn', [{ status: 'needsPerson', needs: 'question', seen: { question: { userId: 'u1', sharingKeyHex: 'b1' } } }]);
    const q = await queue(h, 'letIn', { userId: 'u1' }, C1, { sharingKeyHex: 'a1' });
    const id = q.status === 'queued' ? q.change.id : '';
    await h.engine.runAll();
    const [c] = await h.engine.load(ACCOUNT);
    expect(c.seen).toEqual({ sharingKeyHex: 'a1', question: { userId: 'u1', sharingKeyHex: 'b1' } });
    // The raw record holds it sealed, not readable.
    expect(JSON.stringify(stored(h))).not.toContain('"b1"');
    const asked = await h.engine.answer(id, (x) => ({
      seen: { sharingKeyHex: (x.seen.question as { sharingKeyHex: string }).sharingKeyHex, asked: true, question: null },
    }));
    expect(asked?.seen).toMatchObject({ question: { sharingKeyHex: 'b1' } });
    const [after] = await h.engine.load(ACCOUNT);
    expect(after).toMatchObject({ state: 'waiting', seen: { sharingKeyHex: 'b1', asked: true, question: null } });
    // Nothing to answer any more: a second answer changes nothing.
    expect(await h.engine.answer(id, { seen: { sharingKeyHex: 'zz' } })).toBeNull();
  });

  it('"Waiting for your password" is kept across a merge', async () => {
    const h = harness();
    scripted(h, 'promote', [{ status: 'needsPerson', needs: 'password' }]);
    await queue(h, 'promote', { userId: 'u1' });
    await h.engine.runAll();
    h.clock.now += 3000;
    await queue(h, 'promote', { userId: 'u1' }, C1, { sharingKeyHex: 'cc' });
    const [c] = await h.engine.load(ACCOUNT);
    expect(c.state).toBe('needsPerson');
    expect(c.needs).toBe('password');
  });
});

describe('Cancel', () => {
  it('a change that never went out is removed at once, with no line', async () => {
    const h = harness();
    const q = await queue(h, 'destination', { name: 'a' });
    expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelled');
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual([]);
  });

  it('after a lost answer, any other kind is removed at once with the "may already have gone out" line, and never sent again', async () => {
    const h = harness();
    const calls = scripted(h, 'destination', [{ status: 'transient', sent: true }, { status: 'done' }]);
    const q = await queue(h, 'destination', { name: 'a' });
    await h.engine.runAll();
    expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelled');
    h.clock.now += 3_600_000;
    await h.engine.runAll();
    expect(calls).toHaveLength(1);
    expect(await noticeKeys(h)).toEqual(['pending.cancelledMayHaveGone']);
  });

  it('kept by a dialog as maybe sent (its own tries unanswered), never run here: removed at once with the "may already have gone out" line too', async () => {
    const h = harness();
    const calls = scripted(h, 'sharePlace', []);
    h.current.delete(C1);
    const q = await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1', labels: { place: 'Gym', circle: 'Family' } }, sent: true });
    const [c] = await h.engine.load(ACCOUNT);
    expect(c.marks.sent).toBe(true);
    expect(c.lastOutcome).toBeUndefined();
    expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelled');
    expect(stored(h)).toHaveLength(0);
    const [n] = await h.engine.notices(ACCOUNT);
    expect(n.line.key).toBe('pending.cancelledMayHaveGone');
    expect(n.line.refs?.what?.key).toBe('pending.whatLower.sharePlace');
    expect(calls).toHaveLength(0);
  });

  it('a change going out can\'t be cancelled', async () => {
    const h = harness();
    const q = await queue(h, 'destination', { name: 'a' });
    const [s] = stored(h);
    h.storage.changes.set(s.key, { ...s, state: 'running', attemptId: 'x' });
    expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('sending');
    expect(stored(h)).toHaveLength(1);
  });
});

describe('one live statement per change', () => {
  it('an invitation gets 5xx twice, then 2xx: exactly one id is alive here', async () => {
    const h = harness();
    const signed: string[] = [];
    scripted(h, 'invite', [signingRun(h, signed, 'transient'), signingRun(h, signed, 'transient'), signingRun(h, signed, 'done')]);
    await queue(h, 'invite', { email: 'ana@example.com' });
    for (let i = 0; i < 3; i++) {
      await h.engine.runAll();
      h.clock.now += 3_600_000;
    }
    expect(signed).toHaveLength(3);
    expect(h.settled).toEqual([{ change: expect.any(String), held: signed[2], dead: [signed[0], signed[1]] }]);
    expect(stored(h)).toHaveLength(0);
  });

  it('every id is saved before its request goes out', async () => {
    const h = harness();
    // A store whose writes land a moment later, as IndexedDB's do.
    h.storage.delayWrites = true;
    let seenBeforeSend: string[] = [];
    scripted(h, 'invite', [async (ctx) => {
      const id = nextStatementId();
      await ctx.beforeSend!({ id });
      seenBeforeSend = (await h.engine.load(ACCOUNT))[0].signed.map((s) => s.id);
      return { status: 'transient', sent: true };
    }]);
    await queue(h, 'invite', { email: 'ana@example.com' });
    await h.engine.runAll();
    expect(seenBeforeSend).toEqual(['aaaaaaaa-bbbb-4ccc-8ddd-000000000001']);
  });

  it('a lost answer the server did store: no second signature, done with that id', async () => {
    const h = harness();
    const signed: string[] = [];
    const calls = scripted(h, 'invite', [signingRun(h, signed, 'lost-but-stored'), signingRun(h, signed, 'done')]);
    await queue(h, 'invite', { email: 'ana@example.com' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(calls).toHaveLength(1);
    expect(signed).toHaveLength(1);
    expect(h.settled).toEqual([{ change: expect.any(String), held: signed[0], dead: [] }]);
  });

  it('a change kept as maybe sent is marked so, and no later keep of the same target takes the mark back (shareNotDone)', async () => {
    const h = harness();
    await h.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p1' }, sent: true });
    expect((await h.engine.load(ACCOUNT))[0].marks.sent).toBe(true);
    // An unmarked one, then the same target kept as maybe sent: one change, marked.
    const h2 = harness();
    await h2.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p2' } });
    await h2.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p2' }, sent: true });
    expect(await h2.engine.load(ACCOUNT)).toHaveLength(1);
    expect((await h2.engine.load(ACCOUNT))[0].marks.sent).toBe(true);
    // And a later, unmarked keep of it doesn't take the mark back.
    h2.clock.now += 60_000;
    await h2.engine.queue({ circleId: C1, kind: 'sharePlace', inputs: { placeId: 'p2' } });
    expect((await h2.engine.load(ACCOUNT))[0].marks.sent).toBe(true);
  });

  it('runs that end behind are not attempts: after six, a lost answer still looks at 2 minutes, not 32', async () => {
    const h = harness();
    const signed: string[] = [];
    const behind = Array.from({ length: 6 }, () => ({ status: 'behind' }) as LiveResult);
    const calls = scripted(h, 'invite', [...behind, signingRun(h, signed, 'lost-but-stored'), signingRun(h, signed, 'done')]);
    await queue(h, 'invite', { email: 'ana@example.com' });
    for (let i = 0; i < 6; i++) await h.engine.runAll();
    expect(calls).toHaveLength(6);
    expect(signed).toHaveLength(0);
    expect(stored(h)[0].attempts).toBe(0);
    // Caught up: it goes out, and the answer is lost.
    await h.engine.runAll();
    const sentAt = h.clock.now;
    expect(signed).toHaveLength(1);
    expect(stored(h)[0].attempts).toBe(1);
    // backoffMs(1), not backoffMs(7): 32 minutes.
    expect(stored(h)[0].nextAttemptAt - sentAt).toBe(30_000);
    // Too soon to look: it waits for the look, and signs nothing new.
    h.clock.now = stored(h)[0].nextAttemptAt;
    await h.engine.runAll();
    expect(h.lookCalls).toHaveLength(0);
    expect(stored(h)[0].nextAttemptAt).toBe(sentAt + LOOK_AFTER_SEND_MS);
    // At 2 minutes the look finds it stored: done, with the one signature.
    h.clock.now = sentAt + LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(h.lookCalls).toEqual([[signed[0]]]);
    expect(signed).toHaveLength(1);
    expect(calls).toHaveLength(7);
    expect(stored(h)).toHaveLength(0);
  });

  it('a behind run between real tries leaves their count as it was', async () => {
    const h = harness();
    scripted(h, 'destination', [{ status: 'transient', sent: true }, { status: 'behind' }, { status: 'transient', sent: true }] as LiveResult[]);
    await queue(h, 'destination', { name: 'a' });
    await h.engine.runAll();
    expect(stored(h)[0].attempts).toBe(1);
    h.clock.now = stored(h)[0].nextAttemptAt;
    await h.engine.runAll();
    expect(stored(h)[0].attempts).toBe(1);
    // The second real try backs off a minute, as the second.
    await h.engine.runAll();
    expect(stored(h)[0].attempts).toBe(2);
    expect(stored(h)[0].nextAttemptAt - h.clock.now).toBe(60_000);
  });

  it('lagging lists do not matter: the look (primary) finds the stored one before the re-check runs', async () => {
    const h = harness();
    const signed: string[] = [];
    // The re-check reads the (lagging) lists, which don't show it: it would say "run".
    const calls = scripted(h, 'invite', [signingRun(h, signed, 'lost-but-stored'), signingRun(h, signed, 'done')], () => ({ status: 'run' }));
    await queue(h, 'invite', { email: 'ana@example.com' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(calls).toHaveLength(1);
    expect(h.settled[0].dead).toEqual([]);
  });

  it('the look can\'t run: nothing is signed again and nothing is killed; the change waits', async () => {
    const h = harness();
    const signed: string[] = [];
    const calls = scripted(h, 'invite', [signingRun(h, signed, 'transient'), signingRun(h, signed, 'done')]);
    await queue(h, 'invite', { email: 'ana@example.com' });
    await h.engine.runAll();
    h.lookFails.next = 1;
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(calls).toHaveLength(1);
    expect(h.settled).toEqual([]);
    expect(stored(h)[0].state).toBe('waiting');
  });

  it('dropped while the look can\'t run: settling, nothing killed; the next look settles it with its line', async () => {
    const h = harness();
    const signed: string[] = [];
    scripted(h, 'invite', [signingRun(h, signed, 'transient')]);
    await queue(h, 'invite', { email: 'ana@example.com', labels: { email: 'ana@example.com' } });
    await h.engine.runAll();
    h.clock.now += AGE_LIMIT_MS.invite + 1;
    h.lookFails.next = 1;
    await h.engine.runAll();
    expect(stored(h)[0].state).toBe('settling');
    expect(h.settled).toEqual([]);
    expect((await h.engine.load(ACCOUNT))[0].signed.map((s) => s.id)).toEqual(signed);
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(h.settled).toEqual([{ change: expect.any(String), held: null, dead: signed }]);
    expect(await noticeKeys(h)).toEqual(['pending.tooOld']);
  });

  it('an invitation answered "already has an invitation": the holder is one of its own → done quietly; another\'s → the "already" line and its ids die', async () => {
    const h = harness();
    const signed: string[] = [];
    scripted(h, 'invite', [
      signingRun(h, signed, 'lost-but-stored'),
    ]);
    // A: its own first attempt was stored; the next run is refused as "already", the look names it.
    await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    h.held.clear(); // the look before signing again finds nothing (withdrawn meanwhile)...
    h.handlers.set('invite', {
      recheck: async () => ({ status: 'run' }),
      run: async (_c, ctx) => {
        const id = nextStatementId();
        await ctx.beforeSend!({ id });
        signed.push(id);
        ctx.result = { status: 'already', line: { key: 'pending.alreadyInvited' } };
      },
    });
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(await noticeKeys(h)).toEqual(['pending.alreadyInvited']);
    expect(h.settled.at(-1)).toEqual({ change: expect.any(String), held: null, dead: signed });

    // B: "already", and the look says the pending one is ours.
    const signedB: string[] = [];
    h.handlers.set('invite', {
      recheck: async () => ({ status: 'run' }),
      run: async (_c, ctx) => {
        const id = nextStatementId();
        await ctx.beforeSend!({ id });
        signedB.push(id);
        h.held.add(id);
        ctx.result = { status: 'already', line: { key: 'pending.alreadyInvited' } };
      },
    });
    h.clock.now += LOOK_AFTER_SEND_MS;
    await queue(h, 'invite', { email: 'b@example.com' });
    await h.engine.runAll();
    expect(h.settled.at(-1)).toEqual({ change: expect.any(String), held: signedB[0], dead: [] });
    expect(await noticeKeys(h)).toEqual(['pending.alreadyInvited']);
  });

  it(`at most ${MAX_SIGNED_IDS} ids per change: then dropped, all dead`, async () => {
    const h = harness();
    const signed: string[] = [];
    scripted(h, 'letIn', Array.from({ length: MAX_SIGNED_IDS + 5 }, () => signingRun(h, signed, 'transient')));
    await queue(h, 'letIn', { userId: 'u1' });
    for (let i = 0; i < MAX_SIGNED_IDS + 3; i++) {
      await h.engine.runAll();
      h.clock.now += 3_600_000;
    }
    expect(signed).toHaveLength(MAX_SIGNED_IDS);
    expect(stored(h)).toHaveLength(0);
    expect(h.settled.at(-1)?.dead).toHaveLength(MAX_SIGNED_IDS);
    expect(await noticeKeys(h)).toEqual(['pending.notDone']);
  });

  it('a promotion with its admission already stored: only the role is left; no second admission', async () => {
    const h = harness();
    const signed: string[] = [];
    const admissions: boolean[] = [];
    scripted(h, 'promote', [
      signingRun(h, signed, 'lost-but-stored'),
      async (ctx) => {
        admissions.push(!!ctx.admissionHeld);
        return { status: 'done' };
      },
    ]);
    await queue(h, 'promote', { userId: 'u1' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(signed).toHaveLength(1);
    expect(admissions).toEqual([true]);
    expect(h.settled).toEqual([{ change: expect.any(String), held: signed[0], dead: [] }]);
  });

  it('a let-in stopped between its admission\'s store and the choice: the look finds it held and it runs on — the re-check is told, the run only records the choice; no second admission', async () => {
    const h = harness();
    const signed: string[] = [];
    const looks: Array<string | undefined> = [];
    const runs: Array<string | undefined> = [];
    const first = signingRun(h, signed, 'lost-but-stored');
    let ran = false;
    h.handlers.set('letIn', {
      recheck: async (_c, look) => {
        looks.push(look?.admissionHeld);
        return { status: 'run' };
      },
      run: async (_c, ctx) => {
        if (!ran) {
          ran = true;
          ctx.result = await first(ctx);
          return;
        }
        runs.push(ctx.admissionHeld);
        ctx.result = { status: 'done', heldId: ctx.admissionHeld };
      },
    });
    await queue(h, 'letIn', { userId: 'u1' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(signed).toHaveLength(1);
    expect(looks).toEqual([undefined, signed[0]]);
    expect(runs).toEqual([signed[0]]);
    expect(stored(h)).toHaveLength(0);
    expect(h.settled).toEqual([{ change: expect.any(String), held: signed[0], dead: [] }]);
    expect(await noticeKeys(h)).toEqual([]);
  });

  it('a let-in cancelled after its admission was stored: the choice is recorded before it goes (the "had already gone out" line kept); a choice that can\'t be recorded yet leaves it "Cancelling…" to try again', async () => {
    const h = harness();
    const signed: string[] = [];
    const chosen: string[] = [];
    let canChoose = false;
    const first = signingRun(h, signed, 'lost-but-stored');
    h.handlers.set('letIn', {
      recheck: async () => ({ status: 'run' }),
      run: async (_c, ctx) => {
        ctx.result = await first(ctx);
      },
      chooseHeld: async (_c, heldId) => {
        chosen.push(heldId);
        return canChoose;
      },
    });
    const q = await queue(h, 'letIn', { userId: 'u1' });
    await h.engine.runAll();
    expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelling');
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(chosen).toEqual([signed[0]]);
    expect(stored(h).map((r) => r.state)).toEqual(['cancelling']);
    expect(h.settled).toEqual([]);
    canChoose = true;
    h.clock.now += 3_600_000;
    await h.engine.runAll();
    expect(chosen).toEqual([signed[0], signed[0]]);
    expect(stored(h)).toHaveLength(0);
    expect(h.settled).toEqual([{ change: expect.any(String), held: signed[0], dead: [] }]);
    expect(await noticeKeys(h)).toEqual(['pending.alreadyWentOut']);
  });

  it('an invitation is not one: a held look still ends it done, with no re-check and no run', async () => {
    const h = harness();
    const signed: string[] = [];
    let rechecks = 0;
    const first = signingRun(h, signed, 'lost-but-stored');
    let runs = 0;
    h.handlers.set('invite', {
      recheck: async () => {
        rechecks++;
        return { status: 'run' };
      },
      run: async (_c, ctx) => {
        runs++;
        ctx.result = await first(ctx);
      },
    });
    await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect([rechecks, runs]).toEqual([1, 1]);
    expect(stored(h)).toHaveLength(0);
    expect(h.settled).toEqual([{ change: expect.any(String), held: signed[0], dead: [] }]);
  });

  it('a promotion whose admission is stored but whose role is refused: dropped WITH its line — an admission is not a promotion', async () => {
    const h = harness();
    const signed: string[] = [];
    scripted(h, 'promote', [
      signingRun(h, signed, 'lost-but-stored'),
      { status: 'permanent', line: { key: 'pending.notOwnerOrAdmin' } },
    ]);
    await queue(h, 'promote', { userId: 'u1' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(await noticeKeys(h)).toEqual(['pending.notOwnerOrAdmin']);
    // The stored admission stays alive here.
    expect(h.settled).toEqual([{ change: expect.any(String), held: signed[0], dead: [] }]);
  });

  describe('Cancel after a lost answer', () => {
    it('an invitation: "Cancelling…" until any request in flight has ended; then done with the "had already gone out" line when the server holds it', async () => {
      const h = harness();
      const signed: string[] = [];
      scripted(h, 'invite', [signingRun(h, signed, 'lost-but-stored')]);
      const q = await queue(h, 'invite', { email: 'a@example.com' });
      await h.engine.runAll();
      expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelling');
      // No look (so no kill) while a request of it may still be in flight.
      expect(h.lookCalls).toEqual([]);
      expect(h.settled).toEqual([]);
      h.clock.now += LOOK_AFTER_SEND_MS;
      await h.engine.runAll();
      expect(stored(h)).toHaveLength(0);
      expect(await noticeKeys(h)).toEqual(['pending.alreadyWentOut']);
      expect(h.settled).toEqual([{ change: expect.any(String), held: signed[0], dead: [] }]);
    });

    it('a let-in: removed with its ids dead when the server holds none', async () => {
      const h = harness();
      const signed: string[] = [];
      scripted(h, 'letIn', [signingRun(h, signed, 'transient')]);
      const q = await queue(h, 'letIn', { userId: 'u1' });
      await h.engine.runAll();
      h.clock.now += LOOK_AFTER_SEND_MS;
      expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelled');
      expect(stored(h)).toHaveLength(0);
      expect(await noticeKeys(h)).toEqual([]);
      expect(h.settled).toEqual([{ change: expect.any(String), held: null, dead: signed }]);
    });

    it('the look can\'t run: stays "Cancelling…", nothing killed, never runs again; the next pass settles it', async () => {
      const h = harness();
      const signed: string[] = [];
      const calls = scripted(h, 'invite', [signingRun(h, signed, 'transient'), signingRun(h, signed, 'done')]);
      const q = await queue(h, 'invite', { email: 'a@example.com' });
      await h.engine.runAll();
      h.clock.now += LOOK_AFTER_SEND_MS;
      h.lookFails.next = 1;
      expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelling');
      expect(stored(h)[0].state).toBe('cancelling');
      expect(h.settled).toEqual([]);
      h.clock.now += 3_600_000;
      await h.engine.runAll();
      expect(calls).toHaveLength(1);
      expect(stored(h)).toHaveLength(0);
      expect(h.settled).toEqual([{ change: expect.any(String), held: null, dead: signed }]);
    });

    it('a promotion whose admission was stored but whose role never changed: removed without the "had already gone out" line', async () => {
      const h = harness();
      const signed: string[] = [];
      scripted(h, 'promote', [signingRun(h, signed, 'lost-but-stored')]);
      h.handlers.get('promote')!.wentOut = async () => false;
      const q = await queue(h, 'promote', { userId: 'u1' });
      await h.engine.runAll();
      h.clock.now += LOOK_AFTER_SEND_MS;
      expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelled');
      expect(await noticeKeys(h)).toEqual([]);
      expect(h.settled).toEqual([{ change: expect.any(String), held: signed[0], dead: [] }]);
    });

    it('a parked change whose unsealed state is edited back to "waiting" never runs again', async () => {
      const h = harness();
      const signed: string[] = [];
      const calls = scripted(h, 'invite', [signingRun(h, signed, 'transient'), signingRun(h, signed, 'done')]);
      const q = await queue(h, 'invite', { email: 'a@example.com' });
      await h.engine.runAll();
      expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelling');
      // Someone with the browser profile flips the unsealed state.
      const [rec] = stored(h);
      h.storage.changes.set(rec.key, { ...rec, state: 'waiting', nextAttemptAt: 0 });
      expect((await h.engine.load(ACCOUNT))[0].state).toBe('cancelling');
      h.lookFails.next = 5; // and the look keeps failing: it must still never run
      h.clock.now += LOOK_AFTER_SEND_MS + 3_600_000;
      await h.engine.runAll();
      expect(calls).toHaveLength(1);
      expect(signed).toHaveLength(1);
    });
  });

  it('a look\'s 404 while the circle is still listed: couldn\'t look — parked, ids kept; a later 200 settles it', async () => {
    const h = harness();
    const signed: string[] = [];
    scripted(h, 'invite', [signingRun(h, signed, 'transient'), signingRun(h, signed, 'transient')]);
    const q = await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll(); // a second lost answer: two ids
    expect(signed).toHaveLength(2);
    h.clock.now += LOOK_AFTER_SEND_MS;
    h.lookFails.next = 1;
    h.lookFails.gone = true;
    expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelling');
    expect(stored(h)).toHaveLength(1);
    expect((await h.engine.load(ACCOUNT))[0].signed.map((s) => s.id)).toEqual(signed);
    expect(h.settled).toEqual([]);
    // The look before signing again, too: a 404 alone waits and kills nothing.
    h.lookFails.gone = false;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(h.settled).toEqual([{ change: expect.any(String), held: null, dead: signed }]);
  });

  it('…and a 404 before signing again, with the circle still listed, waits and signs nothing', async () => {
    const h = harness();
    const signed: string[] = [];
    const calls = scripted(h, 'invite', [signingRun(h, signed, 'transient'), signingRun(h, signed, 'done')]);
    await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    h.lookFails.next = 1;
    h.lookFails.gone = true;
    await h.engine.runAll();
    expect(calls).toHaveLength(1);
    expect(stored(h)).toHaveLength(1);
    expect(h.settled).toEqual([]);
  });

  it('a 404 the whole circle list agrees with: gone, with the circle\'s other local state; nothing settled against it', async () => {
    const h = harness();
    const signed: string[] = [];
    scripted(h, 'invite', [signingRun(h, signed, 'transient')]);
    const q = await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    h.gone.add(C1);
    h.lookFails.next = 1;
    h.lookFails.gone = true;
    await h.engine.cancel(q.status === 'queued' ? q.change.id : '');
    expect(stored(h)).toHaveLength(0);
    expect(h.settled).toEqual([]);
  });

  it('no look sooner than LOOK_AFTER_SEND_MS after the last send: nothing signed, nothing killed before then', async () => {
    const h = harness();
    const signed: string[] = [];
    const calls = scripted(h, 'invite', [signingRun(h, signed, 'transient'), signingRun(h, signed, 'done')]);
    await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS - 1;
    await h.engine.runAll();
    expect(h.lookCalls).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(stored(h)[0].nextAttemptAt).toBe(stored(h)[0].nextAttemptAt);
    h.clock.now += 1;
    await h.engine.runAll();
    expect(h.lookCalls).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('…the same after a look: a Cancel whose dead ids can\'t be saved stays "Cancelling…"; saved on the next pass, it goes', async () => {
    const h = harness();
    const signed: string[] = [];
    scripted(h, 'invite', [signingRun(h, signed, 'transient')]);
    const q = await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    h.durable.ok = false;
    expect(await h.engine.cancel(q.status === 'queued' ? q.change.id : '')).toBe('cancelling');
    expect(stored(h)).toHaveLength(1);
    h.durable.ok = true;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(h.settled.at(-1)).toEqual({ change: expect.any(String), held: null, dead: signed });
  });

  it('dead ids that can\'t be saved durably: the change is parked, not deleted; the next pass saves them and it goes', async () => {
    const h = harness();
    const signed: string[] = [];
    scripted(h, 'invite', [signingRun(h, signed, 'transient'), signingRun(h, signed, 'done')]);
    await queue(h, 'invite', { email: 'a@example.com' });
    await h.engine.runAll();
    h.clock.now += LOOK_AFTER_SEND_MS;
    h.durable.ok = false;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(1);
    expect((await h.engine.load(ACCOUNT))[0].state).toBe('settling');
    h.durable.ok = true;
    h.clock.now += LOOK_AFTER_SEND_MS;
    await h.engine.runAll();
    expect(stored(h)).toHaveLength(0);
    expect(h.settled.at(-1)).toEqual({ change: expect.any(String), held: signed[1], dead: [signed[0]] });
  });
});

describe('notices', () => {
  it('are dismissed, and go by themselves after a week', async () => {
    const h = harness();
    scripted(h, 'destination', [{ status: 'permanent' }, { status: 'permanent' }]);
    await queue(h, 'destination', { name: 'a' });
    h.clock.now += 3000;
    await queue(h, 'destination', { name: 'b' });
    await h.engine.runAll();
    const [first] = await h.engine.notices(ACCOUNT);
    await h.engine.dismissNotice(ACCOUNT, first.id);
    expect(await h.engine.notices(ACCOUNT)).toHaveLength(1);
    h.clock.now += 7 * 86_400_000;
    expect(await h.engine.notices(ACCOUNT)).toHaveLength(0);
    expect(h.storage.notices.size).toBe(0);
  });
});
