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
 * Profile pictures: this account's own, and the ones the people in its circles
 * share with it.
 *
 * The server holds ciphertext only. A picture has its own key; that key is
 * wrapped for its owner (the personal key) and for each of the owner's circles
 * (the circle key in use), and the picture and every wrap are bound to the
 * owner and the picture (lib/crypto, "Profile pictures"). Here:
 *
 *  - own: read once per session, saved (sealed, wrapped for the owner and for
 *    every circle whose key is in use here), removed;
 *  - the share check: a circle whose key moved on, or that this account joined
 *    since, gets a wrap of its own (`ensureAvatarShares`, lib/avatarShares);
 *  - others': a roster's rows name a picture each; what isn't here yet is
 *    fetched and opened, and shown only when it is a small JPEG the browser
 *    decodes. Anything else shows the person's initials, and says nothing.
 *
 * Opened pictures live in memory only, as object URLs: nothing in IndexedDB,
 * the Cache API or storage. `reset` drops them all (a sign-out, a session that
 * ends, another account). The members somebody hid are kept, per account
 * (lib/memberHiddenPhoto).
 *
 * The account and the circle list are passed in (`configureAvatars`, App.tsx):
 * stores/auth calls `reset`, so importing it here would close a cycle.
 */

import { createRoot, createSignal, untrack } from 'solid-js';
import {
  generateAvatarKey,
  getActiveKeyVersion,
  hasCircleKeyInUse,
  openAvatar,
  sealAvatar,
  unwrapAvatarKeyForCircle,
  unwrapAvatarKeyForSelf,
  wrapAvatarKeyForCircle,
  wrapAvatarKeyForSelf,
  type AvatarKeyWrap,
} from '../lib/crypto';
import { apiDelete, apiGet, apiPut, isApiSuccess, isTransientFailure, type ApiResponse } from '../lib/apiClient';
import { attemptKey, sharesToMake, type ShareCircle } from '../lib/avatarShares';
import { base64ToBytes, bytesToBase64 } from '../lib/base64Utils';
import { canonicalIdOrNull, circleIdFromServer, sameId } from '../lib/canonicalId';
import { isReceivablePicture } from '../lib/jpeg';
import { isPhotoHidden, setPhotoHidden } from '../lib/memberHiddenPhoto';
import { newChangeId } from '../lib/pending/model';
import { PictureCache } from '../lib/pictureCache';

const API = '/api/v1';

/** The pictures of other people kept at once. */
export const MAX_PICTURES = 100;
/** Circles in one save (the server's limit; a paid account may be in more): the share check after it brings the rest. */
const MAX_SHARES_PER_SAVE = 50;
/** The largest ciphertext, 131072 bytes, in base64: a longer one is refused before it is read. */
const MAX_CIPHERTEXT_BASE64 = Math.ceil(131_072 / 3) * 4;
/** A picture is up to 170 KB on the wire: a slow connection gets longer than the client's 30 s. */
const SAVE_TIMEOUT_MS = 60_000;
/** Pictures opened at the same time. */
const AT_ONCE = 4;
/** This account's own picture is read again at most this often because a roster disagrees. */
const REREAD_GAP_MS = 60_000;
/** A picture that didn't open with the keys held is asked for again this much later: its owner may have shared it anew. */
const REOPEN_GAP_MS = 120_000;

/** GET /api/v1/avatar (routes/avatars.rs OwnAvatarResponse). */
interface OwnAvatarApi {
  avatar_id: string;
  ciphertext: string;
  nonce: string;
  owner_wrapped_key: string;
  owner_wrap_nonce: string;
  updated_at: string;
  shares: Array<{ circle_id: string; key_version: number }>;
}

/** One share as PUT /api/v1/avatar and PUT .../avatar-share take it (AvatarShareRequest, PutShareRequest). */
interface ShareApi {
  wrapped_key: string;
  nonce: string;
  key_version: number;
}

/** GET /api/v1/circles/{id}/avatars (CircleAvatarRow). */
interface CircleAvatarApi extends ShareApi {
  user_id: string;
  avatar_id: string;
}

/** GET /api/v1/circles/{id}/members/{user}/avatar (AvatarBlobResponse). */
interface AvatarBlobApi {
  avatar_id: string;
  ciphertext: string;
  nonce: string;
}

