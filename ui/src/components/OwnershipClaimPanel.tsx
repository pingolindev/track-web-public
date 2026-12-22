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
 * The ownership-claim panel on the circle screen.
 *
 * Three readers, three jobs: the owner refuses, the claimant withdraws, and
 * every other member is told: the GET is readable by any active member.
 *
 * When there is no live claim this renders nothing on its own. Asking to take
 * over is triggered from the owner's row in the roster, because the action is
 * about that one person. The host page raises `askOpen`; the explanation and
 * the confirm still live here, with the rest of the claim UI.
 *
 * The trigger is deliberately NOT gated on the viewer's cached roster role:
 * `claim_ownership` calls `verify_circle_role(&["admin"])`, and the server's
 * refusal is what gets shown. A client that pre-judged it would hide the
 * control from somebody the server would have allowed, and a stale roster is
 * exactly the state a circle with an absent owner drifts into.
 */
import { Component, Show, createSignal, createEffect } from 'solid-js';
import { ownershipClaimsStore } from '../stores/ownershipClaims';
import { claimPresentation, claimUrgencyText } from '../lib/ownershipClaim';
import { useT } from '../lib/i18n';

interface OwnershipClaimPanelProps {
  circleId: string;
  isOwner: boolean;
  /** The reader's own user id, for spotting their own claim. */
  viewerUserId?: string | null;
  /** The claimant's display name from the roster, when there is one. */
  claimantName?: string | null;
  /**
   * Raised by the host when the reader taps "ask to take over" on the owner's
   * row in the roster. Opens the explanation + confirm below.
   */
  askOpen?: boolean;
  /** Called when that confirm closes, either way. */
  onAskClose?: () => void;
}

const OwnershipClaimPanel: Component<OwnershipClaimPanelProps> = (props) => {
  const t = useT();
  const [confirming, setConfirming] = createSignal<'open' | 'refuse' | 'withdraw' | null>(null);

  // Re-read whenever the selected circle changes. A claim opened on a phone has
  // to appear here without a reload.
  createEffect(() => {
    const id = props.circleId;
    if (id) void ownershipClaimsStore.refresh(id);
  });

  const presentation = () =>
    claimPresentation({
      claim: ownershipClaimsStore.claimFor(props.circleId),
      viewerUserId: props.viewerUserId,
      viewerIsOwner: props.isOwner,
      claimantName: props.claimantName,
      t,
    });

  const act = async (what: 'open' | 'refuse' | 'withdraw') => {
    setConfirming(null);
    if (what === 'open') {
      await ownershipClaimsStore.open(props.circleId);
      // The trigger lives on the roster row, so the host owns that state and
      // has to be told the confirm is finished with.
      props.onAskClose?.();
    } else if (what === 'refuse') await ownershipClaimsStore.refuse(props.circleId);
    else await ownershipClaimsStore.withdraw(props.circleId);
  };

  return (
    <>
      <Show when={presentation()}>
        {(p) => (
          <div class={`ownership-claim ${p().viewer === 'owner' ? 'urgent' : ''}`} data-testid="ownership-claim-summary">
            <div class="ownership-claim-head">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                <circle cx="12" cy="7" r="4" />
                <line x1="19" y1="2" x2="19" y2="8" />
                <line x1="22" y1="5" x2="16" y2="5" />
              </svg>
              <h4>{p().title}</h4>
            </div>

            {/* The message carries paragraph breaks; preserve them rather than
                collapsing four sentences into a wall. */}
            <p class="ownership-claim-message">{p().message}</p>

            <Show when={p().deadlineText}>
              <div class="ownership-claim-deadline">
                <span class="ownership-claim-deadline-label">{t('ownershipClaim.passesOn')}</span>
                {/* Rendered in the reader's own timezone. The wire value is UTC,
                    and the server's push says so: an owner far enough east or
                    west could otherwise read a date a whole day off. */}
                <span class="ownership-claim-deadline-value">{p().deadlineText}</span>
                <Show when={p().daysRemaining !== null}>
                  <span class="ownership-claim-urgency">{claimUrgencyText(p().daysRemaining!, t)}</span>
                </Show>
              </div>
            </Show>

            <Show when={p().showRefuse}>
              <Show
                when={confirming() === 'refuse'}
                fallback={
                  <button
                    class="btn btn-primary btn-small"
                    disabled={ownershipClaimsStore.isBusy(props.circleId)}
                    onClick={() => setConfirming('refuse')}
                    data-testid="refuse-ownership-claim"
                  >
                    {t('ownershipClaim.refuseRequest')}
                  </button>
                }
              >
                <div class="ownership-claim-confirm">
                  <p>{t('ownershipClaim.refuseConfirm')}</p>
                  <div class="ownership-claim-actions">
                    <button class="btn btn-secondary btn-small" onClick={() => setConfirming(null)}>{t('common.cancel')}</button>
                    <button
                      class="btn btn-primary btn-small"
                      disabled={ownershipClaimsStore.isBusy(props.circleId)}
                      onClick={() => void act('refuse')}
                    >
                      {t('ownershipClaim.refuse')}
                    </button>
                  </div>
                </div>
              </Show>
            </Show>

            <Show when={p().showWithdraw}>
              <Show
                when={confirming() === 'withdraw'}
                fallback={
                  <button
                    class="btn btn-secondary btn-small"
                    disabled={ownershipClaimsStore.isBusy(props.circleId)}
                    onClick={() => setConfirming('withdraw')}
                    data-testid="withdraw-ownership-claim"
                  >
                    {t('ownershipClaim.withdrawRequest')}
                  </button>
                }
              >
                <div class="ownership-claim-confirm">
                  <p>{t('ownershipClaim.withdrawConfirm')}</p>
                  <div class="ownership-claim-actions">
                    <button class="btn btn-secondary btn-small" onClick={() => setConfirming(null)}>{t('common.cancel')}</button>
                    <button
                      class="btn btn-primary btn-small"
                      disabled={ownershipClaimsStore.isBusy(props.circleId)}
                      onClick={() => void act('withdraw')}
                    >
                      {t('ownershipClaim.withdraw')}
                    </button>
                  </div>
                </div>
              </Show>
            </Show>
          </div>
        )}
      </Show>

      {/* No live claim, the reader does not own the circle, and
          they have asked from the owner's row in the roster. There
          is no button of its own here (see the header comment). */}
      <Show when={!presentation() && !props.isOwner && props.askOpen}>
        <div class="ownership-claim ownership-claim-confirm" data-testid="ownership-claim-ask">
          <p>{t('ownershipClaim.askWhatFor')}</p>
          <p>{t('ownershipClaim.askHowItWorks')}</p>
          <div class="ownership-claim-actions">
            <button class="btn btn-secondary btn-small" onClick={() => props.onAskClose?.()}>{t('common.cancel')}</button>
            <button
              class="btn btn-primary btn-small"
              disabled={ownershipClaimsStore.isBusy(props.circleId)}
              onClick={() => void act('open')}
              data-testid="open-ownership-claim"
            >
              {t('ownershipClaim.ask')}
            </button>
          </div>
        </div>
      </Show>

      <Show when={ownershipClaimsStore.error()}>
        <div class="ownership-claim-error" role="alert">
          {ownershipClaimsStore.error()}
          <button class="link-btn" onClick={() => ownershipClaimsStore.clearError()}>{t('common.dismiss')}</button>
        </div>
      </Show>
    </>
  );
};

export default OwnershipClaimPanel;
