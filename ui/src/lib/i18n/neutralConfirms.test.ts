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
import es from './locales/es.json';
import fr from './locales/fr.json';
import pt from './locales/pt.json';

/**
 * A confirm question asks the reader without assuming they are a man: es
 * "¿Seguro que quieres …?" and fr "Voulez-vous vraiment … ?", never "¿Estás
 * seguro de que…" or "Êtes-vous sûr de…".
 */
const strings = (node: unknown): string[] =>
  typeof node === 'string'
    ? [node]
    : node && typeof node === 'object'
      ? Object.values(node as Record<string, unknown>).flatMap(strings)
      : [];

describe('confirm questions in Spanish and French', () => {
  it('es asks "¿Seguro que…?", not "¿Estás seguro/segura…?"', () => {
    expect(strings(es).filter((v) => /¿Estás segur[oa]/.test(v))).toEqual([]);
  });

  it('fr asks "Voulez-vous vraiment…?", not "Êtes-vous sûr(e)…?"', () => {
    expect(strings(fr).filter((v) => /Êtes-vous s[ûu]re?\b/.test(v))).toEqual([]);
  });
});

/**
 * Nor does a line about a person take their gender, or the reader's: "{name} ha
 * sido eliminado", "{email} sera invité", "{name} foi avisado", "Si estás seguro",
 * "Si vous en êtes sûr" and "vocês dois" each would. A person in {name}, {person},
 * {member} or {email} is never the subject of a participle that agrees;
 * "L'invitation de {email} sera renouvelée" agrees with the invitation, so a person
 * after "de" is left out.
 */
const keyed = (node: unknown, pre = ''): [string, string][] =>
  typeof node === 'string'
    ? [[pre, node]]
    : node && typeof node === 'object'
      ? Object.entries(node as Record<string, unknown>).flatMap(([k, v]) => keyed(v, pre ? `${pre}.${k}` : k))
      : [];

const person = String.raw`(?<!\bde |\bd')\{(?:name|person|member|email)\}\s+`;
const ADVERB = String.raw`(?:\s+(?:déjà|encore|bien|jamais|toujours))?`;
const AGREES = {
  es: new RegExp(`${person}(?:ha sido|fue|será|está)\\s+\\p{L}*(?:ado|ido|ada|ida)(?!\\p{L})`, 'u'),
  fr: new RegExp(`${person}(?:a été|est|était|sera|n'est pas|n'est plus)${ADVERB}\\s+\\p{L}*(?:é|ée|és|ées|i|ie|is|ies|u|ue|us|ues|it|ite)(?!\\p{L})`, 'u'),
  pt: new RegExp(`${person}(?:foi|será|está|ficou)\\s+\\p{L}*(?:ado|ido|ada|ida)(?!\\p{L})`, 'u'),
};
const READER = {
  es: /\bestás segur[oa]\b/u,
  fr: /êtes s[ûu]re?(?!\p{L})/u,
  pt: /\bestá cert[oa]\b|vocês (dois|duas)/u,
};

// {name} here is a destination's or a place's name, not a person's ("Le lieu {name} a été déplacé").
const NOT_A_PERSON: Record<string, string[]> = {
  fr: ['pending.waiting.destinationNamed', 'namedNotifications.placeMovedBody'],
  pt: ['pending.waiting.destinationNamed', 'namedNotifications.placeMovedBody'],
};

describe('lines about a person in Spanish, French and Portuguese', () => {
  for (const [lang, file] of [['es', es], ['fr', fr], ['pt', pt]] as const) {
    it(`${lang} takes no gender from the person or the reader`, () => {
      const wrong = keyed(file)
        .filter(([key]) => !(NOT_A_PERSON[lang] ?? []).includes(key))
        .filter(([, text]) => AGREES[lang].test(text) || READER[lang].test(text))
        .map(([key, text]) => `${key}: ${text}`);
      expect(wrong).toEqual([]);
    });
  }
});