/** A roster's row, as far as pictures go. */
export interface PictureRow {
  userId: string;
  /** The picture they share with the circle, or null for none. */
  avatarId: string | null;
}

export interface AvatarDeps {
  /** The signed-in account, or undefined. */
  currentUserId: () => string | undefined;
  /** The account's circles, as the circle list shows them. */
  circles: () => readonly ShareCircle[];
  /** Whether the browser decodes a picture. */
  decodes: (picture: Blob) => Promise<boolean>;
}

async function browserDecodes(picture: Blob): Promise<boolean> {
  if (typeof createImageBitmap !== 'function') return true;
  try {
    (await createImageBitmap(picture)).close();
    return true;
  } catch {
    return false;
  }
}

const deps: AvatarDeps = { currentUserId: () => undefined, circles: () => [], decodes: browserDecodes };

/** Wire the store into the app (App.tsx): the account and its circles. */
export function configureAvatars(given: Partial<AvatarDeps>): void {
  Object.assign(deps, given);
}

/** This account's picture, as this page holds it. */
interface OwnPicture {
  avatarId: string;
  /** The picture's key and the picture, once they opened here. */
  keyHex: string | null;
  url: string | null;
  /** The circles the server holds a wrap for, and the version each is under. */
  shares: Map<string, number>;
  /** As served, until it opens: the personal key may still be on its way. */
  sealed: OwnAvatarApi | null;
}

