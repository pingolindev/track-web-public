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
 * Subscriber-side place-alert evaluation for track-web.
 *
 * Port of track-android `PlaceAlertEvaluator.kt` / track-ios
 * `PlaceAlertEvaluator.swift`.
 *
 * The browser already receives and decrypts every circle member's location (that
 * is how MapView draws them), so it can evaluate those locations against the
 * user's own private place locally. Nothing is routed through the blind server,
 * the place is never shared, and no place key is ever wrapped for a circle.
 *
 * ## The choke point
 *
 * Fed from `locationsStore.acceptAndEvaluateMemberLocation`, which is the same
 * function that applies the replay guard, like Android's single
 * `LocationRepository.persistAndEvaluate`: a caller cannot accept a location
 * without also feeding evaluation. With a separate `feed()` next to each guard
 * call, a background path could silently skip it.
 *
 * Fed after the guard, never before: a replayed envelope must not forge a
 * crossing. Same ordering as iOS.
 *
 * ## Presentation data is injected, not imported
 *
 * `configure()` supplies the display name, self id and roster probe. Importing
 * circlesStore/authStore here would close the cycle locations -> evaluator ->
 * circles -> auth -> locations. Every default is the safe direction (generic
 * copy, "not self", roster unknown -> do not scope), so an unconfigured
 * evaluator still fires the alert and never silently withholds one.
 */
import { placesStore, type Place } from './places';
import { placeAlertsStore, type PlaceAlert } from './placeAlerts';
import { notificationsStore } from './notifications';
import { sameId } from '../lib/canonicalId';
import {
  CROSS_PATH_DEDUPE_WINDOW_MS,
  alertWantsSurfacing,
  alertWatches,
  canResolve,
  classify,
  describe,
  isAlertLiveAt,
  isWithinSchedule,
  reconcile,
  surfacingAt,
  surfacingCrossings,
  titleFor,
  type Crossing,
  type Decision,
  type PlaceGeofence,
  type Point,
  type Transition,
} from '../lib/placeAlertRules';
import {
  alreadySurfacedNearby,
  claim,
  claimServerCrossing,
  clearLedger,
  judgesPlaceNow,
  lastLocalSurfacedAt,
  memberState,
  setMemberState,
} from '../lib/placeAlertLedger';
import { translate, type Translate } from '../lib/i18n/translate';
import { readMutedKinds } from '../lib/notificationSounds';
import { errorLine } from '../lib/errorLine';

interface EvaluatorContext {
  /** Display name for a member, or null when unknown. */
  displayNameFor?: (userId: string) => string | null;
  /** The signed-in user's id, or null when unknown. */
  currentUserId?: () => string | null;
  /**
   * Whether `userId` is a member of `circleId`, or null when the roster for that
   * circle is not held locally. Null is not "no": see `alertWatches`.
   */
  isMemberOfCircle?: (circleId: string, userId: string) => boolean | null;
  /** The words of the notifications (App.tsx: the app's language); English when unset. */
  t?: Translate;
}

let ctx: EvaluatorContext = {};

export function configureEvaluator(next: EvaluatorContext): void {
  ctx = { ...ctx, ...next };
}

const english: Translate = (key, params) => translate('en', key, params);
const words = (): Translate => ctx.t ?? english;
const displayNameFor = (userId: string): string => ctx.displayNameFor?.(userId) || words()('namedNotifications.aMember');
const currentUserId = (): string | null => ctx.currentUserId?.() ?? null;

/** The signed-in account, as the evaluator was told it (App.tsx); null when unknown. */
export function signedInUserId(): string | null {
  return currentUserId();
}
const isMemberOfCircle = (circleId: string, userId: string): boolean | null =>
  ctx.isMemberOfCircle ? ctx.isMemberOfCircle(circleId, userId) : null;

/** Geofence for a place, or null when the place isn't held locally. */
function geofenceFor(placeId: string): { geofence: PlaceGeofence; name: string } | null {
  const place = placesStore.places().find((p) => p.id === placeId);
  if (!place) return null;
  if (!Number.isFinite(place.lat) || !Number.isFinite(place.lng)) return null;
  const radius = place.radiusMeters > 0 ? place.radiusMeters : 100;
  return {
    geofence: { placeId: place.id, latitude: place.lat, longitude: place.lng, radiusMeters: radius },
    name: place.name || 'a place',
  };
}

