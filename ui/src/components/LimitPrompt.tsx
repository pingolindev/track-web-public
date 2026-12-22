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
 * LimitPrompt: shared, non-blocking subscription-limit prompt.
 *
 * Rendered by gated-action handlers when the backend returns a 402 carrying
 * `error_code` + `quota` (see `pingolin_api::codes`). Shows per-resource copy
 * and an Upgrade link to the account billing page (via the runtime-configured
 * auth UI origin, never a hardcoded host).
 *
 * It shows no privacy line: there is no element for one here, and no
 * `content:` on any `.limit-prompt*` rule in index.css.
 *
 * Every string here resolves through i18n, so the prompt is in the language the
 * user chose.
 */

import { Component, Show } from 'solid-js';
import { getBillingUrl } from '../stores/config';
import { useT } from '../lib/i18n';
import { describeLimit, type QuotaError } from '../lib/limits';

interface LimitPromptProps {
  errorCode?: string;
  quota?: QuotaError;
  /** Server's own message; used as a last-resort copy fallback. */
  error?: string;
  /** When provided, renders a dismiss affordance. */
  onDismiss?: () => void;
}

const LimitPrompt: Component<LimitPromptProps> = (props) => {
  const t = useT();
  const desc = () =>
    describeLimit({ errorCode: props.errorCode, quota: props.quota, error: props.error }, t);

  return (
    <div class="limit-prompt" role="alert">
      <div class="limit-prompt-body">
        <p class="limit-prompt-message">{desc().message}</p>
      </div>
      <div class="limit-prompt-actions">
        <a
          class="limit-prompt-upgrade"
          href={getBillingUrl()}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('limits.upgrade')}
        </a>
        <Show when={props.onDismiss}>
          <button
            type="button"
            class="limit-prompt-dismiss"
            aria-label={t('common.dismiss')}
            onClick={() => props.onDismiss?.()}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </Show>
      </div>
    </div>
  );
};

export default LimitPrompt;
