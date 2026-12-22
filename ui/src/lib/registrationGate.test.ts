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
import { parentAboutUrl, parentGate, registrationGate } from './registrationGate';
import { splitLinkMarkup } from './placeSharedLine';
import { readCode } from './readCode.fixture';

/**
 * An account the server hasn't approved sees its own screen and no app: under
 * review ('pending'), or "Your application wasn't approved" ('rejected'). In
 * the app shell every call of a rejected applicant would fail (their token
 * stays auth-only), and no e-mail tells them.
 */

const read = (...p: string[]) => readCode(join(__dirname, '..', ...p));
const LOCALES = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];
const locale = (lang: string) => JSON.parse(read('lib', 'i18n', 'locales', `${lang}.json`)) as { app: Record<string, string> };

describe('a gated account starts nothing of Track\'s', () => {
  it('no premium check while gated: Track refuses the token (a 401 and a refresh at every load and tab return)', () => {
    const store = read('stores', 'auth.ts');
    const start = store.indexOf('const fetchPremiumStatus = async () => {');
    const fn = store.slice(start, store.indexOf('\n};', start));
    expect(fn).toContain('if (registrationGate(user()?.registration_status)) return;');
    expect(fn.indexOf('if (registrationGate(')).toBeLessThan(fn.indexOf('apiGet<'));
  });
});

describe('the under-review screen', () => {
  it('has the same support line', () => {
    const app = read('App.tsx');
    const pending = app.slice(app.indexOf('const PendingReview = () => ('), app.indexOf('  return (', app.indexOf('const PendingReview = () => (')));
    expect(pending).toContain("{t('app.underReviewTitle')}");
    expect(pending).toContain('<SupportLine />');
    expect(app).toContain("import SupportLine from './components/SupportLine';");
  });
});

describe('which screen stands in front of the app', () => {
  it('pending and rejected each have theirs; approved, and anything unknown, let the app through', () => {
    expect(registrationGate('pending')).toBe('pending');
    expect(registrationGate('rejected')).toBe('rejected');
    for (const other of ['approved', 'Rejected', 'REJECTED', '', null, undefined, 1, {}]) {
      expect(registrationGate(other), String(other)).toBeNull();
    }
  });

  it('the app shows it, and no app, for all three', () => {
    const app = read('App.tsx');
    const store = read('stores', 'auth.ts');
    expect(store).toContain('registrationGate: () => registrationGate(user()?.registration_status) ?? parentGate(user()?.minor),');
    expect(app).toContain('<Show when={authStore.registrationGate()} fallback={');
    expect(app).toContain("{(gate) => (gate() === 'rejected' ? <NotApproved /> : gate() === 'awaiting_parent' ? <AwaitingParent /> : <PendingReview />)}");
    // The app is only the fallback: nothing of it renders behind either screen.
    const gate = app.slice(app.indexOf('<Show when={authStore.registrationGate()} fallback={'));
    expect(gate.indexOf('{props.children}')).toBeLessThan(gate.indexOf("{(gate) => (gate() === 'rejected'"));
  });
});

describe('the "not approved" screen', () => {
  const screen = read('components', 'NotApproved.tsx');
  const support = read('components', 'SupportLine.tsx');

  it('says it in the reader\'s words: the title, what happens, who is signed in, Sign out, and support', () => {
    for (const key of ['app.notApprovedTitle', 'app.notApprovedBody', 'app.signedInAs', 'auth.signOut']) {
      expect(screen, key).toContain(`t('${key}')`);
    }
    expect(screen).toContain('onClick={() => authStore.logout()}');
    expect(screen).toContain('<SupportLine />');
    // "Need help? Contact support": the portal's public support page, which needs no session.
    expect(support).toContain("const sentence = () => t('app.needHelp');");
    expect(support).toContain('<a href={`${getSafeAuthUiUrl()}/public-support`} target="_blank" rel="noopener noreferrer">{parts.link}</a>');
    // The address goes in as text, never through a replace; the glyph is decoration.
    expect(screen).toContain("const [before, ...after] = t('app.signedInAs').split('{email}');");
    expect(screen).not.toMatch(/t\('app\.signedInAs', \{/);
    expect(screen).toContain('<svg aria-hidden="true"');
  });

  it('the words, and every language keeps the address and one link', () => {
    const en = locale('en').app;
    expect(en.notApprovedTitle).toBe("Your application wasn't approved");
    expect(en.notApprovedBody).toBe("This account can't be used with Track. We delete it, and your application, 30 days after the decision.");
    expect(en.signedInAs).toBe('Signed in as {email}');
    // The portal's own support line, with no apply-again line.
    expect(en.needHelp).toBe('Need help? <a>Contact support</a>');
    expect(Object.values(en).join(' ')).not.toMatch(/apply again|reapply/i);
    for (const lang of LOCALES) {
      const app = locale(lang).app;
      expect(app.notApprovedTitle?.length, `${lang} title`).toBeGreaterThan(0);
      expect(app.notApprovedBody?.length, `${lang} body`).toBeGreaterThan(0);
      expect(app.signedInAs?.split('{email}').length, `${lang} signedInAs`).toBe(2);
      const parts = splitLinkMarkup(app.needHelp ?? '');
      expect(parts, `${lang} support`).not.toBeNull();
      expect(parts!.link.length, `${lang} support link`).toBeGreaterThan(0);
      expect(parts!.before + parts!.after, `${lang} support`).not.toMatch(/<\/?a>/);
    }
  });
});

describe("a child's account a parent hasn't approved", () => {
  it('holds back any minor that is not approved, a state this page does not know included', () => {
    expect(parentGate(undefined)).toBeNull();
    expect(parentGate(null)).toBeNull();
    expect(parentGate({ age_group: '13_15', state: 'approved' })).toBeNull();
    expect(parentGate({ age_group: '13_15', state: 'awaiting_parent' })).toBe('awaiting_parent');
    expect(parentGate({ age_group: '13_15', state: 'a_later_state' })).toBe('awaiting_parent');
    expect(parentGate({ age_group: '13_15' })).toBe('awaiting_parent');
  });

  it("links the age group's page on the account site, and none for a group it doesn't know", () => {
    expect(parentAboutUrl('https://account.pingolindev.com/', 'under_13')).toBe('https://account.pingolindev.com/family/about/under-13');
    expect(parentAboutUrl('https://account.pingolindev.com', '13_15')).toBe('https://account.pingolindev.com/family/about/13-15');
    expect(parentAboutUrl('https://account.pingolindev.com', '16_17')).toBe('https://account.pingolindev.com/family/about/16-17');
    expect(parentAboutUrl('https://account.pingolindev.com', '18_plus')).toBeNull();
    expect(parentAboutUrl('https://account.pingolindev.com', undefined)).toBeNull();
  });

  it("re-reads /auth/me when Track refuses a circle as parent_approval_needed, in create and accept", () => {
    const circles = read('stores', 'circles.ts');
    expect(circles.split("response.errorCode === 'parent_approval_needed') void authStore.recheckMinor();").length - 1).toBe(2);
  });
});