/** Active alerts on `placeId` that watch `userId`. */
function alertsWatching(
  placeId: string,
  userId: string,
  /** `allow_alerts_on_me` as carried by the member's own latest fix; see alertWatches. */
  targetAllowsAlertsOnLatestFix?: boolean | null,
): PlaceAlert[] {
  return placeAlertsStore.alerts().filter((alert) => {
    if (alert.placeId !== placeId || !alert.isActive) return false;
    const roster = alert.circleId ? isMemberOfCircle(alert.circleId, userId) : null;
    return alertWatches(alert, userId, roster, targetAllowsAlertsOnLatestFix);
  });
}

/**
 * Every circle any active place alert routes through.
 *
 * Parity with Android's `watchedCircleIds()`, which drives its background
 * refresh pass. Exported so a future web scheduler (or a push-driven wake) can
 * refresh exactly the circles that matter rather than only the selected one.
 */
export function watchedCircleIds(): string[] {
  const ids = new Set<string>();
  for (const alert of placeAlertsStore.alerts()) {
    if (alert.isActive && alert.circleId) ids.add(alert.circleId);
  }
  return [...ids];
}

/**
 * Evaluate one accepted location for a member against every place the user holds
 * an alert on.
 *
 * Synchronous and `await`-free from the state read through the ledger claim.
 * That is the atomicity guarantee: JS is single-threaded, so an await-free
 * critical section cannot interleave with a second evaluation. iOS documents the
 * same rule (`PlaceAlertLedger.swift`) because an await inside one lets a
 * crossing notify twice. Only the final notification display is async, and it
 * happens after the claim has decided.
 */
export function evaluateLocation(userId: string, point: Point, now: number = Date.now()): void {
  // A member's fix naming this account is never mine: what the circle's
  // rows say about me, any co-member could have written. My own position
  // is the personal feed's, through evaluateSelfLocation only.
  if (sameId(userId, currentUserId())) return;
  evaluateFor(userId, point, now);
}

function evaluateFor(userId: string, point: Point, now: number): void {
  const alerts = placeAlertsStore.alerts();
  if (alerts.length === 0) return;

  // One pass per place that has any alert at all; alertsWatching narrows per place.
  const placeIds = new Set(alerts.filter((a) => a.isActive).map((a) => a.placeId));
  for (const placeId of placeIds) {
    const watching = alertsWatching(placeId, userId, point.allowAlertsOnMe);
    if (watching.length === 0) continue;
    const resolved = geofenceFor(placeId);
    if (!resolved) continue;

    // Drop a fix too rough to say anything about this ring, before the geometry
    // rather than after it: a point that cannot resolve the ring must not advance
    // the member's state either, or a later usable fix would be judged against a
    // position we never believed. Skipping here (rather than inside `reconcile`)
    // is what keeps this place's `lastLocationAt` watermark advancing only over
    // points actually used, the same placement as track-android's evaluator.
    //
    // Per-place, so the same coarse fix can still judge a larger ring in the same
    // pass. The case this exists for is a member sharing an approximate (bubble)
    // location: the sender floors their reported accuracy to the bubble cell.
    if (!canResolve(resolved.geofence, point.accuracyMeters, point.zoneLocked)) continue;

    // A fix from before the place moved says nothing about where it is now,
    // however late it arrives (lib/placeAlertLedger `forgetPlace`).
    if (!judgesPlaceNow(placeId, point.timestamp)) continue;

    const prior = memberState(placeId, userId);
    const reconciled = reconcile(resolved.geofence, userId, prior, [point]);
    if (!reconciled) continue; // at or before the watermark: nothing new

    // Persist the advanced state first. Losing the notification costs at most one
    // missed alert; the other order would re-drive the same transition on the
    // next fix.
    setMemberState(placeId, userId, reconciled.state);
    if (reconciled.crossings.length === 0) continue;

    const decisions = classify(reconciled.crossings, reconciled.state.isInside, now);
    const memberName = userId === currentUserId() ? words()('namedNotifications.you') : displayNameFor(userId);
    const isSelf = userId === currentUserId();

    for (const decision of decisions) {
      const wanting = watching.filter((alert) =>
        isAlertLiveAt(alert, surfacingAt(decision.surfacing)) &&
        alertWantsSurfacing(alert, decision.surfacing) &&
        isWithinSchedule(alert, surfacingAt(decision.surfacing)));
      if (wanting.length === 0) continue;

      // A crossing no alert wants a push for (schedule matched but every matching
      // alert has notify_push off) still gets a ledger row; it just never reaches
      // the notification tray.
      const push = wanting.some((a) => a.notifyPush);
      surface(placeId, resolved.name, userId, memberName, isSelf, decision, push, now);
    }
  }
}

