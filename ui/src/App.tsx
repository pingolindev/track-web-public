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

import { Component, createMemo, createSignal, onMount, ParentProps, Show } from 'solid-js';
import { authStore } from './stores/auth';
import { useT } from './lib/i18n';
import { settleAuth } from './lib/authStartup';
import { circlesStore } from './stores/circles';
import { avatarsStore, configureAvatars } from './stores/avatars';
import { preferencesStore } from './stores/preferences';
import { placesStore } from './stores/places';
import { announceMovedPlace, configureEvaluator, listenForServerCrossingClaims } from './stores/placeAlertEvaluator';
import { translateNow } from './lib/i18n/translateNow';
import { setAppWords } from './lib/i18n/appWords';
import { configureNamedNotifications } from './stores/namedNotifications';
import { listenForAttentionClicks } from './stores/needsAttention';
import MembershipQuestionModal from './components/MembershipQuestionModal';
import LocationChoiceSheet from './components/LocationChoiceSheet';
import KeysUnavailableNotice from './components/KeysUnavailableNotice';
import SessionEndedNotice from './components/SessionEndedNotice';
import NotApproved from './components/NotApproved';
import AwaitingParent from './components/AwaitingParent';
import TrackSuspended from './components/TrackSuspended';
import { trackSuspended } from './lib/trackSuspension';
import SupportLine from './components/SupportLine';
import { configureCircleKeyHeal } from './lib/circleKeyHeal';
import { configureRefreshRecords } from './lib/refreshRecords';
import { kickPendingChanges } from './stores/pendingChanges';
import { publishPqOnlyAfterImport } from './stores/pqOnlyPublisher';
import { errorLine } from './lib/errorLine';

// The key self-heal has to name the recipient of a wrap to verify it, and it
// lives in lib/, where importing authStore would close a cycle through
// crypto. Same lazy-accessor treatment as configureEvaluator below.
configureCircleKeyHeal({
  currentUserId: () => authStore.user()?.id,
  // A key from a member this browser has not confirmed yet (a rotation, or a
  // circle's first key) is refused until the roster is confirmed; the heal
  // reads and confirms the roster, then retries once.
  confirmCircleRoster: (circleId) => circlesStore.confirmCircleRoster(circleId),
  anchorOnFirstKey: (circleId, senderUserId) => circlesStore.anchorOnFirstKey(circleId, senderUserId),
  requestAccess: (circleId) => circlesStore.requestAccess(circleId),
});

// The account's refresh records, run after every key import; lib/crypto asks
// them which key version a circle may seal under. The members come from each
// circle's last complete roster pass.
configureRefreshRecords({
  currentUserId: () => authStore.user()?.id,
  membersOf: (circleId) => circlesStore.recordMembersOf(circleId),
  requestAccess: (circleId) => void circlesStore.requestAccess(circleId),
  // Records waiting on a list no pass has judged in this load: judge it; and
  // after each import, the repairs it makes due, and what waited for a key in
  // use: this account's name, and the waiting changes (a circle the import
  // decided may run them now; the circle list's poll kicks them only when its
  // own key import opened it).
  judgeRoster: (circleId) => circlesStore.judgeRosterForRecords(circleId),
  imported: (reports) => {
    circlesStore.noteRecordsImported(reports);
    circlesStore.sendOwedNames();
    kickPendingChanges('records');
    // What people share in those circles may open now, and this account's
    // picture is due where a key moved on.
    avatarsStore.keysImported(reports.keys());
  },
  // An account that is opted in sweeps and publishes its post-quantum-only statement, once
  // a page load. Everyone else: one cheap look, nothing sent.
  afterImport: () => void publishPqOnlyAfterImport(),
});

// Profile pictures: whose session this is, and the circles its picture is shared with.
configureAvatars({
  currentUserId: () => authStore.user()?.id,
  circles: () => circlesStore.circles(),
});

// Subscriber-side place alerts need three facts the evaluator deliberately does
// not import (circlesStore/authStore would close a module cycle through
// locationsStore). Wired here, at module scope, because the accessors are lazy
// (nothing is read until a location is evaluated), so there is no init-order
// hazard.
configureEvaluator({
  // Every circle's confirmed members by the names this browser opened, so a
  // crossing in any circle can name the member.
  displayNameFor: (userId) => circlesStore.memberNameAnywhere(userId),
  currentUserId: () => authStore.user()?.id ?? null,
  // Each circle's last roster pass. Null (not false) before one, and for
  // someone it didn't list: `alertWatches` treats unknown as "do not scope"
  // so a circle-wide alert still fires. Answering false there would make
  // correctly-configured alerts silently match nobody.
  isMemberOfCircle: (circleId, userId) => circlesStore.isMemberOfCircle(circleId, userId),
  // A notification is worded in the app's language at the moment it shows.
  t: translateNow,
});

// A place someone else moved, for a person whose alert follows it. Wired here:
// the evaluator reads the places, so the places can't import it.
placesStore.onPlaceMoved(announceMovedPlace);

// The failures libs and stores word themselves (apiClient, accountBinding, the
// places and privacy stores), in the app's language when they happen.
setAppWords(translateNow);

// Names in the bell and the toasts, and the "needs attention" banner.
configureNamedNotifications();
// A click on a "needs attention" notification while this page is open.
listenForAttentionClicks();

// The service worker renders the server's copy of a place crossing and cannot
// see what this page has already shown (the ledger is in-memory on purpose),
// so it asks, and this answers. Registered here for the same reason as the
// wiring above: module scope, once.
listenForServerCrossingClaims();

