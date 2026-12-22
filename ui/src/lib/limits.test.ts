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

import { describe, it, expect } from 'vitest';
import { resolve } from 'path';
import { limitFromResponse, describeLimit, type LimitInfo } from './limits';
import { translate, translations, type Translate } from './i18n/translate';
import type { ApiError, ApiResponse } from './apiClient';
import { readCode } from './readCode.fixture';

// Pure copy/derivation logic for the subscription-limit prompt. These functions
// turn a gated backend 402 (error_code + quota, per pingolin_api::codes) into the
// message + kind the shared LimitPrompt renders. No DOM / network involved.

/** The real i18n layer: `translate`, the same function the provider calls. */
const en: Translate = (key, params) => translate('en', key, params);

/**
 * A translator that returns the key and its arguments and never any prose.
 *
 * The tests below use it because checking that the English sentence comes out
 * would prove nothing: a `describeLimit` that built the sentence from
 * template literals would pass too.
 *
 * Under this translator, any string hardcoded in the module survives into the
 * message intact, and any string that goes through i18n is replaced by its key,
 * so the two can be told apart.
 */
const marker: Translate = (key, params) =>
  params
    ? `${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(',')})`
    : key;

const placesQuota = { resource: 'places', is_count_limit: true, current: 2, limit: 2, tier: 'free' };

describe('limitFromResponse', () => {
  it('returns null for a successful response', () => {
    const res: ApiResponse = { success: true, data: {} };
    expect(limitFromResponse(res)).toBeNull();
  });

  it('returns null for a plain error with no gating info', () => {
    const res: ApiResponse = { success: false, error: 'boom', status: 500 };
    expect(limitFromResponse(res)).toBeNull();
  });

  it('extracts error_code + quota from a gated 402', () => {
    const res: ApiResponse = {
      success: false,
      error: 'Place limit reached (2). Upgrade to create unlimited places.',
      status: 402,
      errorCode: 'quota_places_exceeded',
      quota: { resource: 'places', is_count_limit: true, current: 2, limit: 2, tier: 'free' },
    };
    expect(limitFromResponse(res)).toEqual({
      errorCode: 'quota_places_exceeded',
      quota: { resource: 'places', is_count_limit: true, current: 2, limit: 2, tier: 'free' },
      error: 'Place limit reached (2). Upgrade to create unlimited places.',
    });
  });

  it('surfaces an error_code even when quota is absent', () => {
    const res: ApiResponse = {
      success: false,
      error: 'Premium required',
      status: 402,
      errorCode: 'premium_required_web_push',
    };
    expect(limitFromResponse(res)?.errorCode).toBe('premium_required_web_push');
  });
});

/**
 * Only a subscription gate is a limit. The backends' own rule, in
 * `pingolin_api::codes`: "A `402 Payment Required` denial should carry one of
 * these as `error_code` plus a structured QuotaError", and track-backend sends
 * each of its gates through `payment_required_quota`. It also sends coded
 * refusals that are not gates (`forbidden_with_code`, `conflict_with_code`, …).
 * "This person does not allow alerts on their movements in this circle" is one,
 * and must not show with an Upgrade link under it.
 */
describe('only a subscription gate counts as a limit', () => {
  const quota = { resource: 'places', is_count_limit: true, current: 2, limit: 2, tier: 'free' };
  const refused = (status: number, errorCode: string, error = 'server words'): ApiError => ({ success: false, status, errorCode, error });

  it('a quota code with its quota is a limit, with both', () => {
    expect(limitFromResponse({ ...refused(402, 'quota_place_alerts_exceeded'), quota })).toEqual({ errorCode: 'quota_place_alerts_exceeded', quota, error: 'server words' });
  });

  it('premium_required is a limit, with or without a quota', () => {
    expect(limitFromResponse(refused(402, 'premium_required_geocode'))?.errorCode).toBe('premium_required_geocode');
    expect(limitFromResponse({ success: false, error: 'x', errorCode: 'premium_required_smart_alerts' })?.errorCode).toBe('premium_required_smart_alerts');
  });

  it('a structured quota is a limit by itself (the backends send one only with a gate)', () => {
    expect(limitFromResponse({ success: false, error: 'x', quota })).toEqual({ errorCode: undefined, quota, error: 'x' });
  });

  it('a 402 is a limit whatever its code', () => {
    expect(limitFromResponse(refused(402, 'quota_something_new_exceeded'))).not.toBeNull();
    expect(limitFromResponse(refused(402, 'a_code_not_known_here'))).not.toBeNull();
  });

  it('ALERT_RECIPIENT_OPTED_OUT (a 403) is not a limit: it has words of its own', () => {
    expect(limitFromResponse(refused(403, 'alert_recipient_opted_out', 'This person does not allow alerts on their movements in this circle'))).toBeNull();
  });

  it('nor the 50-active-destinations cap every plan has (409 destination_limit_reached), nor a rate limit', () => {
    expect(limitFromResponse(refused(409, 'destination_limit_reached'))).toBeNull();
    expect(limitFromResponse(refused(429, 'rate_limit_exceeded'))).toBeNull();
  });

  it('nor the App Store purchase refusals, the 400s of pingolin_api::codes', () => {
    for (const code of ['apple_family_shared', 'apple_transaction_revoked', 'apple_wrong_account', 'apple_unattributable', 'apple_already_expired']) {
      expect(limitFromResponse(refused(400, code)), code).toBeNull();
    }
  });
});

