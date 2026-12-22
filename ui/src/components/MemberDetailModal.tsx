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
 * Member Detail Modal: safety-number verification UI.
 *
 * Shows the 60-digit Signal-style safety number for a peer member, with
 * a copy button, a "Mark as verified" toggle persisted to localStorage,
 * and a collapsed technical-details section showing the raw hex pubkeys.
 * Above it the member's picture (or initials), below it "Hide photo", this
 * account's own choice on this browser (lib/memberHiddenPhoto).
 */

import { createUniqueId, Component, createMemo, createSignal, Show } from 'solid-js';
import { authStore } from '../stores/auth';
import { avatarsStore } from '../stores/avatars';
import { sameId } from '../lib/canonicalId';
import { computeSafetyNumber, getPinnedKeysOrIdentity } from '../lib/crypto';
import {
  isVerified as readVerified,
  setVerified as storeVerified,
  clearVerified,
  type ComparedKeys,
} from '../lib/memberVerification';
import { useT } from '../lib/i18n';
import Dialog from './Dialog';
import MemberAvatar from './MemberAvatar';
import ReportModal from './ReportModal';
import type { ReportSubject } from '../lib/reports';
import { bytesToBase64 } from '../lib/base64Utils';
import { errorLine } from '../lib/errorLine';

interface MemberDetailModalProps {
  circleId: string;
  userId: string;
  memberName: string;
  memberEmail?: string;
  sharingPubkeyHex?: string;
  signingPubkeyHex?: string;
  /** Their letters, as their row has them. */
  initials: string;
  /** Whether their location is live, as their row says. */
  live: boolean;
  onClose: () => void;
}

