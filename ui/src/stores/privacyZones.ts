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
 * The account's privacy zones, as the web manages them (components/PrivacyZonesModal).
 *
 * One list per account, sealed with the personal key in use (`encryptDataV2`, the
 * nil circle id, tag "privacy_zones": exactly what both phones seal and open), kept
 * by the server with a revision. The rules are the phones' (track-android
 * PrivacyZoneRepository):
 *
 * - A list is taken only when it opens, says format 1, carries the server's
 *   revision inside, and is not older than one this tab has seen.
 * - It may be sealed under a personal key the account has replaced: a device that
 *   hasn't taken the new one yet still saves under it, and a zone added there
 *   counts at once. Such a list never counts as "seen", though. Whoever has the
 *   replaced key could forge one, and with a high enough revision it would shut
 *   the real one out. It must not be older than the list this tab has either: the
 *   server could hand out one it kept from before the replacement again.
 * - "None saved" is believed only by a tab that has no list.
 * - Unreadable is not empty. A list that doesn't open here (no personal key in use
 *   yet, another format, a revision going back) leaves what this tab has as it is,
 *   and nothing is saved over it.
 * - A save names the revision it was made from; when another device saved in
 *   between, the list is read again and the same edit applied once more.
 * - No zones saved (data null) and a server without zones (404) are both "none".
 *
 * Kept in memory only, and dropped at sign-out with the keys (stores/auth): zone
 * centers say where someone lives. The store imports neither the account nor the
 * circles.
 */
import { createRoot, createSignal } from 'solid-js';
import { apiGet, apiPut, isApiSuccess } from '../lib/apiClient';
import { decryptDataV2Opened, encryptDataV2, hasSelfKey, isCurrentKeyVersion, SELF_CIRCLE_ID } from '../lib/crypto';
import {
  MAX_ZONES, chooseZone, decodeZoneList, encodeZoneList, isValidZoneList, lockedAccuracyM,
  type PrivacyZone, type PrivacyZoneList,
} from '../lib/privacyZones';

export const PRIVACY_ZONES_URL = '/api/v1/users/me/privacy-zones';
/** The seal's field tag, the same on both phones. */
export const PRIVACY_ZONES_FIELD_TAG = 'privacy_zones';
/** The server's code for a save made from a revision that is no longer the stored one (a 409). */
export const PRIVACY_ZONES_CHANGED = 'privacy_zones_changed';
/** A check-in re-reads the list when the last read is older than this, as the phones sync. */
export const ZONES_SYNC_EVERY_MS = 15 * 60 * 1000;
const SAVE_ATTEMPTS = 2;

export interface SealedZones {
  nonce: string;
  ciphertext: string;
}

export interface ZonesBlob extends SealedZones {
  revision: number;
}

/** What the server answered a read with: its blob (null = none saved), or no answer. */
export type ZonesFetch = { kind: 'blob'; blob: ZonesBlob | null } | { kind: 'failed' };
export type ZonesPut = { kind: 'saved'; revision: number } | { kind: 'changed' } | { kind: 'failed' };

export interface PrivacyZonesDeps {
  fetch(): Promise<ZonesFetch>;
  put(body: { expected_revision: number; nonce: string; ciphertext: string }): Promise<ZonesPut>;
  /** Whether the personal key is in use in this tab. */
  canSeal(): boolean;
  /** Throws when it can't seal. */
  seal(json: string): SealedZones;
  /** The plaintext, and whether the personal key in use opened it rather than one the account has replaced. Throws when it doesn't open. */
  open(sealed: SealedZones): { json: string; keyInUse: boolean };
  now(): number;
}

/**
 * What became of an edit: saved; refused because the list doesn't open here or is
 * older than one seen (nothing was written over it); refused because the list
 * would hold more than MAX_ZONES; or it didn't go through.
 */
export type ZonesSaveOutcome = 'saved' | 'not_loaded' | 'full' | 'failed';