function createAvatarsStore() {
  // Moves with every change of what is shown: what reads a picture reads this.
  const [revision, setRevision] = createSignal(0);
  const changed = (): void => void setRevision((n) => n + 1);

  // An answer that comes back after a reset is nobody's here.
  let session = 0;
  /**
   * The account everything below is about. Another one starts from nothing
   * (`enter`) and is shown none of it meanwhile (`heldForMe`), whether or not
   * the sign-in between them called `reset`.
   */
  let account: string | null = null;
  /** Undefined: not read yet. Null: none. */
  let own: OwnPicture | null | undefined;
  /** Whether it has been asked for: only then does a failed read try again by itself. */
  let ownWanted = false;
  let saving = false;
  /** Moves when this page saves or removes it: a read asked for before that says nothing about it. */
  let ownChanges = 0;
  let ownReadAt = 0;

  /** The picture each person shares, by the last roster that listed them. */
  const avatarIdOf = new Map<string, string>();
  /** The roster on screen. */
  let roster: { circleId: string; rows: PictureRow[] } | null = null;
  const revoke = (url: string): void => URL.revokeObjectURL(url);
  /**
   * By `person|picture`, never by the picture alone: what was opened as one
   * person's is not another's, whatever id the server lists for them.
   */
  const pictures = new PictureCache(MAX_PICTURES, revoke);
  const pictureKey = (userId: string, avatarId: string): string => `${userId}|${avatarId}`;
  /** Not opened with the keys held (`circle|person|picture`), and when to try again; at once when the circle's keys move. */
  const unopened = new Map<string, number>();
  /** Opened, and nothing this app shows (or not what was shared; `person|picture`): never again in this session. */
  const unusable = new Set<string>();

  /** What the share check was refused (`attemptKey`). What was taken is in the picture's `shares`. */
  const tried = new Set<string>();

  const meNow = (): string | null => canonicalIdOrNull(untrack(deps.currentUserId));

  /** The signed-in account, with all that is held here its own; null with nobody signed in. */
  const enter = (): string | null => {
    const me = meNow();
    if (me !== null && me !== account) {
      if (account !== null) reset();
      account = me;
    }
    return me;
  };

  /** Whether what is held here is the signed-in account's to see. */
  const heldForMe = (): boolean => account !== null && sameId(account, deps.currentUserId());

  /** Bytes that opened, as something to show; null for anything but a small JPEG the browser decodes. */
  const toUrl = async (bytes: Uint8Array): Promise<string | null> => {
    if (!isReceivablePicture(bytes)) return null;
    const blob = new Blob([bytes as BlobPart], { type: 'image/jpeg' });
    const decodes = await deps.decodes(blob).catch(() => false);
    return decodes ? URL.createObjectURL(blob) : null;
  };

  /** A sealed picture opened with its key; null when it doesn't open as this owner's, or is no picture. */
  const openToUrl = async (keyHex: string, ownerId: string, avatarId: string, blob: AvatarBlobApi): Promise<string | null> => {
    if (typeof blob.ciphertext !== 'string' || blob.ciphertext.length > MAX_CIPHERTEXT_BASE64) return null;
    let bytes: Uint8Array;
    try {
      bytes = openAvatar(keyHex, ownerId, avatarId, base64ToBytes(blob.nonce), base64ToBytes(blob.ciphertext));
    } catch {
      return null;
    }
    return toUrl(bytes);
  };

  // ---------------------------------------------------------------------------
  // This account's own picture
  // ---------------------------------------------------------------------------

  const setOwn = (next: OwnPicture | null): void => {
    const before = own?.url ?? null;
    own = next;
    if (before !== null && before !== next?.url) revoke(before);
    changed();
  };

  /** Open the picture as served, with the personal keys held. Not with these: later, when more are. */
  const openOwn = async (): Promise<void> => {
    const me = enter();
    const mine = own;
    if (!mine?.sealed || !me) return;
    const s = session;
    let keyHex: string;
    try {
      keyHex = unwrapAvatarKeyForSelf(me, mine.avatarId, base64ToBytes(mine.sealed.owner_wrap_nonce), base64ToBytes(mine.sealed.owner_wrapped_key));
    } catch {
      return;
    }
    const url = await openToUrl(keyHex, me, mine.avatarId, mine.sealed);
    if (s !== session || own !== mine || mine.url !== null) {
      if (url !== null) revoke(url);
      return;
    }
    if (url === null) return;
    mine.keyHex = keyHex;
    mine.url = url;
    mine.sealed = null;
    changed();
    void ensureAvatarShares();
  };

  const sharesOf = (rows: OwnAvatarApi['shares'] | undefined): Map<string, number> => {
    const out = new Map<string, number>();
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = circleIdFromServer(row?.circle_id);
      if (id && Number.isInteger(row.key_version)) out.set(id, row.key_version);
    }
    return out;
  };

  /** The picture the server holds for this account, as it answered. */
  const adopt = async (served: OwnAvatarApi): Promise<void> => {
    const avatarId = canonicalIdOrNull(served.avatar_id);
    if (!avatarId) return;
    const shares = sharesOf(served.shares);
    if (own && own.avatarId === avatarId) {
      // The same picture: only where it is shared can have changed.
      own.shares = shares;
      if (own.sealed) own.sealed = served;
    } else {
      setOwn({ avatarId, keyHex: null, url: null, shares, sealed: served });
    }
    if (own?.sealed) await openOwn();
    else void ensureAvatarShares();
  };

  let loading: Promise<void> | null = null;

  /**
   * Read this account's picture: once per session (a read that failed is tried
   * again on the next call), or again when `again`. Called when the personal
   * key is in use here, which opens it.
   */
  const loadOwn = (again = false): Promise<void> => {
    if (!enter()) return Promise.resolve();
    if (loading) return loading;
    ownWanted = true;
    if (own !== undefined && !again) return openOwn();
    const s = session;
    const at = ownChanges;
    const run: Promise<void> = (async () => {
      const res = await apiGet<OwnAvatarApi>(`${API}/avatar`);
      if (s !== session || at !== ownChanges) return;
      ownReadAt = Date.now();
      if (isApiSuccess(res)) await adopt(res.data);
      else if (res.status === 404) setOwn(null);
    })()
      .catch((e) => console.warn('[avatars] reading the own picture failed:', e instanceof Error ? e.name : 'error'))
      .finally(() => {
        if (loading === run) loading = null;
      });
    loading = run;
    return run;
  };

  /**
   * A save or a removal got no answer, or a busy or failing server's: what the
   * server did isn't known. A 4xx is an answer, and stands. This page's picture
   * is read again, after a read that was already out (it was asked for before).
   */
  const readBack = <T,>(res: ApiResponse<T>): void => {
    if (!isTransientFailure(res)) return;
    ownChanges++;
    void (loading ?? Promise.resolve()).then(() => loadOwn(true));
  };

  /** The picture's key for one circle, under the key in use there; null with none in use. */
  const wrapFor = (circleId: string, keyHex: string, me: string, avatarId: string): AvatarKeyWrap | null => {
    try {
      return wrapAvatarKeyForCircle(circleId, keyHex, me, avatarId);
    } catch {
      return null;
    }
  };

  const shareOf = (wrap: AvatarKeyWrap): ShareApi => ({
    wrapped_key: bytesToBase64(wrap.wrapped),
    nonce: bytesToBase64(wrap.nonce),
    key_version: wrap.keyVersion,
  });

  /** The version this browser seals under in a circle: the gate this account's encrypted name goes through. */
  const versionInUse = (circleId: string): number | null => (hasCircleKeyInUse(circleId) ? getActiveKeyVersion(circleId) : null);

  /**
   * Save a new picture (a JPEG from lib/avatarPhoto), replacing any other: a
   * new id and a new key, sealed, wrapped for this account and for the circles
   * whose key is in use here (the first 50 by id; the share check, run right
   * after, has the rest). False when it isn't saved; nothing changes then.
   */
  const setPicture = async (jpeg: Uint8Array): Promise<boolean> => {
    const me = enter();
    if (!me || saving) return false;
    const s = session;
    saving = true;
    let url: string | null = null;
    try {
      url = await toUrl(jpeg);
      if (url === null) return false;
      const avatarId = newChangeId();
      const keyHex = generateAvatarKey();
      const sealed = sealAvatar(keyHex, me, avatarId, jpeg);
      const forOwner = wrapAvatarKeyForSelf(keyHex, me, avatarId);
      const shares = new Map<string, number>();
      const shareRows: Array<ShareApi & { circle_id: string }> = [];
      const wanted = sharesToMake({ avatarId, circles: untrack(deps.circles), versionInUse, shared: shares, tried: new Set() });
      for (const { circleId } of wanted) {
        if (shareRows.length === MAX_SHARES_PER_SAVE) break;
        const wrap = wrapFor(circleId, keyHex, me, avatarId);
        if (!wrap) continue;
        shareRows.push({ circle_id: circleId, ...shareOf(wrap) });
        shares.set(circleId, wrap.keyVersion);
      }
      const picture = {
        avatar_id: avatarId,
        ciphertext: bytesToBase64(sealed.ciphertext),
        nonce: bytesToBase64(sealed.nonce),
        owner_wrapped_key: bytesToBase64(forOwner.wrapped),
        owner_wrap_nonce: bytesToBase64(forOwner.nonce),
      };
      let res = await apiPut(`${API}/avatar`, { ...picture, shares: shareRows }, { timeout: SAVE_TIMEOUT_MS });
      if (!isApiSuccess(res) && s === session && shareRows.length > 0 && (res.status === 404 || res.status === 400)) {
        // One of the circles isn't this account's any more, or isn't where this
        // browser has it: the picture goes alone, and the share check asks for
        // each circle by itself.
        shares.clear();
        res = await apiPut(`${API}/avatar`, { ...picture, shares: [] }, { timeout: SAVE_TIMEOUT_MS });
      }
      if (s !== session) return false;
      if (!isApiSuccess(res)) {
        readBack(res);
        return false;
      }
      ownChanges++;
      setOwn({ avatarId, keyHex, url, shares, sealed: null });
      url = null;
      void ensureAvatarShares();
      return true;
    } catch (e) {
      console.warn('[avatars] the picture was not saved:', e instanceof Error ? e.name : 'error');
      return false;
    } finally {
      if (url !== null) revoke(url);
      if (s === session) saving = false;
    }
  };

  /** Remove this account's picture. False when the server didn't take it. */
  const removePicture = async (): Promise<boolean> => {
    if (!enter()) return false;
    const s = session;
    const res = await apiDelete(`${API}/avatar`);
    if (s !== session) return false;
    if (!isApiSuccess(res)) {
      readBack(res);
      return false;
    }
    ownChanges++;
    setOwn(null);
    return true;
  };

  // ---------------------------------------------------------------------------
  // The share check
  // ---------------------------------------------------------------------------

  /** A circle that isn't listed any more: joined again, it starts with no wrap (the server deleted it). */
  const forgetLeftCircles = (mine: OwnPicture, circles: readonly ShareCircle[]): void => {
    if (circles.length === 0) return;
    const listed = new Set(circles.map((c) => c.id));
    for (const id of Array.from(mine.shares.keys())) {
      if (listed.has(id)) continue;
      mine.shares.delete(id);
    }
    for (const attempt of Array.from(tried)) {
      const [, circleId] = attempt.split('|');
      if (!listed.has(circleId)) tried.delete(attempt);
    }
  };

  const checkShares = async (s: number): Promise<void> => {
    // An earlier read that got no answer.
    if (own === undefined && ownWanted) await loadOwn();
    const me = enter();
    const mine = own;
    if (s !== session || !mine?.keyHex || !me) return;
    const circles = untrack(deps.circles);
    forgetLeftCircles(mine, circles);
    let readAgain = false;
    for (const { circleId } of sharesToMake({ avatarId: mine.avatarId, circles, versionInUse, shared: mine.shares, tried })) {
      const wrap = wrapFor(circleId, mine.keyHex, me, mine.avatarId);
      if (!wrap) continue;
      const res = await apiPut(`${API}/circles/${circleId}/avatar-share`, { avatar_id: mine.avatarId, ...shareOf(wrap) });
      if (s !== session || own !== mine) return;
      if (isApiSuccess(res)) {
        mine.shares.set(circleId, wrap.keyVersion);
      } else if (!isTransientFailure(res)) {
        // An answer about this wrap (a newer one stands, not in the circle any
        // more): not tried again. No answer, or a busy server: on the next call.
        tried.add(attemptKey(mine.avatarId, circleId, wrap.keyVersion));
        // Or this picture isn't the account's any more (another device changed it).
        if (res.status === 404) readAgain = true;
      }
    }
    if (readAgain) await loadOwn(true);
  };

  let checking: Promise<void> | null = null;
  let checkAgain = false;

  /**
   * Wrap this account's picture for every circle that needs it. Cheap when
   * there is nothing to do; one run at a time (asked for during one, it runs
   * once more after it); never throws.
   */
  const ensureAvatarShares = (): Promise<void> => {
    enter();
    if (checking) {
      checkAgain = true;
      return checking;
    }
    const s = session;
    const run: Promise<void> = (async () => {
      do {
        checkAgain = false;
        await checkShares(s);
      } while (checkAgain && s === session);
    })()
      .catch((e) => console.warn('[avatars] the share check failed:', e instanceof Error ? e.name : 'error'))
      .finally(() => {
        if (checking !== run) return;
        checking = null;
        // Asked for after the last round had looked.
        if (checkAgain) void ensureAvatarShares();
      });
    checking = run;
    return run;
  };

  // ---------------------------------------------------------------------------
  // Other people's pictures
  // ---------------------------------------------------------------------------

  const hiddenHere = (userId: string): boolean => isPhotoHidden(meNow(), userId);

  const unopenedKey = (circleId: string, userId: string, avatarId: string): string => `${circleId}|${pictureKey(userId, avatarId)}`;
  const waitsToOpen = (circleId: string, userId: string, avatarId: string): boolean =>
    (unopened.get(unopenedKey(circleId, userId, avatarId)) ?? 0) > Date.now();

  /** The person's picture changed or went: the one before goes from memory. */
  const setAvatarId = (userId: string, avatarId: string | null): boolean => {
    const before = avatarIdOf.get(userId) ?? null;
    if (before === avatarId) return false;
    if (avatarId === null) avatarIdOf.delete(userId);
    else avatarIdOf.set(userId, avatarId);
    if (before !== null) pictures.drop(pictureKey(userId, before));
    return true;
  };

  const openShared = async (circleId: string, userId: string, avatarId: string, share: CircleAvatarApi, s: number): Promise<void> => {
    let keyHex: string;
    try {
      keyHex = unwrapAvatarKeyForCircle(circleId, share.key_version, userId, avatarId, base64ToBytes(share.nonce), base64ToBytes(share.wrapped_key));
    } catch {
      unopened.set(unopenedKey(circleId, userId, avatarId), Date.now() + REOPEN_GAP_MS);
      return;
    }
    const res = await apiGet<AvatarBlobApi>(`${API}/circles/${circleId}/members/${userId}/avatar`);
    if (s !== session) return;
    // Not answered, not shared any more, or replaced since: the next roster says.
    if (!isApiSuccess(res) || !sameId(res.data?.avatar_id, avatarId)) return;
    const url = await openToUrl(keyHex, userId, avatarId, res.data);
    if (url === null) {
      if (s === session) unusable.add(pictureKey(userId, avatarId));
      return;
    }
    if (s !== session || avatarIdOf.get(userId) !== avatarId || hiddenHere(userId)) {
      revoke(url);
      return;
    }
    pictures.put(pictureKey(userId, avatarId), url);
    changed();
  };

  /** The roster's pictures that aren't here: the circle's wraps once, then each picture. */
  const fetchMissing = async (s: number): Promise<void> => {
    const me = enter();
    if (!roster || !me) return;
    const { circleId, rows } = roster;
    const missing = rows.filter(
      (r): r is { userId: string; avatarId: string } =>
        r.avatarId !== null && r.userId !== me && !pictures.has(pictureKey(r.userId, r.avatarId)) && !unusable.has(pictureKey(r.userId, r.avatarId))
        && !waitsToOpen(circleId, r.userId, r.avatarId) && !hiddenHere(r.userId),
    );
    if (missing.length === 0) return;
    const res = await apiGet<CircleAvatarApi[]>(`${API}/circles/${circleId}/avatars`);
    if (s !== session || !isApiSuccess(res) || !Array.isArray(res.data)) return;
    const shareOfUser = new Map<string, CircleAvatarApi>();
    for (const share of res.data) {
      const id = canonicalIdOrNull(share?.user_id);
      if (id) shareOfUser.set(id, share);
    }
    const queue = missing.flatMap((r) => {
      const share = shareOfUser.get(r.userId);
      // The roster, the wraps and the picture all name the same one, or nothing
      // is drawn. Replaced in between: the next roster names the new one.
      return share && sameId(share.avatar_id, r.avatarId) ? [{ ...r, share }] : [];
    });
    await Promise.all(
      Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
        // Another circle opened meanwhile: its pictures come first.
        for (let next = queue.shift(); next && s === session && roster?.circleId === circleId; next = queue.shift()) {
          await openShared(circleId, next.userId, next.avatarId, next.share, s);
        }
      }),
    );
  };

  let fetching: Promise<void> | null = null;
  let fetchAgain = false;

  const fetchPictures = (): Promise<void> => {
    if (fetching) {
      fetchAgain = true;
      return fetching;
    }
    const s = session;
    const run: Promise<void> = (async () => {
      do {
        fetchAgain = false;
        await fetchMissing(s);
      } while (fetchAgain && s === session);
    })()
      .catch((e) => console.warn('[avatars] reading the circle\'s pictures failed:', e instanceof Error ? e.name : 'error'))
      .finally(() => {
        if (fetching !== run) return;
        fetching = null;
        if (fetchAgain) void fetchPictures();
      });
    fetching = run;
    return run;
  };

  /**
   * My own row in a roster disagrees with what this page holds (another device
   * changed the picture, or the circle's wrap went): read it again, at most
   * once a minute.
   */
  const noteOwnRow = (circleId: string, listed: string | null): void => {
    if (own === undefined || saving) return;
    const agrees = listed === null ? !own?.shares.has(circleId) : own?.avatarId === listed;
    if (agrees || Date.now() - ownReadAt < REREAD_GAP_MS) return;
    void loadOwn(true);
  };

  /**
   * A circle's roster as it is shown (only the members this browser confirms):
   * whose picture each row names. What isn't here yet is fetched.
   */
  const noteRoster = (circleId: string, rows: readonly PictureRow[]): void =>
    untrack(() => {
      const circle = circleIdFromServer(circleId);
      const me = enter();
      if (!circle || !me) return;
      // Each person once, by their last row.
      const byPerson = new Map<string, PictureRow>();
      for (const row of rows) {
        const userId = canonicalIdOrNull(row.userId);
        if (userId) byPerson.set(userId, { userId, avatarId: canonicalIdOrNull(row.avatarId) });
      }
      const listed = Array.from(byPerson.values());
      roster = { circleId: circle, rows: listed };
      let moved = false;
      for (const row of listed) {
        if (row.userId === me) {
          noteOwnRow(circle, row.avatarId);
          continue;
        }
        moved = setAvatarId(row.userId, row.avatarId) || moved;
        if (row.avatarId !== null) pictures.touch(pictureKey(row.userId, row.avatarId));
      }
      if (moved) changed();
      void fetchPictures();
    });

  /**
   * Keys arrived for these circles (or the personal key did): what didn't open
   * is tried again, and what this account shares is checked.
   */
  const keysImported = (circleIds: Iterable<string>): void => {
    if (!enter()) return;
    const moved = new Set(Array.from(circleIds, (id) => canonicalIdOrNull(id)));
    let again = false;
    for (const key of Array.from(unopened.keys())) {
      if (!moved.has(key.split('|')[0])) continue;
      unopened.delete(key);
      again = true;
    }
    if (again) void fetchPictures();
    if (own?.sealed) void openOwn();
    void ensureAvatarShares();
  };

  /** Hide a member's picture from this account on this browser, or show it again. */
  const setHidden = (userId: string, hide: boolean): void => {
    const id = canonicalIdOrNull(userId);
    if (!id) return;
    setPhotoHidden(meNow(), id, hide);
    const avatarId = avatarIdOf.get(id);
    if (hide && avatarId !== undefined) pictures.drop(pictureKey(id, avatarId));
    changed();
    if (!hide) void fetchPictures();
  };

  // ---------------------------------------------------------------------------
  // What is shown
  // ---------------------------------------------------------------------------

  /** This account's picture, or null: none, not read yet, or not opened here. */
  const ownPictureUrl = (): string | null => {
    revision();
    return heldForMe() ? own?.url ?? null : null;
  };

  /** Whether this account has a picture, opened here or not. */
  const hasOwnPicture = (): boolean => {
    revision();
    return heldForMe() && !!own;
  };

  /** Whether this account hid the member's picture. */
  const isHidden = (userId: string): boolean => {
    revision();
    return isPhotoHidden(deps.currentUserId(), userId);
  };

  /** The picture to draw for a person, or null for their initials. */
  const pictureUrlOf = (userId: string | null | undefined): string | null => {
    revision();
    const id = canonicalIdOrNull(userId);
    if (!id || !heldForMe()) return null;
    if (id === account) return own?.url ?? null;
    const avatarId = avatarIdOf.get(id);
    return avatarId === undefined || isPhotoHidden(deps.currentUserId(), id) ? null : pictures.get(pictureKey(id, avatarId));
  };

  /** Another person's picture as drawn here, and its id: what a report about it names and copies. */
  const shownPictureOf = (userId: string | null | undefined): { avatarId: string; url: string } | null => {
    revision();
    const id = canonicalIdOrNull(userId);
    if (!id || !heldForMe() || id === account) return null;
    const avatarId = avatarIdOf.get(id);
    if (avatarId === undefined || isPhotoHidden(deps.currentUserId(), id)) return null;
    const url = pictures.get(pictureKey(id, avatarId));
    return url ? { avatarId, url } : null;
  };

  /** A sign-out, a session that ended, another account: every picture goes, and whatever is on its way. */
  const reset = (): void => {
    session++;
    account = null;
    pictures.clear();
    if (own?.url) revoke(own.url);
    own = undefined;
    ownWanted = false;
    saving = false;
    ownReadAt = 0;
    avatarIdOf.clear();
    roster = null;
    unopened.clear();
    unusable.clear();
    tried.clear();
    loading = null;
    checking = null;
    checkAgain = false;
    fetching = null;
    fetchAgain = false;
    changed();
  };

  return {
    /** Moves with every change of a picture shown; read it to follow them all. */
    revision,
    ownPictureUrl,
    hasOwnPicture,
    pictureUrlOf,
    shownPictureOf,
    isHidden,
    setHidden,

    loadOwn,
    setPicture,
    removePicture,
    ensureAvatarShares,
    keysImported,
    noteRoster,
    reset,
  };
}

// Export singleton store
export const avatarsStore = createRoot(createAvatarsStore);