const MemberDetailModal: Component<MemberDetailModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();
  const [showDetails, setShowDetails] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  // Read/written through lib/memberVerification so the approve-key-change path
  // (MemberKeyChangedModal) can invalidate the marker from the same source of
  // truth. The tick is this account's, for the keys it compared: it shows only
  // while they are the member's pinned keys and the keys on screen.
  const viewer = () => authStore.user()?.id;
  const shownKeys = (): ComparedKeys | null =>
    props.sharingPubkeyHex && props.signingPubkeyHex
      ? { sharing: props.sharingPubkeyHex, signing: props.signingPubkeyHex }
      : null;
  const pinnedKeys = (): ComparedKeys | null => {
    const pin = getPinnedKeysOrIdentity(props.circleId, props.userId);
    return pin ? { sharing: pin.sharingPubkeyHex, signing: pin.signingPubkeyHex } : null;
  };
  const [reporting, setReporting] = createSignal<ReportSubject | null>(null);
  /** Their photo, as drawn here, for a report about it: the JPEG this page opened, and its id. */
  const reportPhoto = async () => {
    const shown = avatarsStore.shownPictureOf(props.userId);
    if (!shown) return;
    let copyImageBase64: string | null = null;
    try {
      copyImageBase64 = bytesToBase64(new Uint8Array(await (await fetch(shown.url)).arrayBuffer()));
    } catch {
      copyImageBase64 = null;
    }
    setReporting({
      kind: 'avatar',
      circleId: props.circleId,
      reportedUserId: props.userId,
      subjectId: shown.avatarId,
      copyText: props.memberName,
      copyImageBase64,
    });
  };
  const [verified, setVerified] = createSignal(
    readVerified(viewer(), props.circleId, props.userId, pinnedKeys(), shownKeys()),
  );

  const safetyNumber = createMemo(() => {
    const selfId = authStore.user()?.id;
    if (!selfId || !props.sharingPubkeyHex || !props.signingPubkeyHex) return '';
    try {
      return computeSafetyNumber(
        selfId,
        props.userId,
        props.sharingPubkeyHex,
        props.signingPubkeyHex,
      );
    } catch (e) {
      console.warn('[MemberDetailModal] computeSafetyNumber failed:', errorLine(e));
      return '';
    }
  });

  const copySafetyNumber = async () => {
    const text = safetyNumber();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.warn('[MemberDetailModal] clipboard write failed:', errorLine(e));
    }
  };

  const toggleVerified = () => {
    if (verified()) {
      clearVerified(viewer(), props.circleId, props.userId);
      setVerified(false);
      return;
    }
    // Only the keys this browser has pinned for them can be vouched for: the
    // keys on screen, when they are those.
    const shown = shownKeys();
    if (!shown) return;
    storeVerified(viewer(), props.circleId, props.userId, shown);
    setVerified(readVerified(viewer(), props.circleId, props.userId, pinnedKeys(), shown));
  };

  return (
    <>
    <div class="modal-overlay" onClick={props.onClose}>
      <Dialog class="modal" style="max-width: 480px;" labelledBy={titleId} onEscape={props.onClose}>
        <div class="member-detail-heading">
          <MemberAvatar initials={props.initials} picture={avatarsStore.pictureUrlOf(props.userId)} live={props.live} />
          <h3 id={titleId}>{props.memberName}</h3>
        </div>
        <Show when={props.memberEmail}>
          <p style="margin-top: -8px; margin-bottom: 16px;">{props.memberEmail}</p>
        </Show>

        <Show
          when={safetyNumber()}
          fallback={
            <p class="error-text">
              {t('securityDetails.memberCodeUnavailable', { name: props.memberName })}
            </p>
          }
        >
          <p style="margin-bottom: 8px;">
            {t('securityDetails.memberCompare', { name: props.memberName })}
          </p>
          <div
            style="
              font-family: 'IBM Plex Mono', 'SF Mono', Monaco, monospace;
              font-size: 1rem;
              line-height: 1.7;
              padding: 16px;
              background: var(--bg-secondary);
              border-radius: 8px;
              text-align: center;
              letter-spacing: 0.05em;
              user-select: all;
              word-break: break-word;
              margin-bottom: 16px;
            "
          >
            {safetyNumber()}
          </div>

          <div class="modal-actions" style="margin-top: 0; margin-bottom: 16px;">
            <button class="btn secondary" onClick={copySafetyNumber}>
              {copied() ? t('common.copied') : t('common.copy')}
            </button>
            <button
              class={`btn ${verified() ? 'primary' : 'secondary'}`}
              onClick={toggleVerified}
              style={verified() ? 'background: var(--success, #2da44e); border-color: var(--success, #2da44e);' : ''}
            >
              {verified() ? t('securityDetails.verified') : t('securityDetails.markVerified')}
            </button>
          </div>
        </Show>

        <button
          class="btn secondary"
          style="width: 100%; margin-bottom: 12px;"
          onClick={() => setShowDetails(!showDetails())}
        >
          {showDetails() ? t('securityDetails.hideTechnical') : t('securityDetails.showTechnical')}
        </button>

        <Show when={showDetails()}>
          <div
            style="
              padding: 12px;
              background: var(--bg-secondary);
              border-radius: 8px;
              font-family: 'IBM Plex Mono', 'SF Mono', Monaco, monospace;
              font-size: 0.7rem;
              word-break: break-all;
              margin-bottom: 16px;
            "
          >
            <div style="margin-bottom: 8px;">
              <strong>{t('common.labelColon', { label: t('securityDetails.userId') })}</strong>
              <br />
              {props.userId}
            </div>
            <div style="margin-bottom: 8px;">
              <strong>{t('common.labelColon', { label: t('securityDetails.encryptionId') })}</strong>
              <br />
              {props.sharingPubkeyHex || t('securityDetails.unknown')}
            </div>
            <div>
              <strong>{t('common.labelColon', { label: t('securityDetails.signatureId') })}</strong>
              <br />
              {props.signingPubkeyHex || t('securityDetails.unknown')}
            </div>
          </div>
        </Show>

        {/* Somebody else's only: your own is in Track settings. */}
        <Show when={!sameId(props.userId, viewer())}>
          <div class="member-hide-photo">
            <label class="toggle-row">
              <span>{t('photo.hide')}</span>
              <input
                type="checkbox"
                checked={avatarsStore.isHidden(props.userId)}
                onChange={(e) => avatarsStore.setHidden(props.userId, e.currentTarget.checked)}
              />
            </label>
          </div>
        </Show>

        {/* Somebody else's only: them, and their photo while one is drawn. */}
        <Show when={!sameId(props.userId, viewer())}>
          <div class="member-report">
            <button
              class="btn secondary"
              onClick={() =>
                setReporting({ kind: 'member', circleId: props.circleId, reportedUserId: props.userId, copyText: props.memberName })
              }
            >
              {t('reports.report')}
            </button>
            <Show when={avatarsStore.shownPictureOf(props.userId)}>
              <button class="btn secondary" onClick={() => void reportPhoto()}>
                {t('reports.reportPhoto')}
              </button>
            </Show>
          </div>
        </Show>

        <div class="modal-actions">
          <button class="btn primary" onClick={props.onClose}>
            {t('common.close')}
          </button>
        </div>
      </Dialog>
    </div>
    {/* Outside the overlay above, so its clicks never reach this modal's close. */}
    <Show when={reporting()}>
      {(subject) => <ReportModal subject={subject()} onClose={() => setReporting(null)} />}
    </Show>
    </>
  );
};

export default MemberDetailModal;
