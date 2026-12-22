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
 * The build's "Open source licenses" page (vite-licenses.ts): which package a
 * module is in, what the page names for the real packages the app ships,
 * and the cases that must fail the build instead of writing a short page.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { commonjsNotice, componentsOf, packageDirOf, packagesInSourceMap, pageFile, pageWords, PAGE_LANGUAGES, renderPage, type Component } from '../../vite-licenses';
import { readCode } from './readCode.fixture';

const UI = resolve(__dirname, '../..');

describe('packageDirOf', () => {
  it('finds the package, scoped or not, nested or not, behind a query or a virtual prefix', () => {
    expect(packageDirOf('/a/ui/node_modules/solid-js/dist/solid.js')).toBe('/a/ui/node_modules/solid-js');
    expect(packageDirOf('/a/ui/node_modules/@noble/hashes/dist/index.js')).toBe('/a/ui/node_modules/@noble/hashes');
    expect(packageDirOf('\0/a/ui/node_modules/libsodium-sumo/dist/x.js?commonjs-module')).toBe('/a/ui/node_modules/libsodium-sumo');
    expect(packageDirOf('/a/ui/node_modules/x/node_modules/@s/y/i.js')).toBe('/a/ui/node_modules/x/node_modules/@s/y');
    expect(packageDirOf('C:\\a\\ui\\node_modules\\idb\\build\\index.js')).toBe('C:/a/ui/node_modules/idb');
  });

  it('answers null for the app and for Vite\'s own modules', () => {
    expect(packageDirOf('/a/ui/src/main.tsx')).toBeNull();
    expect(packageDirOf('\0vite/preload-helper.js')).toBeNull();
    expect(packageDirOf('/a/ui/node_modules/@scope')).toBeNull();
  });
});

/** A node_modules laid out like the real one: the tests say what is in it. The build runs the plugin on the real packages. */
function fixtureRoot(opts: { sqliteNotice?: string; maplibreSources?: string[] } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'licences-fixture-'));
  const put = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const pkg = (path: string, version: string, license: string, extra: Record<string, unknown> = {}) =>
    put(`node_modules/${path}/package.json`, JSON.stringify({ name: path.split('node_modules/').pop(), version, license, ...extra }));
  const mit = (who: string) => `MIT License\n\nCopyright (c) ${who}\n\nPermission is hereby granted, free of charge.`;

  pkg('solid-js', '1.9.12', 'MIT', { homepage: 'https://solidjs.com' });
  put('node_modules/solid-js/LICENSE', mit('Ryan Carniato'));
  pkg('@fontsource/ibm-plex-sans', '5.2.8', 'OFL-1.1', { repository: { url: 'git+https://github.com/fontsource/font-files.git' } });
  put('node_modules/@fontsource/ibm-plex-sans/LICENSE', 'SIL Open Font License');

  pkg('maplibre-gl', '6.9.0', 'BSD-3-Clause', { repository: 'maplibre/maplibre-gl-js' });
  put('node_modules/maplibre-gl/LICENSE.txt', 'Copyright (c) 2023, MapLibre contributors');
  const map = (sources: string[]) => JSON.stringify({ sources });
  put('node_modules/maplibre-gl/dist/maplibre-gl.mjs.map', map(opts.maplibreSources ?? ['../src/ui/map.ts', '../node_modules/earcut/src/earcut.js']));
  put('node_modules/maplibre-gl/dist/maplibre-gl-shared.mjs.map', map(opts.maplibreSources ?? ['../node_modules/@maplibre/mlt/dist/index.js', '../node_modules/murmurhash-js/index.js']));
  put('node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs.map', map([]));
  pkg('earcut', '2.0.0', 'ISC');
  put('node_modules/earcut/LICENSE', 'the copy at the top');
  pkg('maplibre-gl/node_modules/earcut', '3.2.3', 'ISC');
  put('node_modules/maplibre-gl/node_modules/earcut/LICENSE', 'the copy MapLibre uses');
  pkg('@maplibre/mlt', '1.3.0', '(MIT OR Apache-2.0)');
  put('node_modules/@maplibre/mlt/LICENSE-MIT', mit('MapLibre contributors'));
  pkg('murmurhash-js', '1.0.0', 'MIT');
  put('node_modules/murmurhash-js/README.md', `# murmurhash-js\n\n## API\n\n## License (MIT)\n\n${mit('Gary Court')}`);

  pkg('@sqlite.org/sqlite-wasm', '3.53.4', 'Apache-2.0');
  put('node_modules/@sqlite.org/sqlite-wasm/dist/index.mjs',
    `/* @preserve\n**\n${opts.sqliteNotice ?? '** the Emscripten "glue code"\n**\n** The author disclaims copyright to this source code.'}\n*/\n/* @preserve\n** built from\n*/`);
  put('licenses/sqlite-wasm.LICENSE', 'Apache License\nVersion 2.0');
  put('licenses/emscripten.LICENSE', 'Copyright (c) 2010-2014 Emscripten authors');

  pkg('vite', '7.3.7', 'MIT');
  put('node_modules/vite/LICENSE.md', [
    '# Vite core license', 'Vite is released under the MIT license:', '', mit('2019-present, VoidZero Inc. and Vite contributors'), '',
    '# Licenses of bundled dependencies', '---------------------------------------', '',
    '## @rollup/plugin-alias, @rollup/plugin-commonjs', 'License: MIT', '',
    '> The MIT License (MIT)', '> ', '> Copyright (c) 2019 RollupJS Plugin Contributors', '>', '> Permission is hereby granted, free of charge.',
    '', '---------------------------------------', '', '## other', '> Permission is hereby granted, to someone else.',
  ].join('\n'));
  return root;
}

