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
 * Received Invites Modal: view and respond to circle invitations received by the user
 */

import { createUniqueId, Component, createSignal, createEffect, Show, For } from 'solid-js';
import LocationConsentModal from './LocationConsentModal';
import { useT } from '../lib/i18n';
import { formatBucketDay } from '../lib/bucketDay';
import { circlesStore, type ReceivedInvite } from '../stores/circles';
import LimitPrompt from './LimitPrompt';
import Dialog from './Dialog';
import ReportModal from './ReportModal';
import type { ReportSubject } from '../lib/reports';

interface ReceivedInvitesModalProps {
  isOpen: boolean;
  onClose: () => void;
  /**
   * Called after an invite is accepted, so the host page can reload the circle
   * list it actually renders from.
   *
   * `acceptReceivedInvite` already calls `circlesStore.fetchCircles()`, but
   * that fills the store's list, and the map, the circle picker and the
   * members panel read MapView's own, which it mirrors back over the store's
   * on every load (`replaceCircles`). Without this the new circle would stay
   * invisible until a page reload.
   */
  onAccepted?: () => void | Promise<void>;
}

const ReceivedInvitesModal: Component<ReceivedInvitesModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [accepting, setAccepting] = createSignal<string | null>(null);
  const [declining, setDeclining] = createSignal<string | null>(null);
  const [successMsg, setSuccessMsg] = createSignal<string | null>(null);
  /** A plain outcome, neither failure nor success: declining
   *  the notice. Shown through `error`, it would tell
   *  somebody their own deliberate answer had failed. */
  const [noticeMsg, setNoticeMsg] = createSignal<string | null>(null);
  const [blocking, setBlocking] = createSignal<string | null>(null);
  const [reporting, setReporting] = createSignal<ReportSubject | null>(null);
  /** The invite whose location notice is on screen, if any. */
  const [consentFor, setConsentFor] = createSignal<{ inviteId: string; circleName: string } | null>(null);

  // Load received invites when modal opens
  createEffect(() => {
    if (props.isOpen) {
      loadInvites();
    }
  });

  const loadInvites = async () => {
    setLoading(true);
    setError(null);
    setSuccessMsg(null);
    try {
      await circlesStore.fetchReceivedInvites();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('circleInvites.loadFailed'));
    } finally {
      setLoading(false);
    }
  };

  /**
   * Tapping Accept opens the location notice. Nothing touches the circle until
   * it is answered, so declining leaves the invite exactly as it was, as if
   * Accept had never been pressed.
   */
  const handleAccept = (inviteId: string, circleName: string) => {
    setError(null);
    setSuccessMsg(null);
    setNoticeMsg(null);
    setConsentFor({ inviteId, circleName });
  };

  const onConsentAnswer = async (agreed: boolean, noticeVersion: string | null) => {
    const pending = consentFor();
    setConsentFor(null);
    if (!pending) return;
    if (!agreed) {
      setSuccessMsg(null);
      // Not agreeing is not joining, and nothing else happens: the
      // invitation stays pending, to come back to.
      setNoticeMsg(t('receivedInvites.notJoined', { circle: pending.circleName }));
      return;
    }
    const inviteId = pending.inviteId;
    setAccepting(inviteId);
    try {
      const result = await circlesStore.acceptReceivedInvite(inviteId, noticeVersion ?? 'unknown');
      if (result.success) {
        setSuccessMsg(t('receivedInvites.accepted'));
        // Awaited: the host reload is what makes the circle appear, so a
        // failure there should surface as an error rather than a success
        // message over a list that still does not contain the circle.
        await props.onAccepted?.();
      } else if (result.errorKey === 'invitationRenewing') {
        // Not a failure and not an errand. The circle renews it, and the
        // store accepts it by itself once it names this account.
        setNoticeMsg(t('circles.invitationRenewing', { inviter: result.inviter || t('circles.inviterFallback') }));
      } else if (result.errorKey === 'invitationOtherAddress') {
        // Said, not reported: nothing can make it this account's.
        setNoticeMsg(t('circles.invitationOtherAddress'));
      } else if (result.errorKey === 'invitationInviterGone') {
        setNoticeMsg(t('circles.invitationInviterGone'));
      } else {
        setError(result.error || t('receivedInvites.acceptFailed'));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t('receivedInvites.acceptFailed'));
    } finally {
      setAccepting(null);
    }
  };

  const handleDecline = async (inviteId: string) => {
    if (!confirm(t('receivedInvites.declineConfirm'))) return;

    setDeclining(inviteId);
    setError(null);
    setSuccessMsg(null);

    try {
      const result = await circlesStore.declineReceivedInvite(inviteId);
      if (result.success) {
        setSuccessMsg(t('receivedInvites.declined'));
      } else {
        setError(result.error || t('receivedInvites.declineFailed'));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t('receivedInvites.declineFailed'));
    } finally {
      setDeclining(null);
    }
  };

  /** Block beside Decline and Join: asked first; the sender is not told. */
  const handleBlock = async (invite: ReceivedInvite) => {
    const name = invite.inviterDisplayName;
    if (!confirm(name ? t('receivedInvites.blockConfirm', { name }) : t('receivedInvites.blockConfirmUnknown'))) return;
    setBlocking(invite.id);
    setError(null);
    setSuccessMsg(null);
    setNoticeMsg(null);
    const result = await circlesStore.blockReceivedInviteSender(invite.id);
    setBlocking(null);
    if (result.success) setSuccessMsg(t('receivedInvites.blocked'));
    else setError(result.listFull ? t('blockedPeople.full') : t('receivedInvites.blockFailed'));
  };

  /** What the row shows of an invitation, for a report's copy. */
  const invitationAsShown = (invite: ReceivedInvite): string | null =>
    invite.inviterDisplayName && invite.circleName
      ? `${invite.inviterDisplayName}: ${invite.circleName}`
      : invite.inviterDisplayName || invite.circleName || null;

  // A day bucket: its UTC day, never the evening before.
  const formatDate = (date: Date) => formatBucketDay(date);

  const handleClose = () => {
    setError(null);
    setSuccessMsg(null);
    props.onClose();
  };

  return (
    <Show when={props.isOpen}>
      <div class="modal-overlay" onClick={handleClose}>
        <Dialog class="modal received-invites-modal" labelledBy={titleId} onEscape={handleClose}>
          <div class="modal-header">
            <h2 id={titleId}>{t('receivedInvites.title')}</h2>
            <button class="modal-close" onClick={handleClose} aria-label={t('common.close')}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div class="modal-body">
            <Show when={error()}>
              <Show when={circlesStore.limitError()} fallback={<div class="error-message">{error()}</div>}>
                {(li) => (
                  <LimitPrompt errorCode={li().errorCode} quota={li().quota} error={li().error} />
                )}
              </Show>
            </Show>

            <Show when={noticeMsg()}>
              <div class="notice-message">{noticeMsg()}</div>
            </Show>

            <Show when={successMsg()}>
              <div class="success-message">{successMsg()}</div>
            </Show>

            <Show
              when={!loading()}
              fallback={
                <div class="loading-state">
                  <span class="spinner" />
                  <span>{t('common.loading')}</span>
                </div>
              }
            >
              <Show
                when={circlesStore.receivedInvites().length > 0}
                fallback={
                  <div class="empty-state">
                    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                      <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" />
                      <polyline points="22,6 12,13 2,6" />
                    </svg>
                    <p>{t('receivedInvites.noInvites')}</p>
                  </div>
                }
              >
                <div class="invites-list">
                  <For each={circlesStore.receivedInvites()}>
                    {(invite) => (
                      <div class="invite-item">
                        <div class="invite-info">
                          <div class="invite-details">
                            <span class="label">
                              {/* The first-run invitation's sentences (lib/firstRunInvitation.ts). */}
                              {invite.inviterDisplayName && invite.circleName
                                ? t('circles.invitedYouToCircle', { name: invite.inviterDisplayName, circle: invite.circleName })
                                : invite.circleName
                                ? t('circles.invitedYouToNamedCircle', { circle: invite.circleName })
                                : invite.inviterDisplayName
                                ? t('circles.invitedYouToACircle', { name: invite.inviterDisplayName })
                                : t('circles.invitedYou')}
                            </span>
                          </div>
                          <div class="invite-dates">
                            <span class="expires">
                              {t('circleInvites.expiresOn', { date: formatDate(invite.expiresAt) })}
                            </span>
                          </div>
                          <Show when={invite.renewalRequested && !invite.notRenewable}>
                            <p class="hint">
                              {t('circles.invitationRenewing', {
                                inviter: invite.inviterDisplayName || t('circles.inviterFallback'),
                              })}
                            </p>
                          </Show>
                          <Show when={invite.notRenewable}>
                            <p class="hint">{t('circles.invitationInviterGone')}</p>
                          </Show>
                          {/* What joining means, before the choice. */}
                          <p class="hint">{t('receivedInvites.joinMeans')}</p>
                        </div>
                        <div class="invite-actions">
                          <button
                            class="btn btn-primary btn-sm"
                            onClick={() =>
                              handleAccept(
                                invite.id,
                                // The notice names the circle when the invite
                                // carries its name; a sealed one it can't read
                                // yet is "this circle", in the page's language.
                                invite.circleName || t('circles.thisCircle'),
                              )
                            }
                            disabled={accepting() === invite.id || declining() === invite.id}
                          >
                            {accepting() === invite.id
                              ? t('common.loading')
                              : t('receivedInvites.accept')}
                          </button>
                          <button
                            class="btn btn-danger btn-sm"
                            onClick={() => handleDecline(invite.id)}
                            disabled={accepting() === invite.id || declining() === invite.id}
                          >
                            {declining() === invite.id
                              ? t('common.loading')
                              : t('receivedInvites.decline')}
                          </button>
                          {/* Block and Report beside Decline and Join. */}
                          <button
                            class="btn btn-secondary btn-sm"
                            onClick={() => void handleBlock(invite)}
                            disabled={accepting() === invite.id || declining() === invite.id || blocking() === invite.id}
                          >
                            {blocking() === invite.id ? t('common.loading') : t('blockedPeople.block')}
                          </button>
                          <button
                            class="btn btn-secondary btn-sm"
                            onClick={() =>
                              setReporting({ kind: 'invitation', subjectId: invite.id, copyText: invitationAsShown(invite) })
                            }
                          >
                            {t('reports.report')}
                          </button>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          </div>

          <div class="modal-footer">
            <button class="btn btn-secondary" onClick={handleClose}>
              {t('common.close')}
            </button>
          </div>
        </Dialog>
      </div>

      <Show when={reporting()}>
        {(subject) => <ReportModal subject={subject()} onClose={() => setReporting(null)} />}
      </Show>

      {/* Sits above this modal. Rendered last so it stacks on top, and it has no
          dismiss-on-backdrop of its own: the two buttons are the only exits. */}
      <Show when={consentFor()}>
        {(pending) => (
          <LocationConsentModal
            purpose="join"
            circleName={pending().circleName}
            onAnswer={onConsentAnswer}
          />
        )}
      </Show>
    </Show>
  );
};

export default ReceivedInvitesModal;