/**
 * The gating path renders through i18n, not from literals in the module.
 *
 * This is where the user is asked to pay, in any of the app's eight languages,
 * and a hardcoded English sentence is easy to miss with the browser in English.
 */
describe('describeLimit resolves its copy through i18n', () => {
  it('builds a count limit from keys, not from a template literal', () => {
    const info: LimitInfo = { errorCode: 'quota_places_exceeded', quota: placesQuota };
    expect(describeLimit(info, marker).message).toBe(
      'limits.countLimit(limit=2,label=limits.resource_places)'
    );
  });

  it('looks the resource noun up too, not just the sentence around it', () => {
    const info: LimitInfo = {
      quota: { resource: 'place_alerts', is_count_limit: true, current: 2, limit: 2, tier: 'free' },
    };
    expect(describeLimit(info, marker).message).toBe(
      'limits.countLimit(limit=2,label=limits.resource_place_alerts)'
    );
  });

  it('builds a feature gate from keys', () => {
    const info: LimitInfo = {
      errorCode: 'premium_required_smart_alerts',
      quota: { resource: 'smart_alerts', is_count_limit: false, current: 0, limit: 0, tier: 'free' },
    };
    expect(describeLimit(info, marker).message).toBe(
      'limits.featureGate(feature=limits.feature_smart_alerts)'
    );
  });

  it('builds the error-code-only feature gate from keys', () => {
    const info: LimitInfo = { errorCode: 'premium_required_web_push' };
    expect(describeLimit(info, marker).message).toBe(
      'limits.featureGate(feature=limits.feature_web_push)'
    );
  });

  it('builds the error-code-only count limit from keys', () => {
    const info: LimitInfo = { errorCode: 'quota_places_exceeded' };
    expect(describeLimit(info, marker).message).toBe(
      'limits.countLimitNoNumber(label=limits.resource_places)'
    );
  });

  it('builds the last-resort message from a key', () => {
    expect(describeLimit({}, marker).message).toBe('limits.genericFeature');
  });

  /**
   * The catch-all. Each branch above names one key; this says no branch leaks
   * prose the module wrote itself, whatever the branch does with it.
   *
   * The server-message fallback is excluded: `info.error` is the backend's
   * own sentence, which this layer cannot translate and must not
   * paraphrase.
   */
  it('leaves no English in any branch it composes itself', () => {
    const branches: LimitInfo[] = [
      { errorCode: 'quota_places_exceeded', quota: placesQuota },
      {
        quota: { resource: 'smart_alerts', is_count_limit: false, current: 0, limit: 0, tier: 'free' },
      },
      { errorCode: 'premium_required_web_push' },
      { errorCode: 'quota_circles_exceeded' },
      {},
    ];
    const leaked = branches
      .map((info) => describeLimit(info, marker).message)
      .filter((m) => /Premium|free limit|You've|reached/i.test(m));
    expect(leaked, 'copy built in limits.ts instead of looked up in the locale files').toEqual([]);
  });

  /**
   * A resource this file has not learned yet still gets a readable noun rather
   * than a raw `limits.resource_moon_bases` in the middle of the sentence.
   */
  it('falls back to the resource name for a resource it does not know', () => {
    const info: LimitInfo = {
      quota: { resource: 'moon_bases', is_count_limit: true, current: 3, limit: 3, tier: 'free' },
    };
    expect(describeLimit(info, marker).message).toBe('limits.countLimit(limit=3,label=moon bases)');
  });
});

/**
 * `LimitPrompt` renders two strings of its own, outside `describeLimit`.
 *
 * The suite runs `environment: 'node'` and there is no Solid testing-library
 * here, so the component cannot be rendered and asserted on. Its source is read
 * instead, as `i18n/translationKeys.test.ts` does.
 */
describe('LimitPrompt renders no bare literals', () => {
  const src = readCode(resolve(__dirname, '../components/LimitPrompt.tsx'));

  it('takes the upgrade CTA from the locale', () => {
    expect(src).toMatch(/\{t\('limits\.upgrade'\)\}/);
    expect(src, 'the CTA is still a literal in the JSX').not.toMatch(/>\s*Upgrade\s*</);
  });

  it('takes the dismiss control\'s accessible name from the locale', () => {
    expect(src).toMatch(/aria-label=\{t\('common\.dismiss'\)\}/);
    expect(src, 'an accessible name is still a literal').not.toMatch(/aria-label="/);
  });
});

/**
 * The copy itself.
 *
 * These hold the English wording still. They do not prove the path is
 * translated; the marker tests above do that.
 */
describe('describeLimit renders the same English as before', () => {
  it('names the exact count limit from quota', () => {
    const info: LimitInfo = {
      errorCode: 'quota_places_exceeded',
      quota: { resource: 'places', is_count_limit: true, current: 2, limit: 2, tier: 'free' },
    };
    const { message, isFeature } = describeLimit(info, en);
    expect(isFeature).toBe(false);
    expect(message).toBe("You've reached the free limit of 2 places. Premium removes the cap.");
  });

  it('uses a friendly multi-word label for count limits', () => {
    const info: LimitInfo = {
      quota: { resource: 'place_alerts', is_count_limit: true, current: 2, limit: 2, tier: 'free' },
    };
    expect(describeLimit(info, en).message).toBe(
      "You've reached the free limit of 2 place alerts. Premium removes the cap."
    );
  });

  it('renders a feature gate from quota (is_count_limit=false)', () => {
    const info: LimitInfo = {
      errorCode: 'premium_required_smart_alerts',
      quota: { resource: 'smart_alerts', is_count_limit: false, current: 0, limit: 0, tier: 'free' },
    };
    const { message, isFeature } = describeLimit(info, en);
    expect(isFeature).toBe(true);
    expect(message).toBe('Smart alerts is a Premium feature.');
  });

  it('renders destinations as a count limit (freemium: 1 free)', () => {
    const info: LimitInfo = {
      errorCode: 'quota_destinations_exceeded',
      quota: { resource: 'destinations', is_count_limit: true, current: 1, limit: 1, tier: 'free' },
    };
    const { message, isFeature } = describeLimit(info, en);
    expect(isFeature).toBe(false);
    expect(message).toBe("You've reached the free limit of 1 destinations. Premium removes the cap.");
  });

  it('derives a feature gate from the error code when quota is absent', () => {
    const info: LimitInfo = { errorCode: 'premium_required_web_push' };
    const { message, isFeature } = describeLimit(info, en);
    expect(isFeature).toBe(true);
    expect(message).toBe('Web notifications is a Premium feature.');
  });

  it('falls back to the server message as a last resort', () => {
    const info: LimitInfo = { error: 'Something specific from the server.' };
    expect(describeLimit(info, en).message).toBe('Something specific from the server.');
  });

  it('still says "This is a Premium feature." when there is nothing to go on', () => {
    expect(describeLimit({}, en).message).toBe('This is a Premium feature.');
  });
});

/**
 * The seven other locales translate `limits`. German pins the sentence with its
 * count and noun: every sentence that takes `limits.resource_*` says "von
 * {limit} …" or "bei …", so the German nouns are dative plurals ("Orten").
 *
 * The fall-back for a whole missing namespace needs a locale built to miss
 * one: translate()'s walk back to English (translate.ts "Fallback to
 * English") is what every English-only key relies on. An unknown locale is
 * the other path, the whole dictionary swapped for English.
 */
describe('a translated locale renders its own sentence; a missing one falls back to English', () => {
  const de: Translate = (key, params) => translate('de', key, params);
  const unknown: Translate = (key, params) => translate('xx', key, params);
  const info: LimitInfo = { errorCode: 'quota_places_exceeded', quota: placesQuota };

  it('renders the German sentence for de', () => {
    expect(describeLimit(info, de).message).toBe(
      'Du hast das kostenlose Limit von 2 Orten erreicht. Mit Premium gibt es keine Obergrenze.'
    );
  });

  it('a locale missing a whole namespace falls back to English for it, not to the key', () => {
    const partial = { ...(translations.de as Record<string, unknown>) };
    delete partial.limits;
    translations['de-partial'] = partial as (typeof translations)[string];
    try {
      const t: Translate = (key, params) => translate('de-partial', key, params);
      expect(describeLimit(info, t).message).toBe(
        "You've reached the free limit of 2 places. Premium removes the cap."
      );
    } finally {
      delete translations['de-partial'];
    }
  });

  it('an unknown locale still falls back to English', () => {
    expect(describeLimit(info, unknown).message).toBe(
      "You've reached the free limit of 2 places. Premium removes the cap."
    );
  });
});
