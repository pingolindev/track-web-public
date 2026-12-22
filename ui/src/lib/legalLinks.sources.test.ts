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
import { join } from 'path';
import { LEGAL_NOTICE_URL, PRIVACY_POLICY_URL, REGIONAL_URL, TERMS_URL, US_PRIVACY_NOTICE_URL, legalLinks, licensesUrl, publishedTranslation, regionalInformationUrl, TRANSLATED } from './legalLinks';
import { pageFile } from '../../vite-licenses';
import { readCode } from './readCode.fixture';

/**
 * The sidebar footer links the privacy policy and the terms, in a new tab, to
 * the pages iOS links. Without them the only way there would be Account
 * Settings in the portal.
 */

const mapView = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
const footer = mapView.slice(mapView.indexOf('<div class="sidebar-footer">'), mapView.indexOf('</aside>'));
const LANGS = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'] as const;
const locale = (lang: string) =>
  JSON.parse(readCode(join(__dirname, 'i18n', 'locales', `${lang}.json`))) as { sidebar: Record<string, string> };

describe('the legal notice (Impressum, DDG section 5) from inside Track web', () => {
  it('is the website\'s one page, linked after the Terms in a new tab, whatever the language', () => {
    expect(LEGAL_NOTICE_URL).toBe('https://pingolin.com/legal-notice');
    for (const lang of [null, 'de', 'fr', 'ja']) expect(legalLinks(lang).legalNotice).toBe(LEGAL_NOTICE_URL);
    expect(footer).toContain('<a href={legal().terms} target="_blank" rel="noopener noreferrer">{t(\'sidebar.terms\')}</a>\n            <span aria-hidden="true">·</span>\n            <a href={legal().legalNotice} target="_blank" rel="noopener noreferrer">{t(\'sidebar.legalNotice\')}</a>');
    expect(footer).toContain("+ ', ' + t('sidebar.legalNotice') + ', ' + t('sidebar.regionalInformation') + ', ' + t('sidebar.openSourceLicenses')}>");
  });

  it('is named in all eight languages, German as "Impressum"', () => {
    expect(locale('en').sidebar.legalNotice).toBe('Legal notice');
    expect(locale('de').sidebar.legalNotice).toBe('Impressum');
    for (const lang of LANGS.filter((l) => l !== 'en')) {
      expect(locale(lang).sidebar.legalNotice, lang).toBeTruthy();
      expect(locale(lang).sidebar.legalNotice, lang).not.toBe('Legal notice');
    }
  });
});

/**
 * Regional information (pingolin.com/regional): Australia's online safety codes ask it to be
 * reachable from the app (RES s 13(7)(b)), and India's Grievance Officer is on it. The words are
 * the ones in the heading of that page in each language.
 */
describe('regional information from inside Track web', () => {
  it('opens the page in the language shown, where the website has it, and the English page otherwise', () => {
    expect(REGIONAL_URL).toBe('https://pingolin.com/regional');
    for (const lang of ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
      expect(regionalInformationUrl(lang)).toBe(`https://pingolin.com/regional/${lang}`);
    }
    // There is no /regional/en: English is /regional.
    for (const lang of [null, 'en', 'it']) expect(regionalInformationUrl(lang)).toBe('https://pingolin.com/regional');
  });

  it('is linked after the legal notice, in a new tab', () => {
    expect(footer).toContain('<a href={legal().legalNotice} target="_blank" rel="noopener noreferrer">{t(\'sidebar.legalNotice\')}</a>\n            <span aria-hidden="true">·</span>\n            <a href={regionalInformationUrl(locale())} target="_blank" rel="noopener noreferrer">{t(\'sidebar.regionalInformation\')}</a>');
  });

  it("says the website's reviewed words in all eight languages", () => {
    const words: Record<string, string> = {
      en: 'Regional information', fr: 'Informations régionales', de: 'Regionale Informationen',
      es: 'Información regional', pt: 'Informações regionais', ja: '地域別情報', ko: '지역별 정보', zh: '地区信息',
    };
    for (const lang of LANGS) expect(locale(lang).sidebar.regionalInformation, lang).toBe(words[lang]);
  });
});

describe('the open source licences from inside Track web', () => {
  it('opens the page the build writes for the language shown', () => {
    expect(licensesUrl('en')).toBe('/licenses.html');
    for (const lang of LANGS) expect(licensesUrl(lang)).toBe(`/${pageFile(lang)}`);
  });

  it('is linked last, in a new tab, by the page\'s own title', () => {
    expect(footer).toContain('{t(\'sidebar.regionalInformation\')}</a>\n            <span aria-hidden="true">·</span>\n            <a href={licensesUrl(locale())} target="_blank" rel="noopener noreferrer">{t(\'sidebar.openSourceLicenses\')}</a>\n          </nav>');
    for (const lang of LANGS) {
      const all = JSON.parse(readCode(join(__dirname, 'i18n', 'locales', `${lang}.json`)));
      expect(all.sidebar.openSourceLicenses, lang).toBeTruthy();
      expect(all.sidebar.openSourceLicenses, lang).toBe(all.licenses.title);
    }
  });
});

