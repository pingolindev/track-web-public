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

import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import type { Plugin } from 'vite';

/**
 * The app's "Open source licenses" page, written into the build as
 * `licenses.html` and one more file for each other language. The sidebar links
 * to it.
 *
 * It lists what the build ships, read from the build itself: every package
 * with code in an output chunk (the main build and each worker build), every
 * package whose stylesheet is imported (its fonts come with it), the code Vite
 * adds of its own, and code that arrives inside another package's prebuilt
 * file (EMBEDDED). Each package's own licence files are reproduced; packages
 * whose files read the same share one copy.
 *
 * The build fails for a licence outside ALLOWED_LICENCES (a person decides on
 * a new one), a package with no licence text, a module from a place it cannot
 * name, and an embedded copy it no longer recognises.
 */

/** The licences a shipped package may be under, as in scripts/third-party-licenses.mjs. */
export const ALLOWED_LICENCES = new Set([
  'MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'Unlicense', 'CC0-1.0', 'OFL-1.1',
  '(MIT OR Apache-2.0)',
]);

export interface LicenceFile { file: string; text: string }
export interface Component {
  name: string;
  /** Empty when it cannot be known (a copy inside another package's build). */
  version: string;
  licence: string;
  url: string;
  note: string;
  texts: LicenceFile[];
}

/** Which licence a dual-licensed package is taken under. */
const ELECTED: Record<string, string> = {
  '@maplibre/mlt': 'Offered under MIT or Apache-2.0; used under MIT.',
};

const LICENCE_FILE = /^(licen[cs]e|copying|notice)([._-].*)?$/i;
const STYLESHEET = /\.(css|scss|sass|less)(\?|$)/;
const NODE_MODULES = '/node_modules/';

/** The package directory a module id is in, or null for the app's own code and Vite's. */
export function packageDirOf(id: string): string | null {
  const path = id.replace(/^\0/, '').replace(/\?.*$/, '').replace(/\\/g, '/');
  const at = path.lastIndexOf(NODE_MODULES);
  if (at < 0) return null;
  const base = at + NODE_MODULES.length;
  const parts = path.slice(base).split('/');
  const take = parts[0].startsWith('@') ? 2 : 1;
  if (parts.length <= take || parts.slice(0, take).some((p) => !p)) return null;
  return path.slice(0, base) + parts.slice(0, take).join('/');
}

/** Vite's own modules: the preload helper, the stub for Node built-ins, and its CommonJS support. */
const VITE_MODULE = /^\0(vite\/|__vite-)/;
const COMMONJS_MODULE = /^\0commonjs/;

function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
}