/** A position as a circle gets it while the zones apply. */
export interface ZonedPoint {
  lat: number;
  lng: number;
  /** null when the position came with none and no zone holds it. */
  accuracyM: number | null;
}

/** `list` at revision 0 = none saved. */
type Read = { kind: 'opened'; list: PrivacyZoneList; keyInUse: boolean } | { kind: 'unreadable' } | null;

export function createPrivacyZonesStore(deps: PrivacyZonesDeps) {
  /** null until the list has been read or saved in this tab. */
  const [zones, setZones] = createSignal<PrivacyZone[] | null>(null);
  const [loading, setLoading] = createSignal(false);
  /** The last read gave nothing this tab could take: no answer, or a list that doesn't open here. */
  const [notLoaded, setNotLoaded] = createSignal(false);

  /** Moves at every reset, so an answer for the account before it is dropped. */
  let session = 0;
  /** The highest revision this tab has seen under the key in use: a server can't hand an older list back. */
  let highest = 0;
  /** The revision of the list in `zones`: 0 while there is none. */
  let revision = 0;
  let lastReadAt = 0;

  const known = (): boolean => zones() !== null;

  /** Older than a list seen here, under a replaced key older than the one this tab has, or "none saved" while it has one. */
  const goesBack = (list: PrivacyZoneList, keyInUse: boolean): boolean =>
    list.revision < highest || (!keyInUse && list.revision < revision) || (list.revision === 0 && revision > 0);

  const take = (list: PrivacyZoneList, keyInUse: boolean) => {
    if (keyInUse) highest = Math.max(highest, list.revision);
    revision = list.revision;
    setZones(list.zones);
    setNotLoaded(false);
  };

  const open = (blob: ZonesBlob): Read => {
    if (!deps.canSeal()) return { kind: 'unreadable' };
    let opened: { json: string; keyInUse: boolean };
    try {
      opened = deps.open({ nonce: blob.nonce, ciphertext: blob.ciphertext });
    } catch {
      return { kind: 'unreadable' };
    }
    // The revision inside is the one the server keeps: a list relabelled as another revision doesn't read.
    const list = decodeZoneList(opened.json);
    return list && list.revision === blob.revision ? { kind: 'opened', list, keyInUse: opened.keyInUse } : { kind: 'unreadable' };
  };

  /** What the server holds, opened; null when it couldn't be asked. */
  const read = async (): Promise<Read> => {
    const answer = await deps.fetch();
    if (answer.kind === 'failed') return null;
    if (answer.blob === null) return { kind: 'opened', list: { revision: 0, zones: [] }, keyInUse: true };
    return open(answer.blob);
  };

  /** Read the server's list. True when the zones are known here afterwards. */
  const load = async (): Promise<boolean> => {
    const at = session;
    setLoading(true);
    try {
      const answer = await read();
      if (at !== session) return false;
      if (answer === null || answer.kind === 'unreadable') {
        setNotLoaded(true);
        return known();
      }
      lastReadAt = deps.now();
      if (goesBack(answer.list, answer.keyInUse)) {
        // What this tab has stays.
        setNotLoaded(true);
        return known();
      }
      take(answer.list, answer.keyInUse);
      return true;
    } finally {
      if (at === session) setLoading(false);
    }
  };

  /**
   * Apply an edit to the newest list and save it: read the server's list, change
   * it, save naming its revision; when another device saved in between, read
   * again and apply the same edit once more. A list that doesn't open here is
   * never saved over.
   */
  const save = async (edit: (zones: PrivacyZone[]) => PrivacyZone[]): Promise<ZonesSaveOutcome> => {
    const at = session;
    for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
      const answer = await read();
      if (at !== session) return 'failed';
      if (answer === null) return 'failed';
      if (answer.kind === 'unreadable' || goesBack(answer.list, answer.keyInUse)) {
        setNotLoaded(true);
        return 'not_loaded';
      }
      const base = answer.list;
      lastReadAt = deps.now();
      take(base, answer.keyInUse);
      const next = edit(base.zones);
      if (next.length > MAX_ZONES) return 'full';
      if (!isValidZoneList(next)) return 'failed';
      if (!deps.canSeal()) return 'not_loaded';
      const list: PrivacyZoneList = { revision: base.revision + 1, zones: next };
      let sealed: SealedZones;
      try {
        sealed = deps.seal(encodeZoneList(list));
      } catch {
        return 'failed';
      }
      const put = await deps.put({ expected_revision: base.revision, nonce: sealed.nonce, ciphertext: sealed.ciphertext });
      if (at !== session) return 'failed';
      if (put.kind === 'saved' && put.revision === list.revision) {
        lastReadAt = deps.now();
        take(list, true);
        return 'saved';
      }
      if (put.kind !== 'changed') return 'failed';
    }
    return 'failed';
  };

  /**
   * A position for a circle (a check-in): a zone's center while it is in one,
   * with an accuracy never finer than the zone, else the position itself. Null
   * while the zones aren't known here: then no position goes. Read again first
   * when the last read is older than ZONES_SYNC_EVERY_MS.
   */
  const pointForCircle = async (lat: number, lng: number, accuracyM: number | null = null): Promise<ZonedPoint | null> => {
    if (!known() || deps.now() - lastReadAt >= ZONES_SYNC_EVERY_MS) await load();
    const list = zones();
    if (list === null) return null;
    const zone = chooseZone(list, lat, lng);
    return zone ? { lat: zone.lat, lng: zone.lng, accuracyM: lockedAccuracyM(zone, accuracyM) } : { lat, lng, accuracyM };
  };

  /** Sign-out and account switch: nothing of this account stays. */
  const reset = (): void => {
    session++;
    highest = 0;
    revision = 0;
    lastReadAt = 0;
    setZones(null);
    setLoading(false);
    setNotLoaded(false);
  };

  return { zones, loading, notLoaded, known, load, save, pointForCircle, reset };
}

