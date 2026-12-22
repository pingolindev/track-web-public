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
 * Subscription-limit helpers.
 *
 * Turns a gated backend response (a 402 carrying `error_code` + `quota`, see
 * `pingolin_api::codes`) into the small amount of structured info the UI needs
 * to render a privacy-framed upgrade prompt (see `LimitPrompt`).
 */

import type { ApiResponse, QuotaError } from './apiClient';
import type { Translate } from './i18n/translate';

export type { QuotaError } from './apiClient';

/** The subset of a gated response the UI cares about. */
export interface LimitInfo {
  /** Canonical code, e.g. `quota_places_exceeded` / `premium_required_web_push`. */
  errorCode?: string;
  /** Structured quota context, when the backend supplies it. */
  quota?: QuotaError;
  /** The server's own human message, a last-resort fallback. */
  error?: string;
}

/**
 * Extract [LimitInfo] from a failed [ApiResponse], or null when the failure is
 * not a subscription gate. Callers fall back to the raw error string in the
 * null case.
 *
 * A gate is what the backends send for one (`pingolin_api::codes`: "A `402
 * Payment Required` denial should carry one of these as `error_code` plus a
 * structured QuotaError"; track-backend sends each of its gates through
 * `payment_required_quota`): a 402, a `quota`, or a code of the two gate
 * families, `quota_{resource}_exceeded` and `premium_required_{feature}`. Any
 * other code is a refusal with words of its own, which an upgrade can't change:
 * the backends also send coded 403s and 400s (`alert_recipient_opted_out`, the
 * `apple_*` purchase refusals), and those are not a plan limit.
 */
export function limitFromResponse(res: ApiResponse): LimitInfo | null {
  if (res.success) return null;
  if (!res.errorCode && !res.quota) return null;
  const gate = res.status === 402 || !!res.quota || fromCode(res.errorCode).resource !== undefined;
  if (!gate) return null;
  return { errorCode: res.errorCode, quota: res.quota, error: res.error };
}

/** true when a response carries subscription-gating info. */
export function isLimitResponse(res: ApiResponse): boolean {
  return limitFromResponse(res) !== null;
}

/**
 * Friendly plural labels for count-limited resources, keyed by the server's
 * `pingolin_api::codes::resource` constants.
 *
 * Every key is spelled out as a literal `t('limits.resource_x')`:
 * ``t(`limits.resource_${resource}`)`` would be shorter and would be invisible
 * to the literal scan of `translationKeys.test.ts`. Written this way, that
 * test proves en.json covers all of these; a missing key here would put the
 * dotted key itself into the sentence the user is asked to pay on.
 */
const COUNT_LABELS: Record<string, (t: Translate) => string> = {
  places: (t) => t('limits.resource_places'),
  circles: (t) => t('limits.resource_circles'),
  members: (t) => t('limits.resource_members'),
  place_alerts: (t) => t('limits.resource_place_alerts'),
  destinations: (t) => t('limits.resource_destinations'),
  notes: (t) => t('limits.resource_notes'),
  attachment_bytes: (t) => t('limits.resource_attachment_bytes'),
};

/** Titles for boolean feature gates. Same key space, same reason for literals. */
const FEATURE_TITLES: Record<string, (t: Translate) => string> = {
  smart_alerts: (t) => t('limits.feature_smart_alerts'),
  web_push: (t) => t('limits.feature_web_push'),
  geocode: (t) => t('limits.feature_geocode'),
  sharing: (t) => t('limits.feature_sharing'),
  reminders: (t) => t('limits.feature_reminders'),
  notebook_sharing: (t) => t('limits.feature_notebook_sharing'),
  history: (t) => t('limits.feature_history'),
};

function titleCase(resource: string): string {
  return resource
    .split('_')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}

/** Best-effort resource + kind derived from an error code when `quota` is absent. */
function fromCode(code?: string): { resource?: string; isFeature: boolean } {
  if (!code) return { isFeature: false };
  if (code.startsWith('premium_required_')) {
    return { resource: code.slice('premium_required_'.length), isFeature: true };
  }
  if (code.startsWith('quota_') && code.endsWith('_exceeded')) {
    return { resource: code.slice('quota_'.length, -'_exceeded'.length), isFeature: false };
  }
  return { isFeature: false };
}

/**
 * Build the user-facing copy for a gated response. Prefers the structured
 * `quota` object (so we can name the exact limit), then the error code, then the
 * server's own message. The Upgrade CTA is added by `LimitPrompt`.
 *
 * `t` is passed in rather than imported: this module is reached from stores and
 * from a `environment: 'node'` unit test, and `useT()` only exists inside a
 * component under `I18nProvider`. `LimitPrompt`, the only renderer, has one.
 *
 * A resource the server adds and this file has not learned yet falls back to its
 * own name, untranslated: a readable English-ish noun beats the raw key.
 */
export function describeLimit(
  info: LimitInfo,
  t: Translate,
): { message: string; isFeature: boolean } {
  const q = info.quota;
  if (q) {
    if (q.is_count_limit) {
      const label = COUNT_LABELS[q.resource]?.(t) || q.resource.replace(/_/g, ' ');
      return {
        isFeature: false,
        message: t('limits.countLimit', { limit: q.limit, label }),
      };
    }
    const feature = FEATURE_TITLES[q.resource]?.(t) || titleCase(q.resource);
    return { isFeature: true, message: t('limits.featureGate', { feature }) };
  }

  const { resource, isFeature } = fromCode(info.errorCode);
  if (resource && isFeature) {
    const feature = FEATURE_TITLES[resource]?.(t) || titleCase(resource);
    return { isFeature: true, message: t('limits.featureGate', { feature }) };
  }
  if (resource) {
    const label = COUNT_LABELS[resource]?.(t) || resource.replace(/_/g, ' ');
    return {
      isFeature: false,
      message: t('limits.countLimitNoNumber', { label }),
    };
  }

  return { isFeature: false, message: info.error || t('limits.genericFeature') };
}
