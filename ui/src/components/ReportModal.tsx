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
 * Report: "What's wrong?" (one choice), the support line at once for the
 * categories that need it, the reporter's own words, and "Send a copy" (on)
 * when there is something to copy (lib/reports.ts). Then "Sent." with the
 * reference and the time Pingolin aims to decide in. Nothing is kept in the
 * browser: no list of sent reports anyone else at this computer could find.
 */

import { Component, createSignal, createUniqueId, For, Show } from 'solid-js';
import { apiPost, isApiSuccess } from '../lib/apiClient';
import { useI18n } from '../lib/i18n';
import { browserRegion } from '../lib/browserRegion';
import { helplineFor, helplineParts } from '../lib/helplines';
import {
  COPY_LABEL_KEY,
  REPORT_CATEGORIES,
  SUPPORT_LINE_CATEGORIES,
  MAX_DETAILS,
  hasCopy,
  reportRequest,
  type ReportCategory,
  type ReportSubject,
} from '../lib/reports';
import Dialog from './Dialog';

interface ReportModalProps {
  subject: ReportSubject;
  onClose: () => void;
}

const ReportModal: Component<ReportModalProps> = (props) => {
  const { t, locale } = useI18n();
  // The child helpline for the browser's region, in the page's language
  // (lib/helplines: the shared table).
  const helpline = () => helplineFor(browserRegion(), locale());
  const titleId = createUniqueId();
  const groupName = createUniqueId();
  const [category, setCategory] = createSignal<ReportCategory | null>(null);
  const [details, setDetails] = createSignal('');
  const [sendCopy, setSendCopy] = createSignal(true);
  const [sending, setSending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [reference, setReference] = createSignal<string | null>(null);

  const send = async () => {
    const chosen = category();
    if (!chosen || sending()) return;
    setSending(true);
    setError(null);
    const response = await apiPost<{ id: string; reference: string }>(
      '/api/v1/reports',
      reportRequest(props.subject, chosen, details(), sendCopy()),
    );
    setSending(false);
    if (isApiSuccess(response) && response.data?.reference) {
      setReference(response.data.reference);
    } else {
      setError(!response.success && response.status === 429 ? t('reports.tooMany') : t('reports.failed'));
    }
  };

  return (
    <div class="modal-overlay" onClick={props.onClose}>
      <Dialog class="modal report-modal" style="max-width: 480px;" labelledBy={titleId} onEscape={props.onClose}>
        <div class="modal-header">
          <h2 id={titleId}>{t('reports.report')}</h2>
        </div>
        <Show
          when={!reference()}
          fallback={
            <>
              <div class="modal-body">
                <p role="status">{t('reports.sent', { reference: reference() ?? '' })}</p>
              </div>
              <div class="modal-footer">
                <button class="btn btn-primary" onClick={props.onClose}>
                  {t('common.close')}
                </button>
              </div>
            </>
          }
        >
          <div class="modal-body">
            <fieldset class="report-categories">
              <legend>{t('reports.whatsWrong')}</legend>
              <For each={REPORT_CATEGORIES}>
                {(c) => (
                  <label class="report-category">
                    <input
                      type="radio"
                      name={groupName}
                      value={c}
                      checked={category() === c}
                      onChange={() => setCategory(c)}
                    />
                    <span>{t(`reports.category_${c}`)}</span>
                  </label>
                )}
              </For>
            </fieldset>
            <Show when={category() && SUPPORT_LINE_CATEGORIES.includes(category()!)}>
              <p class="report-support">
                <For each={helplineParts(t(`reports.helpline_${helpline().line}`), helpline().values)}>
                  {(part) =>
                    'href' in part ? (
                      <a
                        href={part.href}
                        class="report-helpline-link"
                        {...(part.href.startsWith('https:') ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                      >
                        {part.text}
                      </a>
                    ) : (
                      part.text
                    )
                  }
                </For>
              </p>
            </Show>
            <label class="report-details">
              <span>{t('reports.detailsLabel')}</span>
              <textarea
                rows={3}
                maxLength={MAX_DETAILS}
                value={details()}
                onInput={(e) => setDetails(e.currentTarget.value)}
              />
            </label>
            <Show when={hasCopy(props.subject)}>
              <label class="toggle-row">
                <span>{t(COPY_LABEL_KEY[props.subject.kind])}</span>
                <input type="checkbox" checked={sendCopy()} onChange={(e) => setSendCopy(e.currentTarget.checked)} />
              </label>
              <p class="hint">{t('reports.copyHint')}</p>
            </Show>
            <Show when={error()}>
              <div class="error-message" role="alert">{error()}</div>
            </Show>
          </div>
          <div class="modal-footer">
            <button class="btn btn-secondary" onClick={props.onClose}>
              {t('common.cancel')}
            </button>
            <button class="btn btn-primary" disabled={!category() || sending()} onClick={() => void send()}>
              {sending() ? t('common.loading') : t('reports.send')}
            </button>
          </div>
        </Show>
      </Dialog>
    </div>
  );
};

export default ReportModal;