const shippedIds = (root: string) => [
  join(root, 'node_modules/solid-js/dist/solid.js'),
  join(root, 'node_modules/maplibre-gl/dist/maplibre-gl.mjs'),
  `${join(root, 'node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm')}?url`,
  join(root, 'node_modules/@fontsource/ibm-plex-sans/400.css'),
  '\0vite/preload-helper.js',
  '\0commonjsHelpers.js',
];

describe('componentsOf', () => {
  let root = '';
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = ''; });
  const list = () => { root = fixtureRoot(); return componentsOf(shippedIds(root), root); };

  it('names each package with its version, licence, source and its own licence text', () => {
    const components = list();
    const solid = components.find((c) => c.name === 'solid-js')!;
    expect(solid).toMatchObject({ version: '1.9.12', licence: 'MIT', url: 'https://solidjs.com' });
    expect(solid.texts).toEqual([{ file: 'LICENSE', text: expect.stringContaining('Ryan Carniato') }]);
    expect(components.find((c) => c.name === 'maplibre-gl')!.url).toBe('https://github.com/maplibre/maplibre-gl-js');
    expect(components.find((c) => c.name === '@fontsource/ibm-plex-sans')!.url).toBe('https://github.com/fontsource/font-files');
  });

  it('names what MapLibre\'s prebuilt files were made from, in the versions MapLibre has', () => {
    const components = list();
    expect(components.find((c) => c.name === 'earcut')).toMatchObject({
      version: '3.2.3', note: 'Inside MapLibre\'s build.', texts: [{ file: 'LICENSE', text: 'the copy MapLibre uses' }],
    });
    expect(components.find((c) => c.name === '@maplibre/mlt')!.note).toBe('Offered under MIT or Apache-2.0; used under MIT.');
  });

  it('names SQLite and Emscripten inside sqlite-wasm, with SQLite\'s own notice', () => {
    const components = list();
    expect(components.find((c) => c.name === 'SQLite')!.texts[0].text).toBe('the Emscripten "glue code"\n\nThe author disclaims copyright to this source code.');
    expect(components.find((c) => c.name === 'Emscripten')!.texts[0].text).toMatch(/Emscripten authors/);
  });

  it('finds the licence of a package that ships no licence file', () => {
    const components = list();
    expect(components.find((c) => c.name === 'murmurhash-js')!.texts).toEqual([{ file: 'README.md', text: expect.stringMatching(/^MIT License[^]*Gary Court/) }]);
    expect(components.find((c) => c.name === '@sqlite.org/sqlite-wasm')!.texts[0].text).toMatch(/^Apache License/);
  });

  it('names Vite for its helpers with its own notice only, and the CommonJS helpers\' authors', () => {
    const components = list();
    const vite = components.find((c) => c.name === 'vite')!;
    expect(vite.texts[0].text).toMatch(/VoidZero Inc\. and Vite contributors/);
    expect(vite.texts[0].text).not.toMatch(/bundled dependencies/);
    expect(components.find((c) => c.name === '@rollup/plugin-commonjs')!.texts[0].text).toMatch(/RollupJS Plugin Contributors/);
  });

  it('lists each package once, in name order', () => {
    const keys = list().map((c) => `${c.name}@${c.version}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort((a, b) => a.localeCompare(b, 'en'))).toEqual(keys);
  });

  it('fails when MapLibre\'s source maps name nothing, or sqlite-wasm lost its notice', () => {
    root = fixtureRoot({ maplibreSources: ['../src/ui/map.ts'] });
    expect(() => componentsOf(shippedIds(root), root)).toThrow(/maplibre-gl's source maps name no package/);
    rmSync(root, { recursive: true, force: true });
    root = fixtureRoot({ sqliteNotice: '** something else' });
    expect(() => componentsOf(shippedIds(root), root)).toThrow(/sqlite-wasm no longer starts with SQLite's notice/);
  });
});

describe('the installed packages', () => {
  it('MapLibre\'s source maps name packages, each with a licence the page can show', () => {
    const map = readCode(join(UI, 'node_modules/maplibre-gl/dist/maplibre-gl-shared.mjs.map'));
    expect(packagesInSourceMap(map)).toEqual(expect.arrayContaining(['@mapbox/vector-tile', 'earcut', 'pbf']));
    const names = componentsOf([join(UI, 'node_modules/maplibre-gl/dist/maplibre-gl.mjs')], UI).map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['maplibre-gl', 'gl-matrix', 'murmurhash-js']));
  });

  it('the texts kept in licenses/ are Apache\'s and Emscripten\'s', () => {
    expect(readCode(join(UI, 'licenses/sqlite-wasm.LICENSE'))).toMatch(/Apache License\s+Version 2\.0/);
    expect(readCode(join(UI, 'licenses/emscripten.LICENSE'))).toMatch(/Emscripten authors[^]*Permission is hereby granted/);
  });
});

describe('what fails the build', () => {
  let root = '';
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  function fakePackage(name: string, license: string | undefined, licenceFile: boolean): string {
    root = mkdtempSync(join(tmpdir(), 'licences-'));
    const dir = join(root, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', license }));
    if (licenceFile) writeFileSync(join(dir, 'LICENSE'), 'Copyright 2026 Someone');
    return join(dir, 'index.js');
  }

  it('a licence not on the list', () => {
    expect(() => componentsOf([fakePackage('strong', 'GPL-2.0-only', true)], root)).toThrow(/GPL-2\.0-only.*ALLOWED_LICENCES/);
  });

  it('no stated licence', () => {
    expect(() => componentsOf([fakePackage('silent', undefined, true)], root)).toThrow(/no stated licence/);
  });

  it('no licence file', () => {
    expect(() => componentsOf([fakePackage('bare', 'MIT', false)], root)).toThrow(/ships no licence file/);
  });

  it('a virtual module it cannot name', () => {
    expect(() => componentsOf(['\0some-plugin:helper'], UI)).toThrow(/cannot name/);
  });
});

describe('commonjsNotice', () => {
  it('reads the quoted notice from the section that names the plugin, and nothing else', () => {
    const licence = [
      '# Vite core license', 'MIT ...', '# Licenses of bundled dependencies', '---------------------------------------',
      '', '## @rollup/plugin-alias, @rollup/plugin-commonjs', 'License: MIT', '',
      '> The MIT License (MIT)', '> ', '> Copyright (c) 2019 RollupJS Plugin Contributors', '>',
      '> Permission is hereby granted, free of charge.', '', '---------------------------------------',
      '', '## other', '> Permission is hereby granted, to someone else.',
    ].join('\n');
    expect(commonjsNotice(licence)).toBe('The MIT License (MIT)\n\nCopyright (c) 2019 RollupJS Plugin Contributors\n\nPermission is hereby granted, free of charge.');
    expect(commonjsNotice('# Vite core license\nnothing bundled')).toBeNull();
  });
});

describe('renderPage', () => {
  const c = (name: string, text: string, licence = 'MIT'): Component =>
    ({ name, version: '1.0.0', licence, url: `https://example.com/${name}`, note: '', texts: [{ file: 'LICENSE', text }] });

  it('shows a text once for every package it covers, and links each package to it', () => {
    const html = renderPage([c('a', 'Same text'), c('b', 'Same text'), c('d', 'Other text', '(MIT OR Apache-2.0)')]);
    expect(html.match(/<pre>/g)).toHaveLength(2);
    expect(html).toContain('<p class="m">a 1.0.0, b 1.0.0</p>');
    expect(html).toContain('<a href="#t1">MIT</a>');
    expect(html).toContain('<a href="#t2">MIT OR Apache-2.0</a>');
    expect(html).toContain('<h2>Components (3)</h2>');
  });

  it('escapes what the licence files say', () => {
    const html = renderPage([c('a', 'Copyright <someone@example.com> & "others"')]);
    expect(html).toContain('Copyright &lt;someone@example.com&gt; &amp; &quot;others&quot;');
    expect(html).not.toContain('<someone@');
  });

  it('has no script', () => {
    expect(renderPage([c('a', 'x')])).not.toMatch(/<script/i);
  });

  it('keeps the notices\' email addresses out of Cloudflare\'s obfuscation', () => {
    const html = renderPage([c('a', 'Copyright 2018 Someone <someone@example.com>')]);
    const body = html.slice(html.indexOf('<body>') + '<body>'.length, html.indexOf('</body>')).trim();
    expect(body.startsWith('<!--email_off-->')).toBe(true);
    expect(body.endsWith('<!--/email_off-->')).toBe(true);
    expect(body.indexOf('someone@example.com')).toBeGreaterThan(body.indexOf('<!--email_off-->'));
  });
});

describe('the page in each language', () => {
  const c = (name: string): Component =>
    ({ name, version: '1.0.0', licence: 'MIT', url: `https://example.com/${name}`, note: '', texts: [{ file: 'LICENSE', text: 'Permission is hereby granted' }] });
  const locales = join(__dirname, 'i18n', 'locales');

  it("is written for every language the app has, licenses.html being the English one", () => {
    const languages = readdirSync(locales).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
    expect(Object.keys(PAGE_LANGUAGES).sort()).toEqual(languages);
    expect(pageFile('en')).toBe('licenses.html');
    expect(pageFile('fr')).toBe('licenses-fr.html');
  });

  it("the English page's words are en.json's, word for word", () => {
    expect(renderPage([c('a')])).toBe(renderPage([c('a')], pageWords('en', locales)));
  });

  it("says its language, words its own lines, and keeps the source link and the licence texts as they are", () => {
    for (const lang of Object.keys(PAGE_LANGUAGES)) {
      const words = pageWords(lang, locales);
      const html = renderPage([c('a'), c('b')], words);
      expect(html, lang).toContain(`<html lang="${PAGE_LANGUAGES[lang]}">`);
      expect(html, lang).toContain(`<h1>${words.title}</h1>`);
      expect(html, lang).toContain(`<h2>${words.components.replace('{count}', '2')}</h2>`);
      expect(html, lang).toContain('<a href="https://github.com/pingolindev/track-web-public">https://github.com/pingolindev/track-web-public</a>');
      expect(html, lang).toContain('<pre>Permission is hereby granted</pre>');
      expect(html, lang).not.toMatch(/<script/i);
    }
  });
});
