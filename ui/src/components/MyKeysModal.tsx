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
 * Security details: this browser's own public values (encryption ID, signature
 * ID and user ID), the counterpart of what a member sees for us under "Show
 * technical details" in `MemberDetailModal`. The web port of track-android's
 * `MyKeysFragment` / track-ios's `MyKeysView`.
 *
 * There is no "my security code" here: a code is computed over both parties'
 * values (`computeSafetyNumber`), so it only exists for a pair and lives on the
 * member's panel.
 *
 * The copy is one line on purpose. Nothing here is secret: all three values
 * are published to the server.
 */

import { createUniqueId, Component, createSignal, Show } from 'solid-js';
import { authStore } from '../stores/auth';
import { getMyPublicKeyHex, getSigningPublicKeyHex } from '../lib/crypto';
import { useT } from '../lib/i18n';
import Dialog from './Dialog';
import { errorLine } from '../lib/errorLine';

interface MyKeysModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const MyKeysModal: Component<MyKeysModalProps> = (props) => {
  const t = useT();
  const unavailable = () => t('securityDetails.unavailable');
  const titleId = createUniqueId();
  const [copied, setCopied] = createSignal(false);
  // The values themselves wait behind a disclosure, as on a member's panel.
  const [showValues, setShowValues] = createSignal(false);

  // Both getters throw when no keypair is loaded (fail-closed, so a rotation
  // can't silently wrap to a server-supplied "self" key). A session still
  // locked hits that path, so render "Unavailable" rather than tearing the
  // modal down.
  //
  // Plain functions, NOT createMemo: the keys live in module state inside
  // lib/crypto, not in a signal, so a memo would cache whatever was true when
  // this component first mounted (MapView mounts it once, closed, possibly
  // before the keypair is installed) and show "Unavailable" for the rest of the
  // session. Re-reading on each open is correct and costs nothing.
  const sharingHex = (): string | null => {
    try {
      return getMyPublicKeyHex();
    } catch {
      return null;
    }
  };

  const signingHex = (): string | null => {
    try {
      return getSigningPublicKeyHex();
    } catch {
      return null;
    }
  };

  const userId = (): string | null => authStore.user()?.id ?? null;

  const copyAll = async () => {
    const text = [
      t('securityDetails.encryptionId'),
      sharingHex() ?? unavailable(),
      '',
      t('securityDetails.signatureId'),
      signingHex() ?? unavailable(),
      '',
      t('securityDetails.userId'),
      userId() ?? unavailable(),
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.warn('[MyKeysModal] clipboard write failed:', errorLine(e));
    }
  };

  const keyRow = (label: string, value: string | null) => (
    <div style="margin-bottom: 12px;">
      <strong style="display: block; margin-bottom: 4px;">{label}</strong>
      <div
        style={`
          font-family: 'IBM Plex Mono', 'SF Mono', Monaco, monospace;
          font-size: 11px;
          word-break: break-all;
          user-select: all;
          padding: 8px;
          background: var(--bg-secondary);
          border-radius: 6px;
          ${value ? '' : 'opacity: 0.6;'}
        `}
      >
        {value ?? unavailable()}
      </div>
    </div>
  );

  return (
    <Show when={props.isOpen}>
      <div class="modal-overlay" onClick={props.onClose}>
        <Dialog class="modal" style="max-width: 480px;" labelledBy={titleId} onEscape={props.onClose}>
          {/* The title is the same string
              as the sidebar row that opens
              this dialog: `sidebar.myKeys`
              is that row's own key. */}
          <h3 id={titleId}>{t('sidebar.myKeys')}</h3>
          <p>{t('securityDetails.myPublishes')}</p>

          <button
            class="btn secondary"
            style="width: 100%; margin-bottom: 12px;"
            aria-expanded={showValues()}
            onClick={() => setShowValues(!showValues())}
          >
            {showValues() ? t('securityDetails.hideTechnical') : t('securityDetails.showTechnical')}
          </button>

          <Show when={showValues()}>
            <div style="margin-top: 4px;">
              {/* The phones' names for the same values (MemberDetailView, strings.xml) and the
                  member panel's: no "key" on screen. */}
              {keyRow(t('securityDetails.encryptionId'), sharingHex())}
              {keyRow(t('securityDetails.signatureId'), signingHex())}
              {keyRow(t('securityDetails.userId'), userId())}
            </div>
          </Show>

          <div class="modal-actions">
            <button class="btn secondary" onClick={copyAll}>
              {copied() ? t('common.copied') : t('common.copy')}
            </button>
            <button class="btn primary" onClick={props.onClose}>
              {t('common.close')}
            </button>
          </div>
        </Dialog>
      </div>
    </Show>
  );
};

export default MyKeysModal;
