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
 * Circle Invites Modal: manage pending circle invitations
 */

import { createUniqueId, Component, createSignal, createEffect, on, Show, For } from 'solid-js';
import { useT } from '../lib/i18n';
import { bucketDayOver, formatBucketDay } from '../lib/bucketDay';
import { pickInvitesCircle } from '../lib/invitesCircle';
import { circlesStore, type PendingInvite } from '../stores/circles';
import { PendingChangesFor } from './PendingChanges';
import Dialog from './Dialog';

interface Circle {
  id: string;
  name: string;
  isOwner?: boolean;
}

/**
 * "Invite to {email}" with the address in bold, wherever the language puts it:
 * the sentence is split at {email} and the address goes in as text, so nothing
 * is ever parsed as HTML.
 */
const withEmail = (sentence: string, email: string) =>
  sentence.split('{email}').flatMap((part, i) => (i === 0 ? [part] : [<strong>{email}</strong>, part]));

interface CircleInvitesModalProps {
  isOpen: boolean;
  onClose: () => void;
  circles: Circle[];
  /** The circle it was opened from: shown first, if you manage its invitations. */
  circleId?: string | null;
}

const CircleInvitesModal: Component<CircleInvitesModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [selectedCircle, setSelectedCircle] = createSignal<string>('');
  const [invites, setInvites] = createSignal<PendingInvite[]>([]);
  const [revoking, setRevoking] = createSignal<string | null>(null);
  /** The list couldn't be read: said, with Try again, never "No pending invites". */
  const [loadFailed, setLoadFailed] = createSignal(false);

  // The circles whose invitations you manage: those you own, and those the
  // roster lists you an admin of (the server checks the role again).
  const managedCircles = () =>
    props.circles.filter((c) => c.isOwner === true || circlesStore.membershipView(c.id)?.isOwnerOrAdmin === true);

  // Load invites when modal opens or circle changes
  createEffect(() => {
    if (props.isOpen && selectedCircle()) {
      loadInvites(selectedCircle());
    }
  });

  // Each time it opens: the circle it was opened from, if it is one of yours,
  // else your first (lib/invitesCircle).
  createEffect(on(() => props.isOpen, (open) => {
    if (open) setSelectedCircle(pickInvitesCircle(props.circleId, managedCircles()));
  }));
  // A circle that leaves the list while it is open (deleted) is replaced the same way.
  createEffect(() => {
    if (!props.isOpen) return;
    const managed = managedCircles();
    const current = selectedCircle();
    if (current && managed.some((c) => c.id === current)) return;
    setSelectedCircle(pickInvitesCircle(props.circleId, managed));
  });

  const loadInvites = async (circleId: string) => {
    setLoading(true);
    setError(null);
    setLoadFailed(false);
    try {
      const fetchedInvites = await circlesStore.fetchPendingInvites(circleId);
      // Another circle was picked meanwhile: its own read decides what shows.
      if (circleId !== selectedCircle()) return;
      setInvites(fetchedInvites ?? []);
      setLoadFailed(fetchedInvites === null);
    } catch (e) {
      if (circleId === selectedCircle()) setError(e instanceof Error ? e.message : t('circleInvites.loadFailed'));
    } finally {
      if (circleId === selectedCircle()) setLoading(false);
    }
  };

  // Revoke asks first, as Delete Circle and Delete Place do: a mis-tap would
  // void an invite the recipient may already hold. One inline step, on the
  // row.
  const [confirmingId, setConfirmingId] = createSignal<string | null>(null);

  const handleRevoke = async (inviteId: string) => {
    if (!selectedCircle()) return;

    setConfirmingId(null);
    setRevoking(inviteId);
    setError(null);

    try {
      const result = await circlesStore.revokeInvite(selectedCircle(), inviteId);
      if (result.success) {
        setInvites(prev => prev.filter(inv => inv.id !== inviteId));
      } else {
        setError(result.error || t('circleInvites.revokeFailed'));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t('circleInvites.revokeFailed'));
    } finally {
      setRevoking(null);
    }
  };

  // Day buckets only have day precision: don't show time, and show their UTC
  // day, never the evening before.
  const formatDate = (date: Date) => formatBucketDay(date);

  // Known only by its day: expired once that whole UTC day is over.
  const isExpired = (expiresAt: Date) => bucketDayOver(expiresAt);

  const handleClose = () => {
    setSelectedCircle('');
    setInvites([]);
    setError(null);
    props.onClose();
  };

  return (
    <Show when={props.isOpen}>
      <div class="modal-overlay" onClick={handleClose}>
        <Dialog class="modal circle-invites-modal" labelledBy={titleId} onEscape={handleClose}>
          <div class="modal-header">
            <h2 id={titleId}>{t('circleInvites.title')}</h2>
            <button class="modal-close" onClick={handleClose} aria-label={t('common.close')}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div class="modal-body">
            <Show
              when={managedCircles().length > 0}
              fallback={
                <div class="empty-state">
                  <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                    <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                    <circle cx="9" cy="7" r="4" />
                    <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                  </svg>
                  <p>{t('circleInvites.noOwnedCircles')}</p>
                </div>
              }
            >
              {/* Circle Selection */}
              <div class="form-group">
                <label>{t('circleInvites.selectCircle')}</label>
                <select
                  class="form-select"
                  value={selectedCircle()}
                  onChange={(e) => setSelectedCircle(e.currentTarget.value)}
                >
                  <For each={managedCircles()}>
                    {(circle) => (
                      <option value={circle.id}>{circle.name}</option>
                    )}
                  </For>
                </select>
              </div>

              <Show when={error()}>
                <div class="error-message">{error()}</div>
              </Show>
              <Show when={loadFailed()}>
                <div class="error-message" role="alert" data-testid="invites-load-failed">
                  {t('circleInvites.loadFailed')}{' '}
                  <button class="btn secondary small" onClick={() => void loadInvites(selectedCircle())}>
                    {t('circles.retry')}
                  </button>
                </div>
              </Show>

              {/* Invitations kept to go out once this browser catches up. */}
              <PendingChangesFor circleId={selectedCircle()} which={(c) => c.kind === 'invite'} />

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
                  when={invites().length > 0 || loadFailed()}
                  fallback={
                    <div class="empty-state">
                      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                        <line x1="16" y1="2" x2="16" y2="6" />
                        <line x1="8" y1="2" x2="8" y2="6" />
                        <line x1="3" y1="10" x2="21" y2="10" />
                      </svg>
                      <p>{t('circleInvites.noInvites')}</p>
                      <p class="hint">{t('circleInvites.noInvitesHint', { invite: t('circles.inviteShort') })}</p>
                    </div>
                  }
                >
                  <div class="invites-list">
                    <For each={invites()}>
                      {(invite) => (
                        <div class={`invite-item ${isExpired(invite.expiresAt) ? 'expired' : ''}`}>
                          <div class="invite-info">
                            <div class="invite-details">
                              <span class="label">
                                {invite.email
                                  ? withEmail(t('circleInvites.inviteTo'), invite.email)
                                  : t('circleInvites.pendingInvite')}
                              </span>
                            </div>
                            <div class="invite-dates">
                              <span class="created">
                                {t('circleInvites.createdOn', { date: formatDate(invite.createdAt) })}
                              </span>
                              <span class={`expires ${isExpired(invite.expiresAt) ? 'expired' : ''}`}>
                                {isExpired(invite.expiresAt)
                                  ? t('circleInvites.expired')
                                  : t('circleInvites.expiresOn', { date: formatDate(invite.expiresAt) })}
                              </span>
                            </div>
                            {/* Its renewal, kept until this browser catches up. */}
                            <PendingChangesFor
                              circleId={selectedCircle()}
                              which={(c) => c.kind === 'renew' && c.inputs.inviteId === invite.id}
                            />
                          </div>
                          <Show
                            when={confirmingId() === invite.id}
                            fallback={
                              <button
                                class="btn btn-danger btn-sm"
                                onClick={() => setConfirmingId(invite.id)}
                                disabled={revoking() === invite.id}
                              >
                                {revoking() === invite.id
                                  ? t('circleInvites.revoking')
                                  : t('circleInvites.revoke')}
                              </button>
                            }
                          >
                            <div class="invite-revoke-confirm" role="group" aria-label={t('circleInvites.revokeConfirm')}>
                              <span>{t('circleInvites.revokeConfirm')}</span>
                              <div class="invite-revoke-confirm-actions">
                                <button
                                  class="btn btn-secondary btn-sm"
                                  onClick={() => setConfirmingId(null)}
                                >
                                  {t('common.cancel')}
                                </button>
                                <button
                                  class="btn btn-danger btn-sm"
                                  onClick={() => handleRevoke(invite.id)}
                                  disabled={revoking() === invite.id}
                                >
                                  {t('circleInvites.revoke')}
                                </button>
                              </div>
                            </div>
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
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
    </Show>
  );
};

export default CircleInvitesModal;
