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
 * Transfer Ownership Modal Component
 *
 * Allows circle owners to transfer ownership to another member. Shows a
 * list of members to select from and confirms the action. On a circle
 * with refresh records it is the hand-over with its record: done, or sent
 * and finishing on its own, or not sent just now.
 */

import { createUniqueId, Component, createEffect, createSignal, For, Show } from 'solid-js';
import { useT } from '../lib/i18n';
import { sameId } from '../lib/canonicalId';
import { avatarsStore } from '../stores/avatars';
import { circlesStore, type CircleMember } from '../stores/circles';
import Dialog from './Dialog';

interface TransferOwnershipModalProps {
  circleId: string;
  circleName: string;
  /** `nameKnown`: a name this page opened, not the "Member" stand-in nor the server's plain one (MapView's members). */
  members: (CircleMember & { nameKnown?: boolean })[];
  currentUserId: string;
  onClose: () => void;
  onSuccess: () => void;
}

const TransferOwnershipModal: Component<TransferOwnershipModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();
  const pickLabelId = createUniqueId();
  const pickGroup = createUniqueId();

  const [selectedMember, setSelectedMember] = createSignal<string | null>(null);
  // The pick was cleared because it could no longer stand (below).
  const [pickAgain, setPickAgain] = createSignal(false);
  const [showConfirm, setShowConfirm] = createSignal(false);
  const [isTransferring, setIsTransferring] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Sent, and finishing on its own (a hand-over not read back as done yet).
  const [willFinish, setWillFinish] = createSignal(false);

  // Filter out current user (owner) from selectable members
  const eligibleMembers = () => props.members.filter((m) => !sameId(m.id, props.currentUserId));
  // Only someone whose name this page can read can be picked, so the owner
  // knows whom they hand the circle to (no "Member" stand-in reaches the
  // confirmation). The others stay listed, disabled, with the reason.
  const pickable = (m: { nameKnown?: boolean }) => m.nameKnown === true;
  // A row's role in the list's own words: a badge for an owner or an admin,
  // nothing for a member, as the map's member list shows it. The raw
  // "member" / "admin" would be English in every language.
  const roleLabel = (role: string | undefined): string | null =>
    role === 'owner' ? t('circles.owner') : role === 'admin' ? t('circles.admin') : null;

  /**
   * The member picked, while still listed and still pickable; else null. A
   * pick can stop standing while the dialog is open: their name stops opening
   * here (after a rotation, before it is sealed again, the row falls back to
   * the server's plain label), or they leave. Confirm and the transfer itself
   * take only this.
   */
  const pickedMember = () => {
    const id = selectedMember();
    const m = id ? eligibleMembers().find((x) => sameId(x.id, id)) : undefined;
    return m && pickable(m) ? m : null;
  };

  // Such a pick is cleared, back at the list, and the dialog says why.
  createEffect(() => {
    if (selectedMember() && !pickedMember() && !isTransferring()) {
      setSelectedMember(null);
      setShowConfirm(false);
      setPickAgain(true);
    }
  });

  const handleTransfer = async () => {
    // Checked again here, at the moment it is sent.
    const newOwnerId = pickedMember()?.id;
    if (!newOwnerId) return;

    setIsTransferring(true);
    setError(null);

    const result = await circlesStore.transferOwnership(props.circleId, newOwnerId);

    if (result.success) {
      props.onSuccess();
      props.onClose();
    } else if (result.errorKey === 'willFinish') {
      setWillFinish(true);
    } else if (result.errorKey === 'notNow') {
      setError(t('transferOwnership.notNow'));
    } else {
      setError(result.error || t('transferOwnership.failed'));
    }

    setIsTransferring(false);
  };

  const selectedMemberName = () => pickedMember()?.name || '';

  return (
    <div class="modal-overlay" onClick={() => props.onClose()}>
      <Dialog class="modal transfer-ownership-modal" labelledBy={titleId} onEscape={() => props.onClose()}>
        <Show when={willFinish()}>
          <h3 id={titleId}>{t('transferOwnership.title')}</h3>
          <p class="hint-text">{t('transferOwnership.willFinish')}</p>
          <div class="modal-actions">
            <button class="btn secondary" onClick={() => props.onClose()}>{t('common.close')}</button>
          </div>
        </Show>
        <Show when={!willFinish()}>
        <Show when={!showConfirm()} fallback={
          // Confirmation step
          <>
            <h3 id={titleId}>{t('transferOwnership.title')}</h3>
            <p class="confirm-message">
              {t('transferOwnership.confirm', {
                circle: props.circleName,
                member: selectedMemberName()
              })}
            </p>
            <p class="warning-text">{t('transferOwnership.warning')}</p>

            <Show when={error()}>
              <div class="error-message">{error()}</div>
            </Show>

            <div class="modal-actions">
              <button
                class="btn secondary"
                onClick={() => setShowConfirm(false)}
                disabled={isTransferring()}
              >
                {t('common.cancel')}
              </button>
              <button
                class="btn danger"
                onClick={handleTransfer}
                disabled={isTransferring()}
              >
                {isTransferring() ? t('transferOwnership.transferring') : t('transferOwnership.transfer')}
              </button>
            </div>
          </>
        }>
          {/* Selection step */}
          <>
            <h3 id={titleId}>{t('transferOwnership.title')}</h3>
            <p class="hint-text">{t('transferOwnership.description')}</p>

            <div class="form-group">
              <label id={pickLabelId}>{t('transferOwnership.selectMember')}</label>
              <Show when={pickAgain()}>
                <p class="member-select-again" role="status">{t('transferOwnership.pickAgain')}</p>
              </Show>
              {/* Radio buttons, so the keyboard picks (arrow keys skip the
                  disabled ones) and a row that can't be picked says so to a
                  screen reader. */}
              <div class="member-select-list" role="radiogroup" aria-labelledby={pickLabelId}>
                <For each={eligibleMembers()}>
                  {(member) => {
                    const noteId = createUniqueId();
                    return (
                      <label class={`member-select-item ${sameId(selectedMember(), member.id) ? 'selected' : ''} ${pickable(member) ? '' : 'disabled'}`}>
                        <input
                          type="radio"
                          class="member-select-radio"
                          name={pickGroup}
                          value={member.id}
                          checked={sameId(selectedMember(), member.id)}
                          disabled={!pickable(member)}
                          aria-describedby={pickable(member) ? undefined : noteId}
                          onChange={() => {
                            if (!pickable(member)) return;
                            setPickAgain(false);
                            setSelectedMember(member.id);
                          }}
                        />
                        <div class="member-avatar" aria-hidden="true">
                          <Show when={avatarsStore.pictureUrlOf(member.id)} fallback={member.name.charAt(0).toUpperCase()}>
                            {(src) => <img class="avatar-picture" src={src()} alt="" />}
                          </Show>
                        </div>
                        <div class="member-info">
                          <span class="member-name">{member.name}</span>
                          <Show when={roleLabel(member.role)}>
                            {(label) => <span class="member-role">{label()}</span>}
                          </Show>
                          <Show when={!pickable(member)}>
                            <span id={noteId} class="member-select-note">{t('transferOwnership.nameNotShownYet')}</span>
                          </Show>
                        </div>
                        <Show when={sameId(selectedMember(), member.id)}>
                          <svg class="check-icon" aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                        </Show>
                      </label>
                    );
                  }}
                </For>

                <Show when={eligibleMembers().length === 0}>
                  <p class="no-members">{t('circles.noMembers')}</p>
                </Show>
              </div>
            </div>

            {/* The button names the transfer,
                as "Save" would not in a
                dialog whose own warning is
                that the action cannot be
                undone. With nobody eligible
                the list says so and only
                Close remains. */}
            <div class="modal-actions">
              <button class="btn secondary" onClick={() => props.onClose()}>
                {eligibleMembers().length === 0 ? t('common.close') : t('common.cancel')}
              </button>
              <Show when={eligibleMembers().length > 0}>
                <button
                  class="btn primary"
                  onClick={() => {
                    if (pickedMember()) setShowConfirm(true);
                  }}
                  disabled={!pickedMember()}
                >
                  {t('transferOwnership.transfer')}
                </button>
              </Show>
            </div>
          </>
        </Show>
        </Show>
      </Dialog>
    </div>
  );
};

export default TransferOwnershipModal;
