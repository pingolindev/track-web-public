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
 * Support Ticket Modal Component
 *
 * Allows users to submit support tickets directly from the Track UI.
 * Posts to the auth API's /api/v1/support/ticket endpoint.
 */

import { createUniqueId, Component, createSignal, Show } from 'solid-js';
import { useT } from '../lib/i18n';
import { apiPost, isApiSuccess } from '../lib/apiClient';
import Dialog from './Dialog';

interface SupportTicketModalProps {
  onClose: () => void;
}

const SupportTicketModal: Component<SupportTicketModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();

  const [subject, setSubject] = createSignal('');
  const [message, setMessage] = createSignal('');
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [success, setSuccess] = createSignal(false);

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (loading()) return;

    const trimmedSubject = subject().trim();
    const trimmedMessage = message().trim();

    if (!trimmedSubject) {
      setError(t('support.subjectRequired'));
      return;
    }
    if (!trimmedMessage) {
      setError(t('support.messageRequired'));
      return;
    }

    setLoading(true);
    setError(null);

    const result = await apiPost<{ ticket_id: number; message: string }>(
      '/api/v1/support/ticket',
      {
        subject: trimmedSubject,
        message: trimmedMessage,
        category: 'track',
      }
    );

    if (isApiSuccess(result)) {
      setSuccess(true);
    } else {
      setError(result.error || t('support.submitFailed'));
    }
    setLoading(false);
  };

  return (
    <div class="modal-overlay" onClick={() => props.onClose()}>
      <Dialog class="modal support-ticket-modal" labelledBy={titleId} onEscape={() => props.onClose()}>
        <h3 id={titleId}>{t('support.title')}</h3>
        <p class="hint-text">{t('support.description')}</p>

        <Show when={success()}>
          <div class="success-message">{t('support.success')}</div>
          <div class="modal-actions">
            <button class="btn secondary" onClick={() => props.onClose()}>
              {t('common.close')}
            </button>
          </div>
        </Show>

        <Show when={!success()}>
          <form onSubmit={handleSubmit}>
            <Show when={error()}>
              <div class="error-message">{error()}</div>
            </Show>

            <div class="form-group">
              <label for="support-subject">{t('support.subject')}</label>
              <input
                id="support-subject"
                type="text"
                value={subject()}
                onInput={(e) => setSubject(e.currentTarget.value)}
                placeholder={t('support.subjectPlaceholder')}
                maxLength={200}
              />
            </div>

            <div class="form-group">
              <label for="support-message">{t('support.message')}</label>
              <textarea
                id="support-message"
                class="form-textarea"
                value={message()}
                onInput={(e) => setMessage(e.currentTarget.value)}
                placeholder={t('support.messagePlaceholder')}
                rows={6}
                maxLength={5000}
              />
            </div>

            <div class="modal-actions">
              <button
                type="button"
                class="btn secondary"
                onClick={() => props.onClose()}
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                class="btn primary"
                disabled={loading()}
              >
                {loading() ? t('support.submitting') : t('support.submit')}
              </button>
            </div>
          </form>
        </Show>
      </Dialog>
    </div>
  );
};

export default SupportTicketModal;
