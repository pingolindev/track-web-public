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
 * A question about one member of a circle.
 *
 * The server alone decides who is listed in a circle. Members invited by
 * someone with the authority are let in by any member's app without asking
 * anybody; these are the cases nothing can decide for the user:
 *
 * - "Is this really {name}?": their account changed (a password reset, or
 *   somebody pretending to be them). Asked on any member's device, at most
 *   once a day, and the answer holds for this browser only; other members are
 *   asked on their own devices. Their number is shown, to check another way.
 * - "Let {name} into {circle}?": owners and admins, about someone
 *   who joined with an invitation from an older app, or whose
 *   inviter this browser cannot confirm (then with their number);
 *   or, with no line beneath it, someone this account let in before
 *   its password reset whom the circle can't count yet; or a late
 *   joiner, with these lines only: "Their invitation ran out …" and
 *   "{inviter} invited them.", each its own paragraph, by case.
 * - "Make {name} an admin?": promoting someone invited
 *   by email only, with their number.
 * - "Is this really {email}?" about someone this account
 *   invited whose account changed since: "It's them" renews the
 *   invitation for them, "It's not them" withdraws it for good.
 *
 * One-at-a-time queue: App renders the head of `circlesStore.questions()`.
 */

import { createUniqueId, Component, createSignal, For, Show } from 'solid-js';
import { useT } from '../lib/i18n';
import type { LiveRefusal, MembershipQuestion } from '../stores/circles';
import { authStore } from '../stores/auth';
import Dialog from './Dialog';

interface MembershipQuestionModalProps {
  question: MembershipQuestion;
  onAnswer: (yes: boolean) => Promise<{ ok: boolean; error?: string; waitingToSync?: boolean; needsPassword?: boolean; tooMany?: boolean; refused?: LiveRefusal }>;
}

const MembershipQuestionModal: Component<MembershipQuestionModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal<{ waitingToSync?: boolean; needsPassword?: boolean; tooMany?: boolean; refused?: LiveRefusal; error?: string } | null>(null);

  const q = () => props.question;
  // A circle whose name this page can't read is "this circle", as the phones
  // say it, for every question. Never the list's placeholder: "Locked circle"
  // in a sentence would read "Let Maya into Locked circle?".
  const circle = () => q().circleName || t('circles.thisCircle');

  const answer = async (yes: boolean) => {
    setBusy(true);
    setFailure(null);
    try {
      const result = await props.onAnswer(yes);
      if (!result.ok) {
        setFailure({ waitingToSync: result.waitingToSync, needsPassword: result.needsPassword, tooMany: result.tooMany, refused: result.refused, error: result.error });
      }
    } finally {
      setBusy(false);
    }
  };

  const title = () => {
    switch (q().kind) {
      case 'reset':
      case 'renew':
        return t('circles.resetTitle', { name: q().name });
      case 'promote':
        return t('circles.promoteTitle', { name: q().name });
      default:
        return t('circles.letInTitle', { name: q().name, circle: circle() });
    }
  };

  const body = (): string | null => {
    const params = { name: q().name, email: q().email ?? '', circle: circle() };
    if (q().kind === 'reset') return t('circles.resetBody', params);
    if (q().kind === 'renew') return t('circles.renewBody', params);
    if (q().kind === 'promote') return t('circles.promoteBody', params);
    // Someone this account let in before its password reset asks only the
    // title's question, with no line of its own.
    if (q().reason === 'own-pre-reset') return null;
    // A late joiner's lines are their own (`lateLines`, below).
    if (q().reason === 'late-joiner') return null;
    return q().email ? t('circles.letInUnconfirmedInviter', params) : t('circles.letInUnconfirmedInviterNoEmail', params);
  };

  /** The lines, in order (lib/lateJoiner `lateJoinerLines`). */
  const lateLines = (): string[] =>
    q().reason !== 'late-joiner'
      ? []
      : (q().lateLines ?? []).map((l) =>
        l.line === 'ranOut' ? t('circles.lateJoinerRanOut') : t('circles.lateJoinerInvitedBy', { inviter: l.inviter }),
      );

  /**
   * A refused "yes", in the app's words: nothing was done, and why,
   * never the server's text.
   */
  const refusedLine = (refused: LiveRefusal) => {
    const what = q().kind === 'renew'
      ? t('pending.what.renew', { email: q().email ?? q().name })
      : t(q().kind === 'promote' ? 'pending.what.promote' : 'pending.what.letIn', { name: q().name });
    if (refused === 'notOwnerOrAdmin') return t('pending.notOwnerOrAdmin', { what, circle: circle() });
    if (refused === 'memberLeft') return t('pending.memberLeft', { what, name: q().name, circle: circle() });
    return t('pending.notDone', { what });
  };

  const yesLabel = () => {
    if (busy()) return t('common.loading');
    if (q().kind === 'reset' || q().kind === 'renew') return t('circles.itsThem');
    if (q().kind === 'promote') return t('circles.promoteToAdmin');
    return t('circles.letThemIn');
  };

  return (
    <div class="modal-overlay" onClick={() => { /* require an explicit answer */ }}>
      {/* No onEscape: like the backdrop, Escape is no answer (an explicit one is required). */}
      <Dialog class="modal" style="max-width: 480px;" labelledBy={titleId}>
        <h3 id={titleId}>{title()}</h3>
        <Show when={body()}>
          <p>{body()}</p>
        </Show>
        <For each={lateLines()}>{(line) => <p>{line}</p>}</For>
        <Show when={q().kind === 'reset' || q().kind === 'renew'}>
          <p>{t('circles.checkAnotherWay', { name: q().name })}</p>
        </Show>
        <Show when={q().number}>
          <p class="hint">{t('circles.theirNumber')}</p>
          <div
            style="
              font-family: 'IBM Plex Mono', 'SF Mono', Monaco, monospace;
              font-size: 0.95rem;
              line-height: 1.7;
              padding: 12px;
              background: var(--bg-secondary);
              border-radius: 8px;
              text-align: center;
              letter-spacing: 0.05em;
              user-select: all;
              word-break: break-word;
              margin-bottom: 16px;
            "
          >
            {q().number}
          </div>
        </Show>
        <Show when={failure()}>
          {(f) => (
            <Show
              when={f().waitingToSync}
              fallback={
                <Show
                  when={f().needsPassword}
                  fallback={
                    <p class="error-message" role="alert">
                      {f().tooMany
                        ? t('pending.tooMany', { circle: circle() })
                        : f().refused
                          ? refusedLine(f().refused!)
                          : f().error || t('circles.answerFailed')}
                    </p>
                  }
                >
                  <div class="error-message" role="alert">
                    <p>{t('circles.needsPasswordBody')}</p>
                    <button class="btn primary" onClick={() => void authStore.unlockSigningAtAccountPage()}>
                      {t('circles.enterPassword')}
                    </button>
                  </div>
                </Show>
              }
            >
              <div class="error-message" role="alert">{t('circles.notDoneWaitingToSync')}</div>
            </Show>
          )}
        </Show>
        <div class="modal-actions">
          <button class="btn secondary" disabled={busy()} onClick={() => void answer(false)}>
            {q().kind === 'renew' ? t('circles.itsNotThem') : t('circles.notNow')}
          </button>
          <button class="btn primary" disabled={busy()} onClick={() => void answer(true)}>
            {yesLabel()}
          </button>
        </div>
      </Dialog>
    </div>
  );
};

export default MembershipQuestionModal;