/**
 * Evaluate this user's own location (the self circle): "tell me when I get
 * home", which needs no circle and no share at all.
 *
 * Falls back to the literal `'self'` as the subject id when the signed-in user
 * id isn't known yet. That keeps circle-wide alerts firing (they match any
 * member) and keeps the ledger internally consistent, at the cost of a
 * self-targeted alert not matching until `configureEvaluator` has run: a miss,
 * never a false alert.
 */
export function evaluateSelfLocation(point: Point, now: number = Date.now()): void {
  evaluateFor(currentUserId() ?? 'self', point, now);
}

/**
 * Claim the crossing in the ledger and, if this path is the first to see it,
 * show it. A given crossing surfaces at most once.
 */
function surface(
  placeId: string,
  placeName: string,
  userId: string,
  memberName: string,
  isSelf: boolean,
  decision: Decision,
  push: boolean,
  now: number,
): void {
  const surfacing = decision.surfacing;
  const crossings = surfacingCrossings(surfacing);

  // Cross-path guard: a place that is shared to a circle can still produce a
  // server-routed notification for the same crossing. If that already landed,
  // drop ours: whichever path is second loses. Checked for every crossing the
  // decision covers: a collapsed pass-through would otherwise still duplicate a
  // server notification for its enter half. A silent decision shows nothing, so
  // it cannot double-notify. Only a server row may suppress us: our own earlier
  // rows must not, or a user who left and came back loses the second arrival.
  const clash = !decision.silent && crossings.some((c) =>
    alreadySurfacedNearby(placeId, userId, c.transition, 'server', c.crossedAt, CROSS_PATH_DEDUPE_WINDOW_MS));
  if (clash) return;

  // Claim every crossing this decision accounts for (a collapsed pass-through
  // covers two), so neither half can resurface later.
  let first = false;
  for (const crossing of crossings) {
    if (claim(crossing, 'local', now, decision.silent)) first = true;
  }
  if (!first || decision.silent || !push) return;

  const body = describe(surfacing, memberName, placeName, now, isSelf, words());
  // tag = the crossing's own identity, so a second tab evaluating the same
  // crossing replaces this notification instead of stacking a duplicate beside
  // it. Same "upgrade in place" idea iOS uses against the server push.
  void show(titleFor(surfacing, words()), body, tagFor(crossings[0]));
}

/**
 * One tag for a crossing, shared with the service worker's `crossingTag`.
 *
 * Both paths have to produce the same string or the browser's own collapsing
 * cannot fire between them, and the server path arrives with no crossing time
 * to include: the push carries `sent_at`, which is dispatch time and differs
 * from the crossing by however long the reporting device was offline. So the
 * time is out of the tag on both sides rather than present on one.
 *
 * The cost: two crossings of the same place by the same member in the same
 * direction share a tag, so the later one replaces the earlier banner. Reaching
 * a second `enter` requires an intervening `exit`, which tags differently and
 * notifies in between, so the banner being replaced has already been superseded
 * on screen. Place alerts are `requireInteraction: false` and auto-dismiss, so
 * in the common case there is nothing left to replace at all.
 *
 * The claim handshake, not this, is the real cross-path dedupe. This is what
 * catches the case where the handshake could not run: two tabs, or a page that
 * answered just too late.
 */
function tagFor(crossing: Crossing): string {
  return `place-alert:${crossing.placeId}:${crossing.userId}:${crossing.transition}`;
}

/**
 * A place in the list was moved by its owner (placesStore, once per move this
 * page sees): someone with an active alert on it is told their alert went with
 * it. The owner moved it themselves and is told nothing. From this page alone:
 * the server doesn't know which edits are moves.
 */
export function announceMovedPlace(place: Place, movedAt: number, now: number = Date.now()): void {
  if (place.isOwner) return;
  if (!placeAlertsStore.alerts().some((a) => a.placeId === place.id && isAlertLiveAt(a, now))) return;
  const t = words();
  void display(
    t('namedNotifications.placeMovedTitle'),
    t('namedNotifications.placeMovedBody', { name: place.name || t('namedNotifications.aPlace') }),
    // The same in every open tab, so a second one replaces it.
    `place-moved:${place.id}:${movedAt}`,
  );
}

