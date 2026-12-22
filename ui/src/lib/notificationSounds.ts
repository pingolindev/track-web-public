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
 * Which kinds of notification play a sound in this browser.
 *
 * The phones let a person give each kind of notification its own sound, and a circle or a person
 * one of their own. A browser can only play its own sound or none (the Notifications API has
 * `silent` and nothing else), so the web offers one choice per kind: sound or no sound. "Notify my
 * circle" always sounds. The follow-ups to it (someone responding, the request closed) never do, as
 * on the phones.
 *
 * The choice stays in this browser: IndexedDB `track-notification-sounds`, never sent anywhere, deleted at sign-out
 * (authStore.clearDurableArtifacts) and with the account's per-browser data (localState PER_BROWSER_DATABASES). The
 * service worker (public/sw.js) reads the same record for pushes; its copy of the kind table is pinned to the same
 * vectors (notificationSounds.test.ts).
 */
import vectors from './sound-rule-vectors.json';

export type SoundKind =
  | 'sos'
  | 'place_alert'
  | 'check_in'
  | 'safety_alert'
  | 'destination'
  | 'circle_invite'
  | 'member_joined';

/** The kinds, in the rule's order. */
export const SOUND_KINDS = vectors.kinds as SoundKind[];

/** An alert type's kind, by the rule both phones apply. */
const KIND_OF_TYPE = vectors.kind_of_type as Record<string, SoundKind>;

/** The follow-ups to "Notify my circle": never a sound, as on both phones. */
export const SILENT_FOLLOW_UPS: readonly string[] = ['sos_acknowledged', 'sos_resolved'];

export const SOUND_DB = 'track-notification-sounds';
const STORE = 'prefs';
const KEY = 'mute';

export function soundKindOf(alertType: string | null | undefined): SoundKind | null {
  if (typeof alertType !== 'string') return null;
  return KIND_OF_TYPE[alertType.toLowerCase()] ?? null;
}

/** Whether a notification of `alertType` is shown without a sound, given the kinds muted here. */
export function silentFor(alertType: string | null | undefined, muted: ReadonlySet<SoundKind>): boolean {
  if (typeof alertType === 'string' && SILENT_FOLLOW_UPS.includes(alertType.toLowerCase())) return true;
  const kind = soundKindOf(alertType);
  if (kind === null || kind === 'sos') return false;
  return muted.has(kind);
}

/** The stored record's muted kinds: only known kinds, never "sos". */
export function mutedFromRecord(record: unknown): Set<SoundKind> {
  const out = new Set<SoundKind>();
  if (!record || typeof record !== 'object') return out;
  const { v, muted } = record as { v?: unknown; muted?: unknown };
  if (v !== 1 || !Array.isArray(muted)) return out;
  for (const kind of muted) {
    if (typeof kind === 'string' && kind !== 'sos' && (SOUND_KINDS as string[]).includes(kind)) out.add(kind as SoundKind);
  }
  return out;
}

export function recordFor(muted: Iterable<SoundKind>): { v: 1; muted: SoundKind[] } {
  const chosen = new Set(muted);
  return { v: 1, muted: SOUND_KINDS.filter((kind) => kind !== 'sos' && chosen.has(kind)) };
}

/** One short-lived connection per call, so a sign-out's delete is never kept waiting. */
function withStore<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest): Promise<T | undefined> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(undefined);
      return;
    }
    let opening: IDBOpenDBRequest;
    try {
      opening = indexedDB.open(SOUND_DB, 1);
    } catch {
      resolve(undefined);
      return;
    }
    opening.onupgradeneeded = () => {
      if (!opening.result.objectStoreNames.contains(STORE)) opening.result.createObjectStore(STORE);
    };
    opening.onerror = () => resolve(undefined);
    opening.onblocked = () => resolve(undefined);
    opening.onsuccess = () => {
      const db = opening.result;
      try {
        const request = work(db.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => {
          db.close();
          resolve(request.result as T);
        };
        request.onerror = () => {
          db.close();
          resolve(undefined);
        };
      } catch {
        db.close();
        resolve(undefined);
      }
    };
  });
}

/** The kinds this browser plays without a sound. Nothing stored, or no IndexedDB: none. */
export async function readMutedKinds(): Promise<Set<SoundKind>> {
  return mutedFromRecord(await withStore<unknown>('readonly', (store) => store.get(KEY)));
}

export async function writeMutedKinds(muted: Iterable<SoundKind>): Promise<void> {
  await withStore<unknown>('readwrite', (store) => store.put(recordFor(muted), KEY));
}
