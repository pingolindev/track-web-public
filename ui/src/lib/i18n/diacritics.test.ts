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
import de from './locales/de.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import pt from './locales/pt.json';

/**
 * Spellings with their accents stripped ("Configuracoes da Conta", "Compartir
 * ubicacion", "Parametres du compte", "Menu schliessen") and a German "Sie"
 * beside the app's "du" may not come back in es, pt, fr or de. Not a spell
 * checker. An address (voce@example.com) is not a word here.
 */

const STRIPPED: Record<string, { strings: unknown; words: string[] }> = {
  pt: {
    strings: pt,
    words: [
      'ate', 'autenticacao', 'botao', 'circulo', 'circulos', 'codigo', 'concluido', 'configuracoes', 'disponiveis',
      'endereco', 'enderecos', 'exibicao', 'ha', 'historico', 'localizacao', 'metodo', 'nao', 'nivel', 'periodo',
      'possivel', 'proprietario', 'regiao', 'regioes', 'sao', 'sera', 'tambem', 'verificacao', 'voce',
    ],
  },
  es: {
    strings: es,
    words: [
      'aplicacion', 'autenticacion', 'bateria', 'boton', 'busqueda', 'busquedas', 'codigo', 'configuracion', 'conexion',
      'contrasena', 'direccion', 'electronico', 'encontro', 'invitacion', 'menu', 'metodo', 'mostrara', 'region',
      'sesion', 'tambien', 'ubicacion', 'verificacion',
    ],
  },
  fr: {
    strings: fr,
    words: [
      'acces', 'cle', 'confidentialite', 'creation', 'creer', 'deconnexion', 'defini', 'details', 'donnees', 'effectuees',
      'egalement', 'entieres', 'envoyee', 'etes', 'methode', 'oublie', 'parametres', 'preparation', 'pret',
      'proprietaire', 'reel', 'reessayer', 'region', 'regions', 'resultat', 'telechargees', 'telechargement',
      'telecharger', 'telechargez', 'trouvee', 'verification', 'verifier',
    ],
  },
  de: {
    strings: de,
    words: [
      'durchgefuhrt', 'eigentumer', 'fur', 'gerat', 'gross', 'konnen', 'loschen', 'menu', 'mochten', 'offnen',
      'schaltflache', 'schliessen', 'verfugbare',
    ],
  },
};

function strings(v: unknown, path = ''): Array<[string, string]> {
  if (typeof v === 'string') return [[path, v]];
  if (v && typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => strings(x, path ? `${path}.${k}` : k));
  }
  return [];
}

const wordsOf = (s: string): string[] => s.replace(/\S+@\S+/g, ' ').toLowerCase().match(/\p{L}+/gu) ?? [];

describe('the es, pt, fr and de strings keep their accents', () => {
  for (const [lang, { strings: file, words }] of Object.entries(STRIPPED)) {
    it(`${lang}: no stripped spelling`, () => {
      const banned = new Set(words);
      const found = strings(file).flatMap(([key, s]) => wordsOf(s).filter((w) => banned.has(w)).map((w) => `${key}: ${w}`));
      expect(found).toEqual([]);
    });
  }

  it('one register and one variant each: es tú (no usted), pt Brazilian, de without the English apostrophe', () => {
    const say = (file: unknown, re: RegExp) => strings(file).filter(([, s]) => re.test(s)).map(([key]) => key);
    // The guardian notice says tú in es and is Brazilian in pt, like the rest.
    expect(say(es, /\busted(es)?\b|\bsuya\b|\bescriba\b|\bno lo haga\b/i)).toEqual([]);
    expect(say(pt, /palavra-passe|\bregist(o|ado)\b|\bsecção\b|\bdesencripta|\brasto\b|\bsítios\b|\blho\b|a funcionar/i)).toEqual([]);
    // A name's genitive takes no apostrophe ("Mamas Haus"); "geht's" is a contraction and fine.
    expect(say(de, /\b\p{Lu}\p{L}*'s\b/u)).toEqual([]);
  });

  it('es calls a circle a círculo, as the newer strings and the other languages do (not "grupo")', () => {
    expect(strings(es).filter(([, s]) => /(?<!\p{L})grupos?(?!\p{L})/iu.test(s)).map(([key]) => key)).toEqual([]);
    expect(es.sidebar.myCircles).toBe('Círculos');
  });

  it('de says du throughout: no formal Sie, Ihr or Ihnen inside a sentence (a sentence may start with "Sie", meaning they)', () => {
    const formal = /(?<![.!?:]\s|^)\b(?:Sie|Ihr|Ihre|Ihren|Ihrem|Ihrer|Ihres|Ihnen)\b/;
    expect(strings(de).filter(([, s]) => formal.test(s)).map(([key]) => key)).toEqual([]);
    expect(de.circles.you).toBe('Du');
  });
});