/**
 * Show a local notification.
 *
 * Not web push: nothing is sent to or by the server, so this needs no push
 * subscription and no VAPID round-trip: it is the browser rendering something
 * the page itself computed, exactly as the mobile clients do. Falls back to the
 * in-app toast when notification permission was never granted, so a user who
 * declined the OS prompt still sees the alert while the tab is open rather than
 * silently losing it.
 */
async function show(title: string, body: string, tag: string): Promise<void> {
  await display(title, stampBody(body), tag);
}

async function display(title: string, stamped: string, tag: string): Promise<void> {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      // Place alerts muted in this browser (lib/notificationSounds) still show, without a sound.
      const options: NotificationOptions = (await readMutedKinds()).has('place_alert')
        ? { body: stamped, tag, silent: true }
        : { body: stamped, tag };
      const registration = await navigator.serviceWorker?.getRegistration();
      if (registration) {
        // No `renotify`: it only controls whether replacing a tagged notification
        // re-alerts the user, and the default (false) is what we want: the
        // replacement here is a duplicate from a second tab, not news.
        await registration.showNotification(title, options);
        return;
      }
      new Notification(title, options);
      return;
    }
  } catch (err) {
    console.warn('[PlaceAlertEvaluator] notification failed, falling back to toast:', errorLine(err));
  }
  notificationsStore.showToast(title, stamped, 'place_alert');
}

/**
 * Append a short local date + time: "Alice arrived at Home · 7/28, 7:25 PM".
 *
 * Rendered in the browser, not by the server, which knows neither the viewer's
 * timezone nor their locale: `Md` reorders to d/M where that is the convention
 * and the time format follows the locale's 12/24-hour habit. Matches
 * track-android's AlertHandler.eventStamp and track-ios's NotificationStamp.
 */
function stampBody(body: string): string {
  const now = new Date();
  const date = new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric' }).format(now);
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(now);
  return `${body} · ${date}, ${time}`;
}

/**
 * Claim a server-routed place crossing before the app shows it.
 *
 * Returns true when the server path is the first to surface this crossing and it
 * should be displayed, false when local evaluation already showed it. The ledger
 * row it writes also stops the local evaluator from re-showing the same crossing
 * if it evaluates the matching location afterwards, so the guard holds in either
 * arrival order.
 *
 * A notification we can't identify (no place id, or no member id) is always
 * shown: dropping an unidentifiable alert would be worse than a rare duplicate.
 */
export function claimServerPlaceCrossing(
  placeId: string | null | undefined,
  userId: string | null | undefined,
  isArrival: boolean,
  now: number = Date.now(),
): boolean {
  if (!placeId || !userId) return true;
  const transition: Transition = isArrival ? 'enter' : 'exit';
  // Mirror of the local path: only a local row may suppress a server one.
  if (alreadySurfacedNearby(placeId, userId, transition, 'local', now, CROSS_PATH_DEDUPE_WINDOW_MS)) {
    return false;
  }
  claimServerCrossing(placeId, userId, transition, now);
  return true;
}

/**
 * Answer the service worker's "have you already shown this crossing?" question.
 *
 * The SW renders the server's copy of a place-alert crossing, and this page may
 * have raised its own from a location it decrypted. Only the page can tell: the
 * ledger those claims live in is in-memory on purpose (see the header of
 * lib/placeAlertLedger.ts, which refuses to persist rows that read "member X was
 * at place Y at 18:05"), and a service worker cannot read page memory. So the SW
 * asks, over a MessageChannel, and this replies.
 *
 * Replying `true` also claims the crossing, which is what stops the local
 * evaluator raising a second notification if it processes the matching location
 * moments later. The guard therefore holds in either arrival order.
 *
 * Registered at module scope in App.tsx. Silence is safe: the SW shows the
 * notification when nobody answers inside its timeout.
 */
export function listenForServerCrossingClaims(): void {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;

  navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
    const data = event.data;
    if (!data || data.type !== 'place-alert-claim') return;
    const port = event.ports && event.ports[0];
    if (!port) return;

    const crossing = data.crossing ?? {};
    let show = true;
    try {
      show = claimServerPlaceCrossing(crossing.placeId, crossing.userId, crossing.isArrival);
    } catch (err) {
      // Never let a throw here silence an alert.
      console.warn('[PlaceAlertEvaluator] crossing claim failed, letting it show:', errorLine(err));
      show = true;
    }
    port.postMessage({ show });
  });
}

/** Newest local surface (epoch ms), 0 if none this session. */
export { lastLocalSurfacedAt };

/** Drop all evaluation state. Called on logout / account switch. */
export function clearPlaceAlertState(): void {
  clearLedger();
}
