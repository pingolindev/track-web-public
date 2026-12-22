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
 * The website's privacy policy and terms, linked from the sidebar
 * footer. The same pages iOS links (StoreKitManager.Legal).
 */
export const PRIVACY_POLICY_URL = 'https://pingolin.com/privacy';
/**
 * The US section of the privacy policy, linked beside the policy itself: the
 * notice at collection must take the reader straight to it (CCPA regulations,
 * 11 CCR 7012(f)).
 */
export const US_PRIVACY_NOTICE_URL = 'https://pingolin.com/privacy#us-privacy-notice';
export const TERMS_URL = 'https://pingolin.com/terms';
/**
 * The legal notice (Impressum): the provider information section 5 of the German Digital Services
 * Act (DDG) asks of a service offered in Germany, in German with English beside it
 * (pingolin.com/legal-notice). One page for every reader: it has no translations.
 */
export const LEGAL_NOTICE_URL = 'https://pingolin.com/legal-notice';

/**
 * The website's own translations of both documents, at /terms/<lang> and
 * /privacy/<lang>. English is the text that applies, except in Quebec, where
 * the French Terms bind (Terms 18.8); each translation says which.
 */
export const TRANSLATED: readonly string[] = ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];

export interface LegalLinks {
  privacy: string;
  usPrivacyNotice: string;
  terms: string;
  /** The same page in every language. */
  legalNotice: string;
}

/**
 * The regional information page: what each country's or region's own rules ask us to publish where
 * the app can reach it, such as Australia's online safety codes (RES s 13(7)(b)) and India's
 * Grievance Officer. Translated at /regional/<lang>, in the languages below; any other is the
 * English page. Published in all of them, so the language shown decides (no publishedTranslation
 * check).
 */
export const REGIONAL_URL = 'https://pingolin.com/regional';

/** The languages the regional page is translated into. */
export const REGIONAL_LANGUAGES: readonly string[] = ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];

/** The regional page in `language`, or in English for null or a language it has no translation in. */
export function regionalInformationUrl(language: string | null): string {
  return language && REGIONAL_LANGUAGES.includes(language) ? `${REGIONAL_URL}/${language}` : REGIONAL_URL;
}

/** The links in `language`, or in English for null or a language with no translation. */
export function legalLinks(language: string | null): LegalLinks {
  const suffix = language && TRANSLATED.includes(language) ? `/${language}` : '';
  return {
    privacy: `${PRIVACY_POLICY_URL}${suffix}`,
    usPrivacyNotice: `${PRIVACY_POLICY_URL}${suffix}#us-privacy-notice`,
    terms: `${TERMS_URL}${suffix}`,
    legalNotice: LEGAL_NOTICE_URL,
  };
}

/** The build's own list of what it is made of (vite-licenses.ts), in the language shown. */
export function licensesUrl(locale: string): string {
  return locale === 'en' ? '/licenses.html' : `/licenses-${locale}.html`;
}

/**
 * Whether the website serves the Terms in `locale` yet: it answers
 * /terms/<lang> with 404 until a translation is published. One HEAD of the
 * page (the website answers any origin: `access-control-allow-origin: *`);
 * anything but a 2xx, or no answer, links English, as Track for iPhone does.
 * Answers the language to link, or null for English.
 */
export async function publishedTranslation(
  locale: string,
  fetchFn: (input: string, init?: RequestInit) => Promise<{ ok: boolean }> = fetch,
): Promise<string | null> {
  if (!TRANSLATED.includes(locale)) return null;
  try {
    const res = await fetchFn(`${TERMS_URL}/${locale}`, { method: 'HEAD', credentials: 'omit', cache: 'no-store' });
    return res.ok ? locale : null;
  } catch {
    return null;
  }
}
