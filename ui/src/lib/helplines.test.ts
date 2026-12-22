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
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import table from './helplines.json';
import { browserRegion } from './browserRegion';
import { helplineFor, helplineParts } from './helplines';
import { translate } from './i18n/translate';
import { readCode } from './readCode.fixture';

const LANGUAGES = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];
const LINES = ['gb', 'ca', 'us', 'us_es', 'nz', 'au', 'jp', 'kr', 'default'];
const text = (parts: { text: string }[]) => parts.map((p) => p.text).join('');

describe('the report screen\'s child helpline, by region', () => {
  it('reads the table the four apps share, byte for byte', () => {
    const bytes = readFileSync(join(__dirname, 'helplines.json'));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('2bceaf8a56b9b12ae7249af8db60a0485564503dfc741fc68285fc656c284ff2');
  });

  it('takes the region from navigator.languages as the table\'s webRegions say', () => {
    for (const { languages, region } of table.webRegions) expect(browserRegion(languages), JSON.stringify(languages)).toBe(region);
  });

  it('picks each region\'s line for the page\'s language, and the default anywhere else (the table\'s checks)', () => {
    for (const c of table.checks as { region: string | null; language: string; line: string; name?: string; keyword?: string }[]) {
      const helpline = helplineFor(c.region, c.language);
      const label = `${c.region} ${c.language}`;
      expect(helpline.line, label).toBe(c.line);
      if (c.name) expect(helpline.values.name, label).toBe(c.name);
      if (c.keyword) expect(helpline.values.keyword, label).toBe(c.keyword);
    }
  });

  it('has the words for every line in every language, filled by every value the line uses', () => {
    const used = new Map<string, Set<string>>();
    const all = [{ line: table.default.line, values: table.default.values }, ...Object.values(table.regions).flat()];
    for (const h of all) {
      const names = used.get(h.line) ?? new Set<string>();
      for (const k of Object.keys(h.values)) names.add(k);
      used.set(h.line, names);
    }
    expect([...used.keys()].sort()).toEqual([...LINES].sort());
    for (const language of LANGUAGES) {
      for (const line of LINES) {
        const words = translate(language, `reports.helpline_${line}`);
        expect(words, `${language} ${line}`).not.toBe(`reports.helpline_${line}`);
        const placeholders = new Set([...words.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
        expect([...placeholders].sort(), `${language} ${line}`).toEqual([...(used.get(line) ?? [])].sort());
      }
    }
  });

  it('makes every number and site a link, keyword in the text message', () => {
    const fr = helplineFor('CA', 'fr');
    const parts = helplineParts(translate('fr', 'reports.helpline_ca'), fr.values);
    expect(text(parts)).toBe("Parlez à une personne de confiance. Au Canada, appelez gratuitement Jeunesse, J'écoute au 1\u00a0800\u00a0668-6868, ou textez PARLER au 686868.");
    expect(parts.filter((p) => 'href' in p).map((p) => (p as { href: string }).href)).toEqual(['tel:18006686868', 'sms:686868?&body=PARLER']);
    const en = helplineParts(translate('en', 'reports.helpline_ca'), helplineFor('CA', 'en').values);
    expect(text(en)).toContain('Kids Help Phone');
    expect(en.filter((p) => 'href' in p).map((p) => (p as { href: string }).href)).toEqual(['tel:18006686868', 'sms:686868?&body=CONNECT']);
    const uk = helplineParts(translate('en', 'reports.helpline_gb'), helplineFor('GB', 'en').values);
    // The number keeps its no-break space, so it never splits over two lines.
    expect(text(uk)).toBe('Talk to someone you trust. In the UK, call Childline free on 0800\u00a01111 or visit childline.org.uk.');
    const none = helplineParts(translate('ja', 'reports.helpline_default'), helplineFor(null, 'ja').values);
    expect(none.filter((p) => 'href' in p).map((p) => (p as { href: string }).href)).toEqual(['https://childhelplineinternational.org/helplines/']);
    expect(text(none)).toContain('差し迫った危険がある場合は、地域の緊急通報サービスに連絡してください。');
  });

  it('in the US a Spanish page gets the Spanish line, and Korea\'s 1388 is plain text', () => {
    const us = helplineFor('US', 'es');
    expect(us.line).toBe('us_es');
    const parts = helplineParts(translate('es', 'reports.helpline_us_es'), us.values);
    expect(parts.filter((p) => 'href' in p).map((p) => (p as { href: string }).href)).toEqual(['tel:988', 'sms:988?&body=AYUDA', 'tel:18004224453']);
    expect(helplineFor('US', 'fr').line).toBe('us');
    const kr = helplineParts(translate('ko', 'reports.helpline_kr'), helplineFor('KR', 'ko').values);
    // From a mobile phone 1388 needs the area code, so it is no tel: link, and it shows both times the line names it.
    expect(kr.filter((p) => 'href' in p).map((p) => (p as { href: string }).href)).toEqual(['https://www.1388.go.kr']);
    expect(text(kr).split('1388').length - 1).toBeGreaterThanOrEqual(2);
  });

  it('Japan names 24時間子供SOSダイヤル from the table, never in a translation', () => {
    expect(helplineFor('JP', 'en').values.name).toBe('24時間子供SOSダイヤル');
    for (const language of LANGUAGES) {
      for (const line of LINES) expect(translate(language, `reports.helpline_${line}`)).not.toMatch(/SOS/);
    }
  });

  it('the report screen shows the line for the browser\'s region, as links', () => {
    const modal = readCode(join(__dirname, '..', 'components', 'ReportModal.tsx'));
    expect(modal).toContain('helplineFor(browserRegion(), locale())');
    expect(modal).not.toContain("t('reports.supportLine')");
  });
});