/** The licence of a package that ships no licence file: the section of its README that holds it, or the text in licenses/. */
const WITHOUT_A_FILE: Record<string, (dir: string, root: string) => LicenceFile[]> = {
  'murmurhash-js': (dir) => {
    const section = readText(join(dir, 'README.md')).split(/^## License.*$/m)[1]?.trim() ?? '';
    return /Permission is hereby granted/.test(section) ? [{ file: 'README.md', text: section }] : [];
  },
  '@sqlite.org/sqlite-wasm': (_dir, root) => [{ file: 'LICENSE', text: readText(join(root, 'licenses', 'sqlite-wasm.LICENSE')) }],
};

function licenceFiles(dir: string, name: string, root: string): LicenceFile[] {
  const files = readdirSync(dir).filter((n) => LICENCE_FILE.test(n)).sort()
    .map((file) => ({ file, text: readText(join(dir, file)) }));
  return files.length ? files : WITHOUT_A_FILE[name]?.(dir, root) ?? [];
}

function sourceUrl(pkg: { name: string; homepage?: unknown; repository?: unknown }): string {
  const repo = typeof pkg.repository === 'string' ? pkg.repository
    : (pkg.repository as { url?: string } | undefined)?.url;
  for (const raw of [typeof pkg.homepage === 'string' ? pkg.homepage : '', repo ?? '']) {
    const url = raw.trim()
      .replace(/^git\+/, '')
      .replace(/^git:\/\//, 'https://')
      .replace(/^ssh:\/\/git@/, 'https://')
      .replace(/^github:/, 'https://github.com/')
      .replace(/^([\w.-]+\/[\w.-]+)$/, 'https://github.com/$1')
      .replace(/\.git$/, '')
      .replace(/#readme$/, '');
    if (/^https?:\/\/[^\s"<>]+$/.test(url)) return url;
  }
  return `https://www.npmjs.com/package/${pkg.name}`;
}

/** One installed package, its licence checked against the list. */
function readPackage(dir: string, root: string): Component {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const raw = pkg.license ?? pkg.licenses;
  const licence: string = typeof raw === 'string' ? raw
    : Array.isArray(raw) ? raw.map((l: { type?: string }) => l.type).join(' OR ')
    : raw?.type ?? '';
  if (!ALLOWED_LICENCES.has(licence)) {
    throw new Error(`licenses.html: ${pkg.name}@${pkg.version} is under "${licence || 'no stated licence'}", `
      + 'which is not in ALLOWED_LICENCES (vite-licenses.ts). A new licence is a decision for a person.');
  }
  const texts = licenceFiles(dir, pkg.name, root);
  if (!texts.length) throw new Error(`licenses.html: ${pkg.name}@${pkg.version} ships no licence file (${dir})`);
  return { name: pkg.name, version: pkg.version, licence, url: sourceUrl(pkg), note: ELECTED[pkg.name] ?? '', texts };
}

/** Vite's own notice: its LICENSE.md, up to the notices of what Vite bundles for itself. */
function viteComponent(root: string): Component {
  const dir = join(root, 'node_modules', 'vite');
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const text = readText(join(dir, 'LICENSE.md')).split(/^# Licenses of bundled dependencies/m)[0].trim();
  if (!/Permission is hereby granted/.test(text)) throw new Error('licenses.html: Vite\'s LICENSE.md no longer starts with its own MIT notice');
  return { name: 'vite', version: pkg.version, licence: 'MIT', url: 'https://github.com/vitejs/vite',
    note: 'Code Vite adds to the build.', texts: [{ file: 'LICENSE.md', text }] };
}

/** Vite's CommonJS support is @rollup/plugin-commonjs, bundled into Vite; its notice is in Vite's LICENSE.md. */
export function commonjsNotice(viteLicence: string): string | null {
  const section = viteLicence.split(/^-{5,}$/m).find((s) => /^## .*@rollup\/plugin-commonjs/m.test(s));
  if (!section) return null;
  const quoted = section.split('\n').filter((l) => l.startsWith('>')).map((l) => l.replace(/^> ?/, ''));
  const text = quoted.join('\n').trim();
  return /Permission is hereby granted/.test(text) ? text : null;
}

function commonjsComponent(root: string): Component {
  const text = commonjsNotice(readText(join(root, 'node_modules', 'vite', 'LICENSE.md')));
  if (!text) throw new Error('licenses.html: @rollup/plugin-commonjs\'s notice is no longer in Vite\'s LICENSE.md');
  return { name: '@rollup/plugin-commonjs', version: '', licence: 'MIT', url: 'https://github.com/rollup/plugins',
    note: 'CommonJS helpers, from inside Vite.', texts: [{ file: 'LICENSE', text }] };
}

/** The packages a prebuilt file was made from, as its source map names them. */
export function packagesInSourceMap(map: string): string[] {
  const { sources } = JSON.parse(map) as { sources: string[] };
  return [...new Set(sources.map((s) => packageDirOf(`/${s}`)?.split(NODE_MODULES).pop()).filter((n): n is string => !!n))].sort();
}

/**
 * Code inside another package's prebuilt files, which no module of its own
 * brings into the build. An entry that no longer finds what it looks for fails
 * the build.
 */
const EMBEDDED: Record<string, (outer: string, root: string) => Component[]> = {
  // MapLibre is published as one bundle in three files, two of them shared with its worker.
  'maplibre-gl': (outer, root) => {
    const names = new Set(['maplibre-gl', 'maplibre-gl-shared', 'maplibre-gl-worker']
      .flatMap((file) => packagesInSourceMap(readFileSync(join(outer, 'dist', `${file}.mjs.map`), 'utf8'))));
    if (!names.size) throw new Error('licenses.html: maplibre-gl\'s source maps name no package any more: check EMBEDDED in vite-licenses.ts');
    return [...names].map((name) => {
      const nested = join(outer, 'node_modules', name);
      return { ...readPackage(existsSync(nested) ? nested : join(root, 'node_modules', name), root), note: ELECTED[name] ?? 'Inside MapLibre\'s build.' };
    });
  },
  // The SQLite build carries its own notice, and Emscripten's code.
  '@sqlite.org/sqlite-wasm': (outer, root) => {
    const notice = /\/\* @preserve\n([^]*?)\*\//.exec(readFileSync(join(outer, 'dist', 'index.mjs'), 'utf8'))?.[1];
    if (!notice || !/The author disclaims copyright/.test(notice) || !/Emscripten/.test(notice)) {
      throw new Error('licenses.html: sqlite-wasm no longer starts with SQLite\'s notice: check EMBEDDED in vite-licenses.ts');
    }
    return [
      { name: 'SQLite', version: '', licence: 'Public domain', url: 'https://sqlite.org/wasm', note: 'Inside sqlite-wasm.',
        texts: [{ file: 'index.mjs', text: notice.replace(/^\*\* ?/gm, '').replace(/[ \t]+$/gm, '').trim() }] },
      { name: 'Emscripten', version: '', licence: 'MIT', url: 'https://emscripten.org', note: 'Inside sqlite-wasm.',
        texts: [{ file: 'LICENSE', text: readText(join(root, 'licenses', 'emscripten.LICENSE')) }] },
    ];
  },
};

/** Everything the page lists, for the module ids whose code ships. */
export function componentsOf(ids: Iterable<string>, root: string): Component[] {
  const dirs = new Set<string>();
  let vite = false;
  let commonjs = false;
  for (const id of ids) {
    const dir = packageDirOf(id);
    if (dir) dirs.add(dir);
    else if (VITE_MODULE.test(id)) vite = true;
    else if (COMMONJS_MODULE.test(id)) commonjs = true;
    else if (id.startsWith('\0')) throw new Error(`licenses.html: build module ${JSON.stringify(id)} ships code from a source this page cannot name`);
  }
  const byKey = new Map<string, Component>();
  const add = (c: Component) => { byKey.set(`${c.name}@${c.version}`, c); };
  for (const dir of dirs) {
    const c = readPackage(dir, root);
    add(c);
    for (const inner of EMBEDDED[c.name]?.(dir, root) ?? []) add(inner);
  }
  if (vite) add(viteComponent(root));
  if (commonjs) add(commonjsComponent(root));
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en'));
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const shown = (licence: string) => licence.replace(/^\((.*)\)$/, '$1');

/** The page's own words in one language; the licence texts stay as their authors wrote them. */
export interface PageWords {
  /** `<html lang>`. */
  lang: string;
  title: string;
  /** The opening paragraph. Its `<a>…</a>` part links to the source. */
  intro: string;
  /** "Components ({count})". */
  components: string;
  texts: string;
}

/** Where the web app's source is published, linked from the opening paragraph. */
const SOURCE_URL = 'https://github.com/pingolindev/track-web-public';

/** The languages the page is written in, with their `<html lang>` (src/lib/i18n/pageLanguage.ts PAGE_LANGUAGE). */
export const PAGE_LANGUAGES: Record<string, string> = {
  en: 'en', fr: 'fr', de: 'de', es: 'es', ja: 'ja', ko: 'ko', pt: 'pt-BR', zh: 'zh-Hans',
};

/** The page's words in `lang`, from the app's locale files (`licenses.*`). */
export function pageWords(lang: string, localesDir: string): PageWords {
  const all = JSON.parse(readFileSync(join(localesDir, `${lang}.json`), 'utf8')) as { licenses: Record<string, string> };
  const w = all.licenses;
  return { lang: PAGE_LANGUAGES[lang] ?? lang, title: w.title, intro: w.intro, components: w.components, texts: w.texts };
}

/** The English words, for a page rendered without a language (the tests). */
const ENGLISH_WORDS: PageWords = {
  lang: 'en',
  title: 'Open source licenses',
  intro: 'The Pingolin Track web app is free software, licensed under the GNU General Public License, '
    + 'version 3 or later. Its source code is at <a>https://github.com/pingolindev/track-web-public</a>. '
    + 'It includes the third-party components below, each under its own licence.',
  components: 'Components ({count})',
  texts: 'Licence texts',
};

/** The file each language's page is written to: licenses.html is the English one. */
export function pageFile(lang: string): string {
  return lang === 'en' ? 'licenses.html' : `licenses-${lang}.html`;
}

/** The page: every component, then each distinct licence text once, with who it covers. */
export function renderPage(components: Component[], words: PageWords = ENGLISH_WORDS): string {
  const groups = new Map<string, { texts: LicenceFile[]; members: Component[] }>();
  for (const c of components) {
    const key = JSON.stringify(c.texts.map((t) => t.text));
    const group = groups.get(key) ?? { texts: c.texts, members: [] };
    group.members.push(c);
    groups.set(key, group);
  }
  const anchor = new Map<Component, string>();
  [...groups.values()].forEach((g, i) => g.members.forEach((m) => anchor.set(m, `t${i + 1}`)));
  const label = (c: Component) => esc(c.version ? `${c.name} ${c.version}` : c.name);

  const out: string[] = [
    '<!doctype html>',
    `<html lang="${esc(words.lang)}"><head><meta charset="utf-8">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${esc(words.title)}</title>`,
    '<style>',
    ':root{color-scheme:light dark;--fg:#1b1b1b;--muted:#5f5f5f;--rule:#d7d7d7;--bg:#fff}',
    '@media(prefers-color-scheme:dark){:root{--fg:#e6e6e6;--muted:#a0a0a0;--rule:#3a3a3a;--bg:#121212}}',
    'body{margin:0 auto;max-width:52rem;padding:16px;background:var(--bg);color:var(--fg);',
    'font:15px/1.55 -apple-system,Roboto,sans-serif;overflow-wrap:break-word}',
    'h1{font-size:1.4rem;margin:0 0 .4em}h2{font-size:1.1rem;margin:1.6em 0 .4em;',
    'padding-top:.6em;border-top:1px solid var(--rule)}h3{font-size:1rem;margin:1.4em 0 .2em}',
    'a{color:inherit}p{margin:.5em 0}',
    '.c{border-bottom:1px solid var(--rule);padding:.55em 0}',
    '.m{color:var(--muted);font-size:.85rem}',
    'pre{white-space:pre-wrap;font-size:.78rem;color:var(--muted);',
    'border:1px solid var(--rule);border-radius:6px;padding:10px;overflow-x:auto}',
    '</style></head><body>',
    // Cloudflare's email obfuscation would rewrite the addresses in the
    // notices to "[email protected]" and add a script to decode them; a
    // notice is reproduced as written. It leaves alone what these enclose.
    '<!--email_off-->',
    `<h1>${esc(words.title)}</h1>`,
    `<p>${esc(words.intro).replace(/&lt;a&gt;([\s\S]*?)&lt;\/a&gt;/, (_m, inner: string) => `<a href="${SOURCE_URL}">${inner}</a>`)}</p>`,
    `<h2>${esc(words.components.replace('{count}', String(components.length)))}</h2>`,
  ];
  for (const c of components) {
    out.push(`<div class="c"><a href="${esc(c.url)}">${label(c)}</a>`
      + `<div class="m"><a href="#${anchor.get(c)}">${esc(shown(c.licence))}</a>${c.note ? ` · ${esc(c.note)}` : ''}</div></div>`);
  }
  out.push(`<h2>${esc(words.texts)}</h2>`);
  [...groups.values()].forEach((g, i) => {
    out.push(`<h3 id="t${i + 1}">${esc(shown(g.members[0].licence))}</h3>`);
    out.push(`<p class="m">${g.members.map(label).join(', ')}</p>`);
    for (const t of g.texts) {
      if (g.texts.length > 1) out.push(`<p class="m">${esc(t.file)}</p>`);
      out.push(`<pre>${esc(t.text)}</pre>`);
    }
  });
  out.push('<!--/email_off-->', '</body></html>', '');
  return out.join('\n');
}

/**
 * The page plugin for the main build, and one to give each worker build, which
 * runs before the main build's output is written and reports the same way.
 */
export function licencePage(): { page: Plugin; worker: () => Plugin } {
  const shipped = new Set<string>();
  let root = process.cwd();
  const collect = (bundle: Record<string, { type: string; modules?: Record<string, { renderedLength: number }> }>) => {
    for (const file of Object.values(bundle)) {
      if (file.type !== 'chunk' || !file.modules) continue;
      for (const [id, info] of Object.entries(file.modules)) {
        if (info.renderedLength > 0 || STYLESHEET.test(id)) shipped.add(id);
      }
    }
  };
  return {
    page: {
      name: 'pingolin-licence-page',
      apply: 'build',
      enforce: 'post',
      configResolved(config) { root = config.root; },
      generateBundle(_options, bundle) {
        collect(bundle);
        const components = componentsOf(shipped, root);
        // One page per language the app has, its own words from the locale files.
        const locales = join(root, 'src', 'lib', 'i18n', 'locales');
        for (const lang of Object.keys(PAGE_LANGUAGES)) {
          this.emitFile({ type: 'asset', fileName: pageFile(lang), source: renderPage(components, pageWords(lang, locales)) });
        }
        this.info(`licenses.html: ${components.length} components, ${Object.keys(PAGE_LANGUAGES).length} languages`);
      },
    },
    worker: () => ({
      name: 'pingolin-licence-page-worker',
      apply: 'build',
      generateBundle(_options, bundle) { collect(bundle); },
    }),
  };
}
