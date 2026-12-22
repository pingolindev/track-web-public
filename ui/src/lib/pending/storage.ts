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
 * Where a browser keeps its waiting changes: IndexedDB, database
 * `pingolin-track-pending`, keys `{account}:{id}`.
 *
 * What is stored here is what `records.ts` made of a change: the fields bound
 * into the seal's associated data in the clear, the runner's bookkeeping in the
 * clear, and `inputs`, `seen`, `signed` and `marks` sealed with the account's
 * personal key. Nothing here can read a sealed field.
 *
 * Every change of state is one readwrite transaction (`update`): a Cancel in
 * one tab and the runner in another can't both win, because IndexedDB runs
 * readwrite transactions on a store one at a time.
 */

import { openDB, type IDBPDatabase } from 'idb';
import { canonicalIdOrNull } from '../canonicalId';
import type { EncryptedData } from '../crypto';
import type { NeedsPerson, PendingKind, PendingState } from './model';

export const PENDING_DB_NAME = 'pingolin-track-pending';
const PENDING_DB_VERSION = 1;
const CHANGES = 'changes';
const NOTICES = 'notices';

export interface StoredChange {
  /** `{account}:{id}` */
  key: string;
  id: string;
  account: string;
  circleId: string;
  kind: PendingKind;
  createdAt: number;
  expiresAt: number;
  state: PendingState;
  attemptId?: string;
  startedAt?: number;
  needs?: NeedsPerson;
  attempts: number;
  nextAttemptAt: number;
  lastOutcome?: string;
  inputs: EncryptedData;
  seen: EncryptedData;
  signed: EncryptedData;
  marks: EncryptedData;
}

export interface StoredNotice {
  key: string;
  id: string;
  account: string;
  circleId: string;
  createdAt: number;
  line: EncryptedData;
}

export const storageKey = (account: string, id: string): string => `${account}:${id}`;

/**
 * One readwrite step, decided on the record as stored: put a new version,
 * remove it, or leave it (`null`). A notice rides with a put or a remove, in
 * the same transaction, and never with "leave it".
 */
export type ChangeStep =
  | { put: StoredChange; notice?: StoredNotice }
  | { remove: true; notice?: StoredNotice }
  | null;

export type ChangeUpdate = (current: StoredChange | undefined) => ChangeStep;

export interface PendingStorage {
  listChanges(account: string): Promise<StoredChange[]>;
  getChange(account: string, id: string): Promise<StoredChange | undefined>;
  /**
   * Read, decide and write in one transaction. `fn` runs inside it and must be
   * synchronous. Resolves to what is stored afterwards.
   */
  update(account: string, id: string, fn: ChangeUpdate): Promise<StoredChange | undefined>;
  listNotices(account: string): Promise<StoredNotice[]>;
  putNotice(notice: StoredNotice): Promise<void>;
  deleteNotice(account: string, id: string): Promise<void>;
  /** An account switch: every change and notice of any other account goes. */
  deleteOtherAccounts(account: string): Promise<void>;
  /** An erased account (the forget route): every change and notice of that account, in any spelling, goes. */
  deleteAccount(account: string): Promise<void>;
  /** Sign-out: everything, every account. */
  wipe(): Promise<void>;
}

type PendingDb = IDBPDatabase<unknown>;

/** The browser's store. Opened lazily; nothing is created before the first change. */
export class IdbPendingStorage implements PendingStorage {
  private db: Promise<PendingDb> | null = null;

  private open(): Promise<PendingDb> {
    if (!this.db) {
      const opening: Promise<PendingDb> = openDB(PENDING_DB_NAME, PENDING_DB_VERSION, {
        upgrade(db) {
          if (!db.objectStoreNames.contains(CHANGES)) {
            db.createObjectStore(CHANGES, { keyPath: 'key' }).createIndex('account', 'account');
          }
          if (!db.objectStoreNames.contains(NOTICES)) {
            db.createObjectStore(NOTICES, { keyPath: 'key' }).createIndex('account', 'account');
          }
        },
        // Another tab of a newer build wants to upgrade: step aside, and open
        // again on the next call.
        blocking: () => {
          void opening.then((db) => db.close()).catch(() => undefined);
          if (this.db === held) this.db = null;
        },
      });
      const held: Promise<PendingDb> = opening.catch((e) => {
        if (this.db === held) this.db = null;
        throw e;
      });
      this.db = held;
    }
    return this.db;
  }

  async listChanges(account: string): Promise<StoredChange[]> {
    const db = await this.open();
    return (await db.getAllFromIndex(CHANGES, 'account', account)) as StoredChange[];
  }

  async getChange(account: string, id: string): Promise<StoredChange | undefined> {
    const db = await this.open();
    return (await db.get(CHANGES, storageKey(account, id))) as StoredChange | undefined;
  }