const App: Component<ParentProps> = (props) => {
  const t = useT();
  const [loading, setLoading] = createSignal(true);
  // The session check failed (server or network), not answered "signed out":
  // the page stays, says so, and asks again (lib/authStartup).
  const [unreachable, setUnreachable] = createSignal(false);

  // A wait between checks that ends early when the browser is back online or
  // the person presses "Try now".
  let retryNow: (() => void) | null = null;
  const waitToRetry = (ms: number) => new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener('online', done);
      retryNow = null;
      resolve();
    };
    const timer = setTimeout(done, ms);
    window.addEventListener('online', done);
    retryNow = done;
  });

  onMount(async () => {
    // The preferences (the language, the time and date formats, the theme)
    // are read alongside the session check, not after it. With a session they
    // are in as soon as it is confirmed; a read refused because the session
    // was still settling (or none) is asked again once it is. The map still
    // waits for them, so its first words are in the person's language.
    const preferencesRead = preferencesStore.fetchPreferences();
    try {
      // Only a confirmed signed-out answer leaves for sign-in; a failure waits
      // here and asks again, so a blip does not bounce the tab between Track
      // and the portal.
      const outcome = await settleAuth(() => authStore.checkAuth(), {
        onUnreachable: () => {
          setUnreachable(true);
          setLoading(false);
        },
        wait: waitToRetry,
      });
      setUnreachable(false);
      if (outcome === 'signedIn' && authStore.isAuthenticated()) {
        if (!(await preferencesRead)) await preferencesStore.fetchPreferences();
      } else {
        authStore.redirectToLogin();
      }
    } catch (e) {
      // Past the session check (the preferences read): signed in, so stay.
      console.error('Start-up failed after the session check:', errorLine(e));
    } finally {
      setLoading(false);
    }
  });

  // Head of the membership question queue ("Is this really…?", "Let … in?"):
  // one at a time, each answered before the next appears.
  const headQuestion = createMemo(() => {
    const queue = circlesStore.questions();
    return queue.length > 0 ? queue[0] : null;
  });

  // An account still awaiting an admin's approval: a terminal under-review gate
  // matching the account app. Track is blocked server-side anyway (the JWT
  // audience excludes "track" until approval). Cleared once an admin approves.
  // "Need help? Contact support" as on the portal's and the not-approved screen.
  const PendingReview = () => (
    <div style="min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center">
      <div style="max-width:420px">
        <div style="font-size:44px;line-height:1;margin-bottom:12px">⏳</div>
        <h1 style="font-size:22px;font-weight:700;color:var(--text-primary,#111827);margin:0">{t('app.underReviewTitle')}</h1>
        <p style="margin-top:12px;color:var(--text-secondary,#6b7280);line-height:1.5">
          {t('app.underReviewBody')}
        </p>
        <button
          onClick={() => authStore.logout()}
          style="margin-top:20px;padding:8px 20px;border:1px solid var(--border-color,#d1d5db);border-radius:8px;background:var(--bg-secondary,#ffffff);color:var(--text-primary,#111827);font-size:16px;cursor:pointer"
        >
          {t('auth.signOut')}
        </button>
        <SupportLine />
      </div>
    </div>
  );

  return (
    // A session that ended while the page was open: why, and "Sign in",
    // never the app as it was.
    <Show when={!authStore.sessionEnd()} fallback={<SessionEndedNotice />}>
    <Show
      when={!loading()}
      fallback={
        <div class="loading-wrapper">
          <div class="loading-spinner" />
        </div>
      }
    >
      <Show
        when={authStore.isAuthenticated()}
        fallback={
          <div class="loading-wrapper">
            <div class="loading-spinner" />
            <Show
              when={unreachable()}
              fallback={<p style="margin-top: 16px; color: var(--text-secondary)">{t('app.redirectingToSignIn')}</p>}
            >
              <p role="status" style="margin-top: 16px; color: var(--text-secondary)">{t('app.cantReach')}</p>
              <button class="btn secondary" style="margin-top: 12px" onClick={() => retryNow?.()}>
                {t('app.tryNow')}
              </button>
            </Show>
          </div>
        }
      >
        {/* An account the server hasn't approved sees its own screen and no app:
            under review, or not approved. */}
        <Show when={authStore.registrationGate()} fallback={
          <>
            {/* Sits above the app: a degraded key state affects every screen,
                not just the one the user happens to be on. */}
            <KeysUnavailableNotice />
            {/* Track access suspended after a report: its own screen in place of the app. */}
            <Show when={!trackSuspended()} fallback={<TrackSuspended />}>
              {props.children}
            </Show>
            <Show when={headQuestion()} keyed>
              {(question) => (
                <MembershipQuestionModal
                  question={question}
                  onAnswer={(yes) => circlesStore.answerQuestion(question, yes)}
                />
              )}
            </Show>
            {/* A minor who just joined a circle: who there sees their location, asked once
                (components/LocationChoiceSheet). */}
            <Show when={!headQuestion() && circlesStore.locationChoiceCircle()} keyed>
              {(circleId) => (
                <LocationChoiceSheet
                  circleId={circleId}
                  circleName={circlesStore.circles().find((c) => c.id === circleId)?.name ?? ''}
                  onClose={() => circlesStore.setLocationChoiceCircle(null)}
                  onChanged={() => void circlesStore.fetchMembers(circleId)}
                />
              )}
            </Show>
          </>
        }>
          {(gate) => (gate() === 'rejected' ? <NotApproved /> : gate() === 'awaiting_parent' ? <AwaitingParent /> : <PendingReview />)}
        </Show>
      </Show>
    </Show>
    </Show>
  );
};

export default App;
