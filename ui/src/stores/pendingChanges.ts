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
 * "Waiting to sync" changes on Track web: the browser's half of the runner in
 * `lib/pending/engine.ts`.
 *
 * - A write refused only because this browser is behind its circle is kept
 *   here instead (`queueChange`, called by the store function the button
 *   calls) and carried out by that same function once the circle is current.
 * - Kept in IndexedDB, sealed with the account's personal key. Wiped on
 *   an explicit sign-out and on an account switch, kept across a session
 *   expiry (the same person signing back in finds their changes waiting).
 * - It runs only while Track is open in this browser: after the circle list
 *   is read, when the page comes back into view or back online, and when a
 *   change's next try is due. No service worker, no leave-page prompt.
 *   One tab runs at a time (Web Locks, lib/pending/lock: a delete of the
 *   account's changes waits for it too); the others redraw from a
 *   BroadcastChannel.
 *
 * `pendingChangesOn()` is the switch: while it is off, nothing is queued
 * and every refusal is final.
 */

import { createRoot, createSignal } from 'solid-js';
import { apiPost, isApiSuccess, isTransientFailure } from '../lib/apiClient';
import { hasAuthoritativeSigningKey, hasCircleKeyInUse, SELF_CIRCLE_ID } from '../lib/crypto';
import { forgetInvitee, recordInvitee, trustPersisted, updateCircleTrust } from '../lib/deliveryApprovals';
import {
  PendingEngine,
  lookAllowedAt,
  type CancelOutcome,
  type KindHandler,
  type LookAnswer,
  type QueueOutcome,
  type QueueRequest,
} from '../lib/pending/engine';
import type { PendingChange, PendingKind, PendingNotice, SignedId } from '../lib/pending/model';
import { personalSealer, type Sealer } from '../lib/pending/records';
import { IdbPendingStorage, type PendingStorage } from '../lib/pending/storage';
import { pendingLockName, webLocks } from '../lib/pending/lock';
import { appWords } from '../lib/i18n/appWords';
import { idKey } from '../lib/canonicalId';
import { authStore } from './auth';
import { errorLine } from '../lib/errorLine';

/**
 * The build's default. Off, nothing is kept and every refusal is final.
 */
const PENDING_CHANGES_SWITCH = true;

let switchForTests: boolean | null = null;

/** Whether a change refused only for being behind is kept (the switch, or a test's). */
export const pendingChangesOn = (): boolean => switchForTests ?? PENDING_CHANGES_SWITCH;

/** Tests only: turn the switch on or off (`null`: back to the build's). */
export function __setPendingChangesOnForTests(on: boolean | null): void {
  switchForTests = on;
}

/** The catch-up a button waits for before its change is queued instead. */
export const QUEUE_CATCH_UP_DELAYS_MS: number[] = [1000, 2000];

/** The catch-up a button waits for now: the short one while changes are kept, the longer one otherwise. */
export const catchUpDelays = (): number[] | undefined => (pendingChangesOn() ? QUEUE_CATCH_UP_DELAYS_MS : undefined);

/**
 * What a button's store function returns when its change was kept to go out
 * once this browser catches up: the screen goes on as if it had been made,
 * and the change shows where the finished one would. Never an id.
 */
export const KEPT: unique symbol = Symbol('kept');

/** An invitation's life (the statement's own rule); an invitee record without its expiry gets this. */
const INVITATION_LIFE_MS = 7 * 24 * 60 * 60 * 1000;
/** Never sooner than this after a pass, whatever a change's next try says. */
const MIN_RESCHEDULE_MS = 5_000;
const KICK_DEBOUNCE_MS = 300;

const handlers = new Map<PendingKind, KindHandler>();

/** Each store registers the kinds it carries out (the store owns the live function). */
export function registerPendingKind(kind: PendingKind, handler: KindHandler): void {
  handlers.set(kind, handler);
}

/** The circle list as last read in full: 'gone' only against a list that was. */
let listedCircles: Set<string> | null = null;

/** Called with every complete circle list this page reads. */
export function noteCircleList(ids: string[]): void {
  listedCircles = new Set(ids.map(idKey));
}

/** A circle as the last complete list says: 'gone' only against a list that was (the runner's rule, and shareFromSave's). */
export function circleListState(circleId: string): 'unknown' | 'member' | 'gone' {
  return listedCircles === null ? 'unknown' : listedCircles.has(idKey(circleId)) ? 'member' : 'gone';
}

/** The circle names this page could read, for the lines of a circle it is behind on now. */
const knownCircleNames = new Map<string, string>();

export function noteCircleName(circleId: string, name: string): void {
  if (name) knownCircleNames.set(idKey(circleId), name);
}

export function knownCircleName(circleId: string): string | undefined {
  return knownCircleNames.get(idKey(circleId));
}

/** Tests only: forget the names noted so far. */
export function __forgetCircleNamesForTests(): void {
  knownCircleNames.clear();
}

const currentAccount = (): string | null => authStore.user()?.id?.toLowerCase() ?? null;

/** Asks which statement ids the server holds, read on the primary. Ids travel as 32 hex digits and come back so. */
async function look(circleId: string, ids: string[]): Promise<LookAnswer> {
  const compact = new Map(ids.map((id) => [id.replace(/-/g, '').toLowerCase(), id]));
  const res = await apiPost<{ held?: Array<{ statement_id?: string }> }>(
    `/api/v1/circles/${circleId}/statements/held`,
    { statement_ids: [...compact.keys()] },
  );
  if (!isApiSuccess(res)) {
    if (!isTransientFailure(res) && res.status === 404) return { ok: false, gone: true };
    return { ok: false };
  }
  if (!Array.isArray(res.data?.held)) return { ok: false };
  const held = new Set<string>();
  for (const h of res.data.held) {
    const id = compact.get(String(h?.statement_id ?? '').toLowerCase());
    if (id) held.add(id);
  }
  return { ok: true, held };
}

/**
 * When a kept change ends: every id but the held one is dead here for good,
 * and an invitation's invitee record binds only the held invitation. The live
 * path records it on a 2xx; this also covers an invitation found by the look
 * after a lost answer. True once it is stored in the browser; false when the
 * write only reached this page's memory (a full quota), and then the runner
 * parks the change instead of deleting it.
 */
function settle(change: PendingChange, held: SignedId | null, dead: string[]): boolean {
  updateCircleTrust(change.account, change.circleId, (t) => {
    for (const id of dead) forgetInvitee(t, id);
    if (held && change.kind === 'invite') {
      recordInvitee(t, held.id, held.subject ?? null, held.expiresAt ?? held.at + INVITATION_LIFE_MS);
    }
  });
  return trustPersisted(change.account, change.circleId);
}

function createPendingChangesStore() {
  const [changes, setChanges] = createSignal<PendingChange[]>([]);
  const [notices, setNotices] = createSignal<PendingNotice[]>([]);

  let storage: PendingStorage = new IdbPendingStorage();
  let sealer: Sealer = personalSealer;
  let channel: BroadcastChannel | null = null;
  let channelAccount: string | null = null;
  let started: string | null = null;
  let kickTimer: ReturnType<typeof setTimeout> | undefined;
  let dueTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshQueued: Promise<void> | null = null;

  const engine = new PendingEngine({
    get storage() {
      return storage;
    },
    get sealer() {
      return sealer;
    },
    now: () => Date.now(),
    account: currentAccount,
    keysReady: () => hasCircleKeyInUse(SELF_CIRCLE_ID),
    holdsCurrent: (circleId) => hasCircleKeyInUse(circleId),
    signingReady: () => hasAuthoritativeSigningKey(),
    circleState: circleListState,
    handler: (kind) => handlers.get(kind),
    look,
    settle,
    changed: () => {
      void refresh();
      try {
        channel?.postMessage('changed');
      } catch {
        /* a closed channel: the other tabs catch up on their next read */
      }
    },
  });

  /** Redraw from the store: what this account has waiting, and its notices. */
  const refresh = (): Promise<void> => {
    if (refreshQueued) return refreshQueued;
    refreshQueued = (async () => {
      await Promise.resolve();
      refreshQueued = null;
      const account = currentAccount();
      if (!account) {
        setChanges([]);
        setNotices([]);
        return;
      }
      try {
        setChanges(await engine.load(account));
        setNotices(await engine.notices(account));
      } catch (e) {
        console.warn('[pendingChanges] could not read the waiting changes:', errorLine(e));
      }
    })();
    return refreshQueued;
  };

  const withLock = async (account: string, fn: () => Promise<void>): Promise<void> => {
    const locks = webLocks();
    if (locks) {
      await locks.request(pendingLockName(account), fn);
      return;
    }
    // Without Web Locks, only a tab the person is looking at runs.
    if (typeof document === 'undefined' || document.visibilityState === 'visible') await fn();
  };

  /** One pass, in one tab at a time; then the next try that is due gets a timer. */
  const runNow = async (): Promise<void> => {
    const account = currentAccount();
    if (!pendingChangesOn() || !account || !hasCircleKeyInUse(SELF_CIRCLE_ID)) return;
    try {
      await withLock(account, () => engine.runAll());
    } catch (e) {
      console.warn('[pendingChanges] pass failed:', errorLine(e));
    }
    await refresh();
    scheduleDue();
  };

  const scheduleDue = () => {
    if (dueTimer) clearTimeout(dueTimer);
    dueTimer = undefined;
    const now = Date.now();
    const next = changes()
      .map((c) => {
        if (c.state === 'waiting' && c.nextAttemptAt > 0) return c.nextAttemptAt;
        // A parked change whose look waits for its last send to end.
        if (c.state === 'cancelling' || c.state === 'settling') {
          const at = lookAllowedAt(c);
          return at > now ? at : Infinity;
        }
        return Infinity;
      })
      .reduce((min, t) => Math.min(min, t), Infinity);
    if (!Number.isFinite(next)) return;
    dueTimer = setTimeout(() => kick('due'), Math.max(MIN_RESCHEDULE_MS, next - now));
  };

  /** A trigger: run soon. Calls close together make one pass. */
  const kick = (_reason: string): void => {
    if (!pendingChangesOn()) return;
    if (kickTimer) clearTimeout(kickTimer);
    kickTimer = setTimeout(() => {
      kickTimer = undefined;
      void runNow();
    }, KICK_DEBOUNCE_MS);
  };

  const onVisible = () => {
    if (document.visibilityState === 'visible') kick('visible');
  };
  const onOnline = () => kick('online');

  /**
   * For the signed-in account, once its keys are loaded: an account switch
   * deletes every other account's changes, the other tabs are listened to,
   * and the first pass runs.
   */
  const start = async (): Promise<void> => {
    const account = currentAccount();
    if (!pendingChangesOn() || !account || started === account) return;
    started = account;
    try {
      await storage.deleteOtherAccounts(account);
    } catch (e) {
      console.warn('[pendingChanges] could not clear another account\'s changes:', errorLine(e));
    }
    if (typeof BroadcastChannel !== 'undefined' && channelAccount !== account) {
      channel?.close();
      channel = new BroadcastChannel(`pingolin.pending.${account}`);
      channelAccount = account;
      channel.onmessage = () => void refresh();
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisible);
      document.addEventListener('visibilitychange', onVisible);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
      window.addEventListener('online', onOnline);
    }
    await refresh();
    kick('start');
  };

  /**
   * Keep a change instead of refusing it. `null` while the switch is off: the
   * caller refuses it.
   */
  const queue = async (req: QueueRequest): Promise<QueueOutcome | null> => {
    if (!pendingChangesOn()) return null;
    const outcome = await engine.queue(req);
    if (outcome.status === 'queued') kick('queued');
    return outcome;
  };

  const cancel = async (id: string): Promise<CancelOutcome> => {
    const account = currentAccount();
    if (!account) return 'gone';
    let outcome: CancelOutcome = 'gone';
    await withLock(account, async () => {
      outcome = await engine.cancel(id);
    });
    await refresh();
    return outcome;
  };

  /** The person answered the change's question; the change as it was asked, once stored. */
  const answer = async (id: string, patch: Parameters<PendingEngine['answer']>[1]): Promise<PendingChange | null> => {
    const account = currentAccount();
    if (!account) return null;
    let answered: PendingChange | null = null;
    await withLock(account, async () => {
      answered = await engine.answer(id, patch);
    });
    await refresh();
    kick('answered');
    return answered;
  };

  const dismissNotice = async (id: string): Promise<void> => {
    const account = currentAccount();
    if (account) await engine.dismissNotice(account, id);
  };

  /** The person left the circle: its changes go, with no line shown. */
  const forgetCircle = async (circleId: string): Promise<void> => {
    const account = currentAccount();
    if (!account) return;
    await withLock(account, () => engine.forgetCircle(account, circleId));
    await refresh();
  };

  /** What is still waiting to go out (a change being settled no longer shows). */
  const waiting = (): PendingChange[] => changes().filter((c) => c.state !== 'settling');

  return {
    changes: waiting,
    notices,
    forCircle: (circleId: string) => waiting().filter((c) => c.circleId === circleId),
    noticesFor: (circleId: string) => notices().filter((n) => n.circleId === circleId),
    count: () => waiting().length,
    start,
    kick,
    queue,
    cancel,
    answer,
    dismissNotice,
    forgetCircle,
    refresh,
    /** Test seams: the store and the seal. */
    __setStorageForTests(s: PendingStorage, seal?: Sealer) {
      storage = s;
      if (seal) sealer = seal;
      started = null;
    },
    __engine: engine,
  };
}

