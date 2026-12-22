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
 * "Needs attention" on the web: a member asked their circle to check on them.
 *
 * On the web such an alert stays on screen until it is acknowledged, with
 * Acknowledge and View on map. This store opens an alert only through the
 * receivers' rules both phone apps use:
 *
 * - Current: who asked, when, and where all open under the circle's key in use
 *   here. Sticky: this browser saw that exact payload current (a mark kept
 *   across reloads, `lib/attentionMarks`), and no roster since showed the
 *   raiser gone from the circle. Neither: history, never an alarm.
 * - A field that won't open, or opened under a key above the one in use, may
 *   be sealed under a key this browser hasn't got yet (another member rotated;
 *   nothing pushes that): one bounded key read, then judged again. A read that
 *   failed, or a browser still behind, leaves it "can't check", never hidden:
 *   its row then still toasts, unnamed (the phones' generic alarm).
 * - Older than a day by its own sealed time: genuine, but no alarm (the phones'
 *   MAX_SOS_ALARM_AGE_MS, sw.js `sosTooOldToShow`).
 * - Named only when current or sticky; the name itself from the confirmed roster.
 *
 * What the page does with it:
 * - `GET /api/v1/sos/active` at start and on the bell's 30 s poll, so a page
 *   opened late still shows it. A failed read changes nothing: a network error
 *   must never take a live alert off the screen.
 * - The banner shows the alarming alerts nobody here has acknowledged or
 *   dismissed (`acknowledged_by_me` / `dismissed_by_me`; dismissed ones are
 *   listed on purpose: hiding them is the client's job). It goes on
 *   Acknowledge, on a "resolved" row, or when the alert leaves /active.
 * - Acknowledge is `POST /api/v1/sos/{id}/acknowledge` (membership only,
 *   idempotent; the raiser is told once). Raising stays phone-only. No receipt
 *   is sent: `POST /sos/{id}/receipt` is the push handlers', and this is a poll.
 * - The position is the one the raiser's phone last
 *   sealed: a fix with its own time and accuracy, or a marker while it has
 *   none. The phone may seal a newer one while the alert is open; the banner's
 *   row and the map's pin follow the alert by id, and an alert acknowledged
 *   here gets a quiet toast instead (`onLocationUpdated`).
 *
 * Opening is injected (`configureNeedsAttention`, wired by
 * stores/namedNotifications.ts), as the place-alert evaluator's naming is:
 * importing the crypto and circle stores here would close a module cycle
 * (locations.ts clears this store at sign-out).
 */
import { createSignal } from 'solid-js';
import { apiGet, apiPost, isApiSuccess } from '../lib/apiClient';
import {
  MAX_ALARM_AGE_MS,
  MAX_HASHES,
  emptyMarks,
  payloadHash,
  readMarks,
  removeMarks,
  writeMarks,
  type AttentionMarks,
} from '../lib/attentionMarks';
import { canonicalIdOrNull, circleIdFromServer, sameId } from '../lib/canonicalId';
import { errorLine } from '../lib/errorLine';

export { MAX_ALARM_AGE_MS };

interface SealedBlob {
  nonce: string;
  ciphertext: string;
}

/** One alert as `GET /api/v1/sos/active` and `GET /api/v1/sos/{id}` serve it. */
export interface AttentionApi {
  id: string;
  circle_id: string;
  encrypted_location: SealedBlob;
  encrypted_device_state?: SealedBlob | null;
  status: string;
  encrypted_user_id: SealedBlob;
  encrypted_device_id?: SealedBlob;
  day_bucket?: number;
  encrypted_timestamp?: SealedBlob;
  resolved_day_bucket?: number | null;
  acknowledged_by_me?: boolean;
  dismissed_by_me?: boolean;
  dismissed_at?: string | null;
  acknowledgment_count?: number;
}

export interface AttentionPoint {
  lat: number;
  lng: number;
  /**
   * When the raiser's phone took this fix (ms): the position's own time. The
   * phones seal the fix's capture time there; older apps sealed the time
   * they asked. Null when it has none.
   */
  fixAt: number | null;
  /** How close the fix is, in metres: the position's own accuracy. Null when unknown. */
  accuracy: number | null;
}

/**
 * What an alert's position field holds when it went out without a position:
 * the raiser's phone is still getting one (`pending`), or can't send one
 * (`unavail`). Nothing is drawn for it.
 */
export type AttentionMarker = 'pending' | 'unavail';

/**
 * The two markers, byte for byte: 22 bytes, the length of a packed
 * position with accuracy, so the server can't tell them from one. Anything
 * else that isn't a position is garbage.
 */
const MARKERS = new Map<string, AttentionMarker>([
  ['{"position":"pending"}', 'pending'],
  ['{"position":"unavail"}', 'unavail'],
]);

/**
 * What an alert is to this page:
 * - `alarming`: genuine and under a day old: the banner.
 * - `quiet`: genuine, older than a day by its sealed time: no alarm.
 * - `cantCheck`: may be sealed under a key not here yet: no banner, and its
 *   row still toasts, unnamed.
 * - `hidden`: opened under older keys only (history), or nothing opens it
 *   with this browser's keys up to date.
 * - `ended`: no longer active.
 */
export type AttentionVerdict = 'alarming' | 'quiet' | 'cantCheck' | 'hidden' | 'ended';

export interface AttentionAlert {
  id: string;
  circleId: string;
  /** Who asked, when the rules allow naming them (current or sticky); null otherwise. */
  raiserId: string | null;
  /**
   * Where they are, as their phone last sealed it, for a genuine alert; null
   * otherwise. Their phone may seal a newer one while the alert is open.
   */
  point: AttentionPoint | null;
  /** The position it went out without, for a genuine alert with no point; null otherwise. */
  marker: AttentionMarker | null;
  /** When they asked (ms), from its own sealed time, for a genuine alert; null otherwise. */
  askedAt: number | null;
  verdict: AttentionVerdict;
  acknowledgedByMe: boolean;
  dismissedByMe: boolean;
}

/** A sealed field as opened here, with the circle-key version that opened it. */
export interface OpenedField {
  text: string;
  keyVersion: number;
}

interface Deps {
  currentUserId?: () => string | null;
  /** Open a sealed field with the circle's keys (`decryptDataV2Opened`); null when it won't. */
  openField?: (circleId: string, blob: SealedBlob, fieldTag: string) => OpenedField | null;
  /** The version this browser seals the circle under (`getActiveKeyVersion`); null when it has none: behind. */
  activeVersion?: (circleId: string) => number | null;
  /** Whether the raiser is a member this browser shows in that circle: true, false, or null for "no pass yet". */
  isShownMember?: (circleId: string, userId: string) => boolean | null;
  /**
   * Read the circle keys once, bounded by the caller (one read a minute):
   * true when the latest read, this one or one within the minute, answered.
   */
  readKeys?: () => Promise<boolean>;
  /** Have the raiser's name ready (the roster read again once on a miss). */
  warmName?: (circleId: string, userId: string) => void;
  /** Where the marks are kept (`lib/attentionMarks`); the browser's localStorage unless a test says otherwise. */
  storage?: () => Storage | null;
}

let deps: Deps = {};

export function configureNeedsAttention(next: Deps): void {
  deps = { ...deps, ...next };
}

const [alerts, setAlerts] = createSignal<AttentionAlert[]>([]);
const [failed, setFailed] = createSignal<Record<string, boolean>>({});
/** An alert the page should show on the map: a `?sos=` link, or a notification click. */
const [focusRequested, setFocusRequested] = createSignal<string | null>(null);
/** Acknowledged from this page: kept so, even if a read sent before the answer lists it unacknowledged. */
const acknowledgedHere = new Set<string>();
/** Who asked, per alert, once read (the bell asks once per alert, not once per row). */
const raisers = new Map<string, Promise<string | null>>();
/** Told of a newer position for an alert acknowledged from this page (`onLocationUpdated`). */
const updateListeners = new Set<(alert: AttentionAlert) => void>();
let reading: Promise<void> | null = null;

/**
 * The marks (`lib/attentionMarks`), for the signed-in account: seen current
 * (what makes an alert sticky after a key change), ended by a "resolved" row,
 * and its raiser shown gone. Kept across reloads; loaded once per account.
 */
let held: { account: string | null; marks: AttentionMarks } | null = null;

function storage(): Storage | null {
  try {
    if (deps.storage) return deps.storage();
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function account(): string | null {
  try {
    return canonicalIdOrNull(deps.currentUserId?.() ?? null);
  } catch {
    return null;
  }
}

function marks(now: number = Date.now()): AttentionMarks {
  const who = account();
  if (!held || held.account !== who) {
    held = { account: who, marks: who ? readMarks(storage(), who, now) : emptyMarks() };
  }
  return held.marks;
}

function keepMarks(): void {
  if (held?.account) writeMarks(storage(), held.account, held.marks);
}

function markSeenCurrent(id: string, hash: string, at: number): void {
  const m = marks();
  const entry = m.seen[id];
  if (entry?.hashes.includes(hash) && entry.at >= at) return;
  const hashes = entry?.hashes.includes(hash) ? entry.hashes : [...(entry?.hashes ?? []), hash].slice(-MAX_HASHES);
  m.seen[id] = { hashes, at: Math.max(entry?.at ?? 0, at) };
  keepMarks();
}

function markOnce(set: 'ended' | 'rosterEnded', id: string, at: number): void {
  const m = marks();
  if (m[set][id] !== undefined) return;
  m[set][id] = at;
  keepMarks();
}

/**
 * A point from an opened location's JSON (`plaintextToString` turns the packed
 * form into `{latitude, longitude, timestamp, accuracy, …}`), with the fix's
 * own time and accuracy. Null for anything without finite coordinates on the
 * globe.
 */
export function pointFromLocationJson(json: string): AttentionPoint | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;
  const lat = Number(p.latitude ?? p.lat);
  const lng = Number(p.longitude ?? p.lng ?? p.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const at = p.timestamp;
  const accuracy = p.accuracy;
  return {
    lat,
    lng,
    fixAt: typeof at === 'number' && Number.isSafeInteger(at) && at > 0 ? at : null,
    accuracy: typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null,
  };
}

/**
 * The marker an opened location field holds instead of a position: its text
 * byte-equal to one of the two. Null for anything else, a position
 * included.
 */
export function markerFromLocationText(text: string): AttentionMarker | null {
  return MARKERS.get(text) ?? null;
}

/**
 * How long a raiser's phone tries for a position after they asked (10
 * minutes), and a margin: from then on, a marker still "pending" never gets
 * one (a phone that died, or stayed offline), so it reads as "unavail".
 * Counted from the alert's own sealed time against this browser's clock: a
 * skewed clock moves the switch by the skew, for display only.
 */
export const PENDING_GIVES_UP_MS = (10 + 2) * 60_000;

/**
 * Whether `now` holds a newer position than `was`: a point where there was a
 * marker, or another fix. Both genuine: an alert that only opened again after
 * a key change moved nowhere.
 */
export function positionMoved(was: AttentionAlert, now: AttentionAlert): boolean {
  if (!now.point || (!was.point && !was.marker)) return false;
  const p = was.point;
  return !p
    || p.lat !== now.point.lat
    || p.lng !== now.point.lng
    || p.fixAt !== now.point.fixAt
    || p.accuracy !== now.point.accuracy;
}

/**
 * The receivers' rules, the same as on the phones (track-android
 * SosJudge.verdict and SosRepository.judgedAfterRefresh). `keysRead`: null
 * before this pass read the keys, else whether that read answered.
 */
export function judgeAttention(
  f: { active: boolean; current: boolean; sticky: boolean; unopened: boolean; behind: boolean; keysRead: boolean | null; askedAt: number | null },
  now: number,
): AttentionVerdict {
  if (!f.active) return 'ended';
  if (!f.current && !f.sticky) {
    // Opened, and only under keys older than the one in use: history.
    if (!f.unopened && !f.behind) return 'hidden';
    // Keys read since, still not behind, and still nothing opens it: the rules stand.
    if (f.keysRead === true && !f.behind) return 'hidden';
    // It may be sealed under a key not here yet.
    return 'cantCheck';
  }
  // No time that opened: no age to bound, so never alarming.
  if (f.askedAt === null) return 'hidden';
  if (now - f.askedAt > MAX_ALARM_AGE_MS) return 'quiet';
  return 'alarming';
}

/** The alert's payload as served (`payloadHash`: the raiser id, position, time and device id, as the phones hash it). */
function payloadOf(row: AttentionApi): string {
  return payloadHash([row.encrypted_user_id, row.encrypted_location, row.encrypted_timestamp, row.encrypted_device_id]);
}

function opened(circleId: string, blob: SealedBlob | undefined | null, fieldTag: string): OpenedField | null {
  if (!blob || !deps.openField) return null;
  try {
    return deps.openField(circleId, blob, fieldTag);
  } catch {
    return null;
  }
}

/** An alert as this page can read it, by the rules; null for one naming no circle. */
export function toAlert(row: AttentionApi, now: number = Date.now(), keysRead: boolean | null = null): AttentionAlert | null {
  const circleId = circleIdFromServer(row.circle_id);
  const id = canonicalIdOrNull(row.id);
  if (!circleId || !id) return null;

  const user = opened(circleId, row.encrypted_user_id, 'user_id');
  const time = opened(circleId, row.encrypted_timestamp, 'timestamp');
  // Sealed by the phones' encryptLocation (v1 empty AAD); read as the SDK's decrypt_location does: v2 "location", then v1.
  const where = opened(circleId, row.encrypted_location, 'location');
  const raiser = user ? canonicalIdOrNull(user.text.trim()) : null;
  const askedAtNow = time && /^\d+$/.test(time.text.trim()) ? Number(time.text.trim()) : null;
  const pointNow = where ? pointFromLocationJson(where.text) : null;
  // No position: the raiser's phone sealed a marker, which opens as surely as a point does.
  const markerSealed = where && !pointNow ? markerFromLocationText(where.text) : null;

  let active: number | null = null;
  try {
    active = deps.activeVersion?.(circleId) ?? null;
  } catch {
    active = null;
  }
  const fields = [user, time, where];
  const unopened = fields.some((f) => f === null) || raiser === null || askedAtNow === null
    || (pointNow === null && markerSealed === null);
  const behind = active === null || fields.some((f) => f !== null && f.keyVersion > active!);
  const current = !unopened && active !== null && fields.every((f) => f!.keyVersion === active);

  // Sticky: this exact payload was seen current here (on this page or before
  // a reload), and no roster since showed its raiser gone. Its facts are what
  // opened now, under the older key the circle rotated away from.
  const payload = payloadOf(row);
  if (current) markSeenCurrent(id, payload, askedAtNow ?? now);
  const seenThis = marks(now).seen[id]?.hashes.includes(payload) === true;
  let shown: boolean | null = null;
  if (seenThis && raiser) {
    try {
      shown = deps.isShownMember?.(circleId, raiser) ?? null;
    } catch {
      shown = null;
    }
  }
  if (!current && seenThis && shown === false) markOnce('rosterEnded', id, askedAtNow ?? now);
  const sticky = !current && seenThis && shown !== false && marks(now).rosterEnded[id] === undefined;

  const genuine = current || sticky;
  const verdict = judgeAttention(
    { active: row.status === 'active', current, sticky, unopened, behind, keysRead, askedAt: genuine ? askedAtNow : null },
    now,
  );
  const markerNow = markerSealed === 'pending' && askedAtNow !== null && now - askedAtNow >= PENDING_GIVES_UP_MS
    ? 'unavail'
    : markerSealed;
  return {
    id,
    circleId,
    raiserId: genuine ? raiser : null,
    point: genuine ? pointNow : null,
    marker: genuine ? markerNow : null,
    askedAt: genuine ? askedAtNow : null,
    verdict,
    acknowledgedByMe: row.acknowledged_by_me === true || acknowledgedHere.has(id),
    dismissedByMe: row.dismissed_by_me === true,
  };
}

/**
 * The new list, keeping each alert object that didn't change: what reads one
 * (a banner row, the map's pin) then sees no change at all. The banner's rows
 * are keyed by id, so one that did change is updated in place, never rebuilt
 * and announced again (role="alert").
 */
function keepUnchanged(prev: AttentionAlert[], next: AttentionAlert[]): AttentionAlert[] {
  return next.map((a) => {
    const before = prev.find((b) => b.id === a.id);
    return before && JSON.stringify(before) === JSON.stringify(a) ? before : a;
  });
}

/** Read the active alerts and judge them. A failed read leaves what is shown as it is. */
function refresh(): Promise<void> {
  if (reading) return reading;
  reading = (async () => {
    try {
      const res = await apiGet<AttentionApi[]>('/api/v1/sos/active');
      if (!isApiSuccess(res) || !Array.isArray(res.data)) return;
      const rows = res.data;
      const judge = (keysRead: boolean | null) => rows
        .map((row) => toAlert(row, Date.now(), keysRead))
        .filter((a): a is AttentionAlert => a !== null && marks().ended[a.id] === undefined);
      let list = judge(null);
      // One bounded key read for alerts that may be sealed under a key not here yet, then judged again.
      if (list.some((a) => a.verdict === 'cantCheck') && deps.readKeys) {
        let answered = false;
        try {
          answered = await deps.readKeys();
        } catch {
          answered = false;
        }
        list = judge(answered);
      }
      const before = alerts();
      const next = keepUnchanged(before, list);
      setAlerts(next);
      for (const a of list) if (a.raiserId) deps.warmName?.(a.circleId, a.raiserId);
      // A newer position for an alert answered here: the banner no longer shows it.
      for (const a of next) {
        const was = before.find((b) => b.id === a.id);
        if (was && acknowledgedHere.has(a.id) && positionMoved(was, a)) {
          for (const listener of [...updateListeners]) {
            try {
              listener(a);
            } catch (err) {
              console.warn('[NeedsAttention] a location-updated listener failed:', errorLine(err));
            }
          }
        }
      }
    } catch (err) {
      console.warn('[NeedsAttention] could not read the active alerts:', errorLine(err));
    } finally {
      reading = null;
    }
  })();
  return reading;
}

/** The alerts to keep on screen: alarming, someone else's, not acknowledged or dismissed here. */
function showing(): AttentionAlert[] {
  const me = deps.currentUserId?.() ?? null;
  return alerts().filter((a) => a.verdict === 'alarming'
    && !a.acknowledgedByMe
    && !a.dismissedByMe
    && !(me && sameId(a.raiserId, me)));
}

/**
 * Whether the last read decided alert `id`: its row then needs no 5 s toast
 * (the banner has it, or the rules say no alarm). Not for one it can't check:
 * that row still toasts, unnamed, as the phones still ring.
 */
function holds(id: string): boolean {
  const key = canonicalIdOrNull(id);
  return !!key && alerts().some((a) => a.id === key && a.verdict !== 'cantCheck');
}

/** A "resolved" row for alert `id`: off the screen now, whatever a later read says. */
function close(id: string): void {
  const key = canonicalIdOrNull(id);
  if (!key) return;
  markOnce('ended', key, alerts().find((a) => a.id === key)?.askedAt ?? Date.now());
  setAlerts((prev) => prev.filter((a) => a.id !== key));
}

/** One alert, from the active list or by id (a deep link, a notification click); null when it can't be read. */
async function find(id: string): Promise<AttentionAlert | null> {
  const key = canonicalIdOrNull(id);
  if (!key) return null;
  const held = alerts().find((a) => a.id === key);
  if (held) return held;
  const res = await apiGet<AttentionApi>(`/api/v1/sos/${key}`);
  return isApiSuccess(res) && res.data ? toAlert(res.data) : null;
}

/**
 * Who asked in alert `id`, for the bell's words, by the rules: from the list,
 * else read by id, once per alert. Only an asker found is kept: an answer
 * read before this page held the circle's key names nobody, and keeping it
 * would leave the bell saying "A member needs attention" until a reload. The
 * next lookup asks again.
 */
function raiserOf(id: string): Promise<string | null> {
  const key = canonicalIdOrNull(id);
  if (!key) return Promise.resolve(null);
  const held = alerts().find((a) => a.id === key);
  if (held?.raiserId) return Promise.resolve(held.raiserId);
  let read = raisers.get(key);
  if (!read) {
    const asking: Promise<string | null> = find(key).then((a) => a?.raiserId ?? null, () => null);
    read = asking;
    raisers.set(key, asking);
    void asking.then((raiser) => {
      if (!raiser && raisers.get(key) === asking) raisers.delete(key);
    });
  }
  return read;
}

/**
 * "I'm responding". On success the alert leaves the banner at once. On failure
 * it stays, and `failedFor(id)` says so.
 */
async function acknowledge(id: string): Promise<boolean> {
  setFailed((f) => ({ ...f, [id]: false }));
  const res = await apiPost<AttentionApi>(`/api/v1/sos/${id}/acknowledge`, {});
  if (!isApiSuccess(res)) {
    setFailed((f) => ({ ...f, [id]: true }));
    return false;
  }
  acknowledgedHere.add(id);
  setAlerts((prev) => prev.map((a) => (a.id === id ? { ...a, acknowledgedByMe: true } : a)));
  return true;
}

function failedFor(id: string): boolean {
  return failed()[id] === true;
}

/**
 * Tell `listener` when a read finds a newer position for an alert acknowledged
 * from this page (a point where there was a marker, or another fix): the
 * banner no longer shows that alert, so the page says so another way. Returns
 * the call that stops it.
 */
function onLocationUpdated(listener: (alert: AttentionAlert) => void): () => void {
  updateListeners.add(listener);
  return () => {
    updateListeners.delete(listener);
  };
}

/** Ask the page to show alert `id` on the map once it can (`?sos=`, a notification click). */
function requestFocus(id: string): void {
  const key = canonicalIdOrNull(id);
  if (key) setFocusRequested(key);
}

function clearFocus(): void {
  setFocusRequested(null);
}

/**
 * The `?sos=` link the service worker opens for a "needs attention" click
 * (sw.js `getNotificationUrl`): asked for once, then taken off the address so a
 * reload doesn't fly there again. The rest of the address is kept.
 */
function takeLink(
  loc: Pick<Location, 'search' | 'pathname' | 'hash'> = window.location,
  hist: Pick<History, 'replaceState' | 'state'> = window.history,
): string | null {
  const params = new URLSearchParams(loc.search);
  if (!params.has('sos')) return null;
  const id = canonicalIdOrNull(params.get('sos'));
  params.delete('sos');
  const rest = params.toString();
  try {
    hist.replaceState(hist.state, '', `${loc.pathname}${rest ? `?${rest}` : ''}${loc.hash}`);
  } catch {
    // The address keeps the link; asking again on a reload is harmless.
  }
  if (id) requestFocus(id);
  return id;
}

/**
 * The page's side of the service worker's notification click: with the page
 * already open, the worker focuses it and posts the click here instead of
 * opening the link. Answered as the link would be.
 */
export function listenForAttentionClicks(): void {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
    const message = event.data;
    if (!message || message.type !== 'NOTIFICATION_CLICK') return;
    const data = message.data ?? {};
    if (data.alert_type !== 'sos' && data.alert_type !== 'emergency') return;
    void refresh();
    const id = canonicalIdOrNull(data.alert_id);
    if (id) requestFocus(id);
  });
}

/**
 * Drop everything: sign-out, or another account (it holds opened ids and
 * positions). The kept marks go too, the signed-in account's and the ones
 * this page loaded.
 */
function clear(): void {
  setAlerts([]);
  setFailed({});
  setFocusRequested(null);
  acknowledgedHere.clear();
  raisers.clear();
  for (const who of new Set([account(), held?.account ?? null])) {
    if (who) removeMarks(storage(), who);
  }
  held = null;
}

export const needsAttentionStore = {
  alerts,
  showing,
  refresh,
  holds,
  close,
  find,
  raiserOf,
  acknowledge,
  failedFor,
  onLocationUpdated,
  focusRequested,
  requestFocus,
  clearFocus,
  takeLink,
  clear,
};
