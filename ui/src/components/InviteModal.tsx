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
 * Invite Modal Component
 *
 * Modal for inviting new members to a circle via email.
 * Shows a success message after the invite is sent.
 */

import { createUniqueId, Component, createSignal, Show } from 'solid-js';
import { useT } from '../lib/i18n';
import { inviteRefusalText } from '../lib/inviteRefusalText';
import { inviteSentText } from '../lib/inviteSentText';
import { inviteWithOneRelookup } from '../lib/inviteRetry';
import { authStore } from '../stores/auth';
import { circlesStore, type InviteeConfirmation } from '../stores/circles';
import Dialog from './Dialog';

interface InviteModalProps {
  circleId: string;
  /** The circle's decrypted name. Sent in the clear only when the address has no
   *  account, so the invitation can say what it is to. */
  circleName?: string;
  onClose: () => void;
  onSuccess?: () => void;
}

const InviteModal: Component<InviteModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();

  const [email, setEmail] = createSignal('');
  const [isInviting, setIsInviting] = createSignal(false);
  const [result, setResult] = createSignal<{
    success?: boolean;
    sentTo?: string;
    /** How far it got, the server's `delivery`. */
    delivery?: string;
    /** Kept to go out once this browser catches up: the waiting line instead. */
    kept?: boolean;
    /** Kept because the address couldn't be checked: its own line. */
    waitsForCheck?: boolean;
    error?: string;
    warning?: string;
    waitingToSync?: boolean;
    needsPassword?: boolean;
    /** "It's them" was about an account the address no longer gives. */
    detailsChanged?: boolean;
    /** The account behind the address couldn't be checked now. */
    couldNotCheck?: boolean;
    tooMany?: boolean;
  } | null>(null);
  /** The address belongs to an account that changed since this browser saw it. */
  const [confirming, setConfirming] = createSignal<InviteeConfirmation | null>(null);
  // Off unless the person asks: a newcomer sees the circle from when they join.
  const [sharePast, setSharePast] = createSignal(false);

  /**
   * `confirmed`: the account and keys the person just said "It's them" to:
   * the invitation goes to exactly them, or to nobody (the address is
   * looked up again, and may name someone else now).
   */
  const handleInvite = async (confirmed?: InviteeConfirmation) => {
    const emailValue = email().trim();
    if (!emailValue) return;

    setIsInviting(true);
    setResult(null);
    setConfirming(null);

    // A 409 invite_lookup_changed is looked up and signed again once, with the
    // same "It's them", if any (lib/inviteRetry).
    const inviteResult = await inviteWithOneRelookup(
      (confirmed?: InviteeConfirmation) => circlesStore.createInvite(
        props.circleId,
        emailValue,
        props.circleName,
        {
          ...(confirmed
            ? { confirmed: { userId: confirmed.userId, sharingKeyHex: confirmed.sharingKeyHex, signingKeyHex: confirmed.signingKeyHex } }
            : {}),
          ...(sharePast() ? { sharePast: true } : {}),
        },
      ),
      confirmed,
    );

    setIsInviting(false);

    if (inviteResult.success) {
      setResult({ success: true, sentTo: emailValue, warning: inviteResult.warning, delivery: inviteResult.delivery });
      setEmail('');
      props.onSuccess?.();
    } else if (inviteResult.kept) {
      // The screen goes on as if it were sent, with the waiting line.
      setResult({ success: true, sentTo: emailValue, kept: true, waitsForCheck: inviteResult.waitsForCheck });
      setEmail('');
    } else if (inviteResult.needsConfirmation) {
      setConfirming(inviteResult.needsConfirmation);
    } else if (inviteResult.detailsChanged) {
      setResult({ error: t('pending.keepsChanging.invite', { email: emailValue }), detailsChanged: true });
    } else if (inviteResult.couldNotCheck) {
      setResult({ error: t('circles.answerFailed'), couldNotCheck: true });
    } else {
      setResult({
        error:
          inviteRefusalText(t, inviteResult.errorCode, { email: emailValue, circle: props.circleName || t('circles.thisCircle') }) ??
          (inviteResult.error || t('circles.inviteFailed')),
        waitingToSync: inviteResult.waitingToSync,
        needsPassword: inviteResult.needsPassword,
        tooMany: inviteResult.tooMany,
      });
    }
  };

  /**
   * "It's them": the invitation goes to exactly the account and keys shown,
   * and this browser trusts them from then on, both only if the address
   * still gives them (createInvite checks, and records the answer).
   */
  const confirmAndInvite = async () => {
    const c = confirming();
    if (!c) return;
    await handleInvite(c);
  };

  const handleClose = () => {
    setResult(null);
    setEmail('');
    setSharePast(false);
    props.onClose();
  };

  return (
    <div class="modal-overlay" onClick={handleClose}>
      <Dialog class="modal" labelledBy={titleId} onEscape={handleClose}>
        <h3 id={titleId}>{t('circles.inviteTitle')}</h3>
        <Show when={!result()?.success}>
          <div class="form-group">
            <label>{t('circles.emailToInvite')}</label>
            <input
              type="email"
              value={email()}
              onInput={(e) => setEmail(e.currentTarget.value)}
              placeholder={t('circles.emailPlaceholder')}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && email().trim()) {
                  void handleInvite();
                }
              }}
            />
          </div>
          {/* A newcomer is shown the circle from when
              they join, unless the person adding them
              shows them its past too. Then they are told
              how far back, at the moment they choose it.

              Both periods are named because the client does not
              know which tier this circle is on, and a confident
              wrong number would be worse than naming two. */}
          <label class="toggle-row">
            <input type="checkbox" checked={sharePast()} onChange={(e) => setSharePast(e.currentTarget.checked)} />
            <span>{t('circles.invitePastLabel')}</span>
          </label>
          <Show when={sharePast()} fallback={<p class="hint">{t('circles.inviteHistoryFromJoin')}</p>}>
            <p class="invite-history-warning">{t('circles.inviteHistoryWarning')}</p>
          </Show>
          <Show when={confirming()}>
            {(c) => (
              <div class="modal-note" role="alert">
                <p><strong>{t('circles.inviteeChangedTitle', { email: c().email })}</strong></p>
                <p>{t('circles.inviteeChangedBody', { email: c().email })}</p>
                <Show when={c().number}>
                  <p class="hint">{t('circles.theirNumber')}</p>
                  <div
                    style="
                      font-family: 'IBM Plex Mono', 'SF Mono', Monaco, monospace;
                      padding: 8px;
                      background: var(--bg-secondary);
                      border-radius: 8px;
                      text-align: center;
                      user-select: all;
                      word-break: break-word;
                      margin-bottom: 12px;
                    "
                  >
                    {c().number}
                  </div>
                </Show>
                <button class="btn primary" disabled={isInviting()} onClick={() => void confirmAndInvite()}>
                  {t('circles.itsThem')}
                </button>
              </div>
            )}
          </Show>
          <Show when={result()?.error}>
            <Show
              when={result()?.waitingToSync}
              fallback={
                <Show
                  when={result()?.needsPassword}
                  fallback={
                    <p class="error-text">
                      {result()?.tooMany
                        ? t('pending.tooMany', { circle: props.circleName || t('circles.thisCircle') })
                        : result()?.error}
                    </p>
                  }
                >
                  <div class="error-text">
                    <p>{t('circles.needsPasswordBody')}</p>
                    <button class="btn primary" onClick={() => void authStore.unlockSigningAtAccountPage()}>
                      {t('circles.enterPassword')}
                    </button>
                  </div>
                </Show>
              }
            >
              <p class="error-text">{t('circles.notDoneWaitingToSync')}</p>
            </Show>
          </Show>
          <div class="modal-actions">
            <button class="btn secondary" onClick={handleClose}>
              {t('circles.cancel')}
            </button>
            <button
              class="btn primary"
              onClick={() => void handleInvite()}
              disabled={isInviting() || !email().trim()}
            >
              {isInviting() ? t('circles.sending') : t('circles.sendInvite')}
            </button>
          </div>
        </Show>
        <Show when={result()?.success}>
          <div class="invite-success">
            <Show
              when={result()?.kept}
              fallback={
                <>
                  <p>{inviteSentText(t, result()?.delivery, result()?.sentTo || '')}</p>
                  {/* They are let in as soon as any member's app is online; nobody approves anything. */}
                  <p>{t('circles.inviteOpensSoon')}</p>
                </>
              }
            >
              {/* The waiting line, or the line for an address
                  that couldn't be checked; it shows, with Cancel, in the circle's list. */}
              <p data-testid="invite-kept">
                {t(result()?.waitsForCheck ? 'pending.waiting.inviteCheck' : 'pending.waiting.invite', { email: result()?.sentTo || '' })}{' '}
                {t('pending.tabOpen')}
              </p>
            </Show>
            <Show when={result()?.warning}>
              <p class="invite-warning">{result()?.warning}</p>
            </Show>
          </div>
          <div class="modal-actions">
            <button class="btn primary" onClick={handleClose}>
              {t('circles.done')}
            </button>
          </div>
        </Show>
      </Dialog>
    </div>
  );
};

export default InviteModal;