describe('the privacy policy and terms from inside Track web', () => {
  it('the website\'s pages', () => {
    expect(PRIVACY_POLICY_URL).toBe('https://pingolin.com/privacy');
    expect(TERMS_URL).toBe('https://pingolin.com/terms');
  });

  it('the sidebar footer links both, in a new tab, named in the reader\'s language', () => {
    expect(footer.length).toBeGreaterThan(0);
    expect(footer).toContain('<a href={legal().privacy} target="_blank" rel="noopener noreferrer">{t(\'sidebar.privacyPolicy\')}</a>');
    expect(footer).toContain('<a href={legal().terms} target="_blank" rel="noopener noreferrer">{t(\'sidebar.terms\')}</a>');
  });

  it('both names are in all eight languages, translated', () => {
    const en = locale('en').sidebar;
    expect(en.privacyPolicy).toBe('Privacy Policy');
    expect(en.terms).toBe('Terms of Service');
    for (const lang of LANGS.filter((l) => l !== 'en')) {
      const s = locale(lang).sidebar;
      expect(s.privacyPolicy, lang).toBeTruthy();
      expect(s.terms, lang).toBeTruthy();
      expect(s.privacyPolicy, lang).not.toBe(en.privacyPolicy);
      expect(s.terms, lang).not.toBe(en.terms);
    }
  });
});

/**
 * CCPA regulations, 11 CCR 7012(f): the notice at collection links straight to
 * the section that is the notice. Wherever the privacy policy is linked, its US
 * notice is linked beside it.
 */
describe('the US privacy notice beside the privacy policy', () => {
  it('links the policy\'s US section', () => {
    expect(US_PRIVACY_NOTICE_URL).toBe('https://pingolin.com/privacy#us-privacy-notice');
  });

  it('every place that links the policy links the notice next to it', () => {
    const policyLinks = mapView.split('href={legal().privacy}').length - 1;
    expect(policyLinks).toBeGreaterThan(0);
    expect(mapView.split('href={legal().usPrivacyNotice}').length - 1).toBe(policyLinks);
    const policy = footer.indexOf('<a href={legal().privacy}');
    const notice = footer.indexOf(
      '<a href={legal().usPrivacyNotice} target="_blank" rel="noopener noreferrer">{t(\'sidebar.usPrivacyNotice\')}</a>',
    );
    const terms = footer.indexOf('<a href={legal().terms}');
    expect(policy).toBeGreaterThan(-1);
    expect(notice).toBeGreaterThan(policy);
    expect(terms).toBeGreaterThan(notice);
  });

  it('is named in all eight languages, translated', () => {
    expect(locale('en').sidebar.usPrivacyNotice).toBe('US privacy notice');
    for (const lang of LANGS.filter((l) => l !== 'en')) {
      const name = locale(lang).sidebar.usPrivacyNotice;
      expect(name, lang).toBeTruthy();
      expect(name, lang).not.toBe('US privacy notice');
    }
  });
});

/**
 * The links follow the page's language once the website publishes the
 * translations, and stay English while /terms/<lang> answers 404, as Track
 * for iPhone does.
 */
describe('the legal links in the page\'s language', () => {
  it('English for English, for a language with no translation, and for none', () => {
    for (const lang of [null, 'en', 'it']) {
      expect(legalLinks(lang)).toEqual({
        privacy: PRIVACY_POLICY_URL,
        usPrivacyNotice: US_PRIVACY_NOTICE_URL,
        terms: TERMS_URL,
        legalNotice: LEGAL_NOTICE_URL,
      });
    }
  });

  it('the translation\'s pages, the US notice\'s section kept', () => {
    expect(legalLinks('fr')).toEqual({
      privacy: 'https://pingolin.com/privacy/fr',
      usPrivacyNotice: 'https://pingolin.com/privacy/fr#us-privacy-notice',
      terms: 'https://pingolin.com/terms/fr',
      legalNotice: 'https://pingolin.com/legal-notice',
    });
    expect([...TRANSLATED].sort()).toEqual(['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']);
  });

  it('a translation is linked only once the website answers for it', async () => {
    const asked: string[] = [];
    const answering = (ok: boolean) => async (url: string, init?: RequestInit) => {
      asked.push(`${init?.method} ${url}`);
      return { ok };
    };
    expect(await publishedTranslation('fr', answering(true))).toBe('fr');
    expect(asked).toEqual(['HEAD https://pingolin.com/terms/fr']);
    expect(await publishedTranslation('fr', answering(false))).toBeNull();
    expect(await publishedTranslation('fr', async () => { throw new TypeError('offline'); })).toBeNull();
    asked.length = 0;
    expect(await publishedTranslation('en', answering(true))).toBeNull();
    expect(await publishedTranslation('it', answering(true))).toBeNull();
    expect(asked, 'English and an untranslated language ask nothing').toEqual([]);
  });

  it('the footer asks for the page\'s language and falls back to English while it waits', () => {
    expect(mapView).toContain('const [legalLanguage] = createResource(locale, (lang) => publishedTranslation(lang));');
    expect(mapView).toContain('const legal = () => legalLinks(legalLanguage() ?? null);');
  });
});