  async update(account: string, id: string, fn: ChangeUpdate): Promise<StoredChange | undefined> {
    const db = await this.open();
    const tx = db.transaction([CHANGES, NOTICES], 'readwrite');
    const changes = tx.objectStore(CHANGES);
    const key = storageKey(account, id);
    const current = (await changes.get(key)) as StoredChange | undefined;
    const step = fn(current);
    let after = current;
    if (step && 'remove' in step) {
      if (current) await changes.delete(key);
      after = undefined;
    } else if (step) {
      await changes.put(step.put);
      after = step.put;
    }
    if (step?.notice) await tx.objectStore(NOTICES).put(step.notice);
    await tx.done;
    return after;
  }

  async listNotices(account: string): Promise<StoredNotice[]> {
    const db = await this.open();
    return (await db.getAllFromIndex(NOTICES, 'account', account)) as StoredNotice[];
  }

  async putNotice(notice: StoredNotice): Promise<void> {
    const db = await this.open();
    await db.put(NOTICES, notice);
  }

  async deleteNotice(account: string, id: string): Promise<void> {
    const db = await this.open();
    await db.delete(NOTICES, storageKey(account, id));
  }

  async deleteOtherAccounts(account: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([CHANGES, NOTICES], 'readwrite');
    for (const name of [CHANGES, NOTICES]) {
      let cursor = await tx.objectStore(name).openCursor();
      while (cursor) {
        if ((cursor.value as { account?: string }).account !== account) await cursor.delete();
        cursor = await cursor.continue();
      }
    }
    await tx.done;
  }

  async deleteAccount(account: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([CHANGES, NOTICES], 'readwrite');
    for (const name of [CHANGES, NOTICES]) {
      let cursor = await tx.objectStore(name).openCursor();
      while (cursor) {
        if (canonicalIdOrNull((cursor.value as { account?: string }).account) === account) await cursor.delete();
        cursor = await cursor.continue();
      }
    }
    await tx.done;
  }

  async wipe(): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([CHANGES, NOTICES], 'readwrite');
    await Promise.all([tx.objectStore(CHANGES).clear(), tx.objectStore(NOTICES).clear(), tx.done]);
  }
}

/**
 * Sign-out: every waiting change and notice of every account goes, then the
 * database itself. Bounded, so a stuck IndexedDB never holds up signing out;
 * without IndexedDB nothing was ever kept.
 */
export async function wipePendingChanges(timeoutMs = 2000): Promise<void> {
  const wipe = (async () => {
    try {
      await new IdbPendingStorage().wipe();
    } catch {
      /* nothing kept, or nothing to reach */
    }
    try {
      indexedDB.deleteDatabase(PENDING_DB_NAME);
    } catch {
      /* no IndexedDB here */
    }
  })();
  await Promise.race([wipe, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
}

/** The same store in memory, for tests. Each call is atomic, as a transaction is. */
export class MemoryPendingStorage implements PendingStorage {
  readonly changes = new Map<string, StoredChange>();
  readonly notices = new Map<string, StoredNotice>();
  /** Writes land a macrotask later, as a transaction's do: a caller that doesn't wait sees the old record. */
  delayWrites = false;

  private static copy<T>(v: T): T {
    return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
  }

  async listChanges(account: string): Promise<StoredChange[]> {
    return [...this.changes.values()].filter((c) => c.account === account).map((c) => MemoryPendingStorage.copy(c));
  }

  async getChange(account: string, id: string): Promise<StoredChange | undefined> {
    return MemoryPendingStorage.copy(this.changes.get(storageKey(account, id)));
  }

  async update(account: string, id: string, fn: ChangeUpdate): Promise<StoredChange | undefined> {
    if (this.delayWrites) await new Promise((resolve) => setTimeout(resolve, 0));
    const key = storageKey(account, id);
    const step = fn(MemoryPendingStorage.copy(this.changes.get(key)));
    if (step && 'remove' in step) this.changes.delete(key);
    else if (step) this.changes.set(key, MemoryPendingStorage.copy(step.put));
    if (step?.notice) this.notices.set(step.notice.key, MemoryPendingStorage.copy(step.notice));
    return MemoryPendingStorage.copy(this.changes.get(key));
  }

  async listNotices(account: string): Promise<StoredNotice[]> {
    return [...this.notices.values()].filter((n) => n.account === account).map((n) => MemoryPendingStorage.copy(n));
  }

  async putNotice(notice: StoredNotice): Promise<void> {
    this.notices.set(notice.key, MemoryPendingStorage.copy(notice));
  }

  async deleteNotice(account: string, id: string): Promise<void> {
    this.notices.delete(storageKey(account, id));
  }

  async deleteOtherAccounts(account: string): Promise<void> {
    for (const [k, c] of this.changes) if (c.account !== account) this.changes.delete(k);
    for (const [k, n] of this.notices) if (n.account !== account) this.notices.delete(k);
  }

  async deleteAccount(account: string): Promise<void> {
    for (const [k, c] of this.changes) if (canonicalIdOrNull(c.account) === account) this.changes.delete(k);
    for (const [k, n] of this.notices) if (canonicalIdOrNull(n.account) === account) this.notices.delete(k);
  }

  async wipe(): Promise<void> {
    this.changes.clear();
    this.notices.clear();
  }
}