export const pendingChangesStore = createRoot(createPendingChangesStore);

/** Shorthand for the store functions that queue. */
export const queueChange = (req: QueueRequest) => pendingChangesStore.queue(req);
export const kickPendingChanges = (reason: string) => pendingChangesStore.kick(reason);

/**
 * What a button does when the only thing in its way is that this browser is
 * behind the circle: the change is kept and the screen goes on as if it had
 * been made (`kept`), or the circle already has 20 waiting (`tooMany`).
 * `null` when nothing can be kept (the switch off, no personal key here, the
 * account's 100): it is refused.
 */
export type KeepOutcome = { kept: PendingChange } | { tooMany: true } | null;

export async function keepInstead(req: QueueRequest): Promise<KeepOutcome> {
  const outcome = await queueChange(req);
  if (outcome?.status === 'queued') return { kept: outcome.change };
  if (outcome?.status === 'tooMany') return { tooMany: true };
  return null;
}

/**
 * `tooMany`'s line for the stores whose refusals travel as text (`error()`), in
 * the reader's language (lib/i18n/appWords, which App.tsx installs).
 */
export function tooManyText(circleId: string): string {
  return appWords('pending.tooMany', { circle: knownCircleName(circleId) ?? appWords('circles.thisCircle') });
}

/** The name lines use for a circle: the one this page could read, else what the change kept. */
export function circleLabel(circleId: string, kept?: string): string | undefined {
  return knownCircleName(circleId) ?? (kept || undefined);
}