export type PrivacyZonesStore = ReturnType<typeof createPrivacyZonesStore>;

/** The browser's: the API and the personal key held in this tab. */
const browserDeps: PrivacyZonesDeps = {
  fetch: async () => {
    try {
      const res = await apiGet<ZonesBlob | null>(PRIVACY_ZONES_URL);
      if (isApiSuccess(res)) {
        const blob = res.data;
        if (blob === null || blob === undefined) return { kind: 'blob', blob: null };
        return typeof blob.revision === 'number' && typeof blob.nonce === 'string' && typeof blob.ciphertext === 'string'
          ? { kind: 'blob', blob }
          : { kind: 'failed' };
      }
      // A server without privacy zones holds none: read as "none saved", which a
      // tab that has seen a list never believes over it.
      return res.status === 404 ? { kind: 'blob', blob: null } : { kind: 'failed' };
    } catch {
      return { kind: 'failed' };
    }
  },
  put: async (body) => {
    try {
      const res = await apiPut<{ revision?: number }>(PRIVACY_ZONES_URL, body);
      if (isApiSuccess(res)) {
        return typeof res.data?.revision === 'number' ? { kind: 'saved', revision: res.data.revision } : { kind: 'failed' };
      }
      return res.errorCode === PRIVACY_ZONES_CHANGED || res.status === 409 ? { kind: 'changed' } : { kind: 'failed' };
    } catch {
      return { kind: 'failed' };
    }
  },
  canSeal: () => hasSelfKey(),
  seal: (json) => encryptDataV2(SELF_CIRCLE_ID, json, PRIVACY_ZONES_FIELD_TAG),
  open: (sealed) => {
    const { text, keyVersion } = decryptDataV2Opened(SELF_CIRCLE_ID, sealed, PRIVACY_ZONES_FIELD_TAG);
    return { json: text, keyInUse: isCurrentKeyVersion(SELF_CIRCLE_ID, keyVersion) };
  },
  now: () => Date.now(),
};

export const privacyZonesStore = createRoot(() => createPrivacyZonesStore(browserDeps));
