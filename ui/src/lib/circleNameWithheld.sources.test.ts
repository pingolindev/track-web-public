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
import { translate } from './i18n/translate';
import { quotesSlot } from './i18n/hiddenCircleName';
import { readCode } from './readCode.fixture';

/**
 * A circle whose name Pingolin hid after a report (the server's `name_withheld`): every list shows
 * the neutral word without opening the name, and the name is never sealed again here. Only the
 * owner's rename takes the mark off. The word shows in its language's quotes, and a sentence that
 * quotes the name itself takes the bare word.
 */
const store = readCode(join(__dirname, '..', 'stores', 'circles.ts'));
const mapView = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
const LANGS = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'] as const;
const words = (lang: string) =>
  JSON.parse(readCode(join(__dirname, 'i18n', 'locales', `${lang}.json`))) as { circles: Record<string, string> };
/** Every string of a locale, by its dotted key. */
const flat = (o: unknown, at = ''): [string, string][] =>
  typeof o === 'string' ? [[at, o]] : Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => flat(v, at ? `${at}.${k}` : k));
const QUOTES = '"\'“”„«»「」『』‘’‚';
const escaped = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe("a circle's hidden name", () => {
  it('both circle lists show the neutral word for it, unopened, and say so on the circle', () => {
    expect(store.match(/if \(c\.name_withheld\) \{\s*name = shownCircleName\(c\);\s*\} else if \(c\.encrypted_name && hasCircleKey\(c\.id\)\)/g)).toHaveLength(2);
    expect(store.match(/nameWithheld: c\.name_withheld === true,/g)).toHaveLength(2);
    // appWords, as the store's other words: translateNow would bring the theme store into every test of this one.
    // The quoted word everywhere a name shows; translate puts the bare one where a text quotes the slot itself.
    expect(store).toContain("return appWords('circles.nameWithheldQuoted');");
  });

  it("the map page's own list shows it too, unopened, and a poll that sees the mark change reads the list again", () => {
    const rows = mapView.slice(mapView.indexOf('const mapCircleRows = ('), mapView.indexOf('const readCircleList = async'));
    expect(rows).toMatch(/if \(c\.name_withheld && !locked\) \{\s*name = shownCircleName\(c\);\s*\} else if \(c\.encrypted_name && !locked\) \{/);
    expect(rows).toContain('nameWithheld: c.name_withheld === true,');
    expect(mapView).toContain('return !!k && (c.name_withheld === true) !== !!k.nameWithheld;');
    expect(mapView).toContain('if (listChanged || opened || versionMoved || withheldMoved) {\n        await fetchCircles();');
  });

  it('a key rotation never seals it again', () => {
    const reseal = store.slice(store.indexOf('const reEncryptCircleName = async ('), store.indexOf('const rotationPreconditions'));
    expect(reseal).toContain('if (fresh?.name_withheld) return undefined;');
    expect(reseal.indexOf('if (fresh?.name_withheld) return undefined;')).toBeLessThan(reseal.indexOf('decryptCircleFieldInUse('));
  });

  it('the neutral word is in all eight languages, bare and in that language\'s quotes', () => {
    expect(words('en').circles.nameWithheld).toBe('Circle');
    expect(words('en').circles.nameWithheldQuoted).toBe('“Circle”');
    for (const lang of LANGS) {
      const bare = words(lang).circles.nameWithheld;
      const quoted = words(lang).circles.nameWithheldQuoted;
      if (lang !== 'en') expect(bare, lang).not.toBe('Circle');
      expect(quoted.trim().replace(/^\S\s*/u, '').replace(/\s*\S$/u, ''), lang).toBe(bare);
      expect(QUOTES, lang).toContain([...quoted][0]);
      expect(QUOTES, lang).toContain([...quoted].at(-1));
    }
  });

  it('a slot counts as quoted by every quote style a language uses, spaces aside', () => {
    const at = (t: string) => quotesSlot(t, t.indexOf('{x}'), t.indexOf('{x}') + 3);
    for (const t of ['„{x}“', '“{x}”', '«\u00a0{x}\u00a0»', '«{x}»', '「{x}」', '"{x}"', "'{x}'", '‘{x}’', 'zu „{x}“ einladen']) {
      expect(at(t), t).toBe(true);
    }
    for (const t of ['{x}', 'in {x}?', '({x})', '{x}’s', 'l’{x}', '“{x} and', 'via {x}']) {
      expect(at(t), t).toBe(false);
    }
  });

  it('where a text quotes a slot itself a hidden name goes in bare: never two pairs, in any string or language', () => {
    // Every string with a slot, every slot given the hidden name: the rule reads each language's own text, so a
    // slot German quotes and English doesn't (Android's notif_invite_body) comes out right in both.
    for (const lang of LANGS) {
      const bare = escaped(words(lang).circles.nameWithheld);
      const quoted = words(lang).circles.nameWithheldQuoted;
      // Two marks on either side of the word; a mark followed by a letter is an apostrophe (“Circle”'s), not a quote.
      const doubled = new RegExp(`[${QUOTES}]\\s*[${QUOTES}]\\s*${bare}|${bare}\\s*[${QUOTES}]\\s*[${QUOTES}](?!\\p{L})`, 'u');
      let checked = 0;
      for (const [key, text] of flat(words(lang))) {
        const slots = [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))];
        // One slot at a time takes the hidden name, the others a plain word.
        for (const slot of slots) {
          const out = translate(lang, key, Object.fromEntries(slots.map((s) => [s, s === slot ? quoted : 'Sam'])));
          expect(doubled.test(out), `${lang} ${key} {${slot}}: ${out}`).toBe(false);
          checked += 1;
        }
      }
      expect(checked, lang).toBeGreaterThan(300);
    }
  });

  it('the sentences that quote the name read right in each language', () => {
    const transfer = (lang: string) =>
      translate(lang, 'transferOwnership.confirm', { circle: words(lang).circles.nameWithheldQuoted, member: 'Sam' });
    expect(transfer('en')).toBe('Are you sure you want to transfer ownership of "Circle" to Sam?');
    expect(transfer('de')).toContain('von „Kreis“ an Sam');
    expect(transfer('fr')).toContain('de «\u00a0Cercle\u00a0» à Sam');
    expect(transfer('es')).toContain('de «Círculo» a Sam');
    expect(transfer('ja')).toContain('「サークル」のオーナー権限');
    expect(transfer('ko')).toContain("'서클'의 소유권");
    expect(transfer('pt')).toContain('de “Círculo” para Sam');
    expect(transfer('zh')).toContain('将“圈子”的所有权');
    // A slot the text leaves bare takes the quoted word, with its particle in Korean.
    expect(translate('de', 'circles.leaveConfirmIn', { circle: '„Kreis“' })).toContain('„Kreis“');
    expect(translate('ko', 'sidebar.personalVia', { circle: "'서클'" })).toContain("'서클'");
    // Any other name goes in as it is, the bare word typed as a name included.
    expect(translate('de', 'transferOwnership.confirm', { circle: 'Kreis', member: 'Sam' })).toContain('von „Kreis“ an Sam');
    expect(translate('de', 'transferOwnership.confirm', { circle: 'Familie', member: 'Sam' })).toContain('von „Familie“ an Sam');
  });

  it('a hidden name is not offered for a report: only the neutral word shows', () => {
    expect(mapView).toContain('<Show when={!isOwnerOfSelectedCircle() && !getSelectedCircleObj()?.nameWithheld}>');
  });
});
