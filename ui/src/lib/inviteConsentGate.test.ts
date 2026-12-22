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
 * Consent is a condition of membership.
 *
 * Without consent to location sharing nobody is in the circle, and
 * declining just leaves the invitation there.
 *
 * So the location notice gates joining and creating: nothing touches the circle until
 * it is answered, the consent travels with the accept or the create (one request,
 * which the server commits with the membership), and anything but "Join and share my
 * location" / "Create and share my location" joins or creates nothing. Stopping
 * sharing for good is leaving the circle, with its own Leave action.
 *
 * Source-reading, like `inviteAcceptRefresh.test.ts` next door: the ordering is
 * what can regress, and a runtime test of a Solid modal would assert far less.
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { readCode } from './readCode.fixture';

const root = join(__dirname, '..');
const modal = readCode(join(root, 'components/ReceivedInvitesModal.tsx'));
const store = readCode(join(root, 'stores/circles.ts'));
const notice = readCode(join(root, 'components/LocationConsentModal.tsx'));
const create = readCode(join(root, 'components/CreateCircleModal.tsx'));
const privacy = readCode(join(root, 'components/PrivacySettingsModal.tsx'));
const mapView = readCode(join(root, 'pages/MapView.tsx'));
const en = JSON.parse(readCode(join(root, 'lib/i18n/locales/en.json')));
const locales: Record<string, { consent: Record<string, string> }> = Object.fromEntries(
  ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'].map((l) => [l, JSON.parse(readCode(join(root, `lib/i18n/locales/${l}.json`)))]),
);

const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = text.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return text.slice(start, end);
};

describe('joining is agreeing', () => {
  const accept = between(store, 'const acceptReceivedInvite', 'const declineReceivedInvite');

  it('tapping Accept opens the notice instead of accepting', () => {
    // handleAccept must not call the store: the accept would race the
    // question, and nothing would gate it.
    const body = between(modal, 'const handleAccept =', 'const onConsentAnswer');
    expect(body).not.toContain('acceptReceivedInvite');
    expect(body).toContain('setConsentFor');
  });

  it('not agreeing joins nothing and says the invitation is still there', () => {
    const body = between(modal, 'const onConsentAnswer', 'const inviteId');
    const declineBranch = body.slice(body.indexOf('if (!agreed)'));
    expect(declineBranch).not.toContain('acceptReceivedInvite');
    expect(declineBranch).not.toContain('decline');
    // It must return rather than fall through into the accept.
    expect(declineBranch).toContain('return;');
    expect(declineBranch).toContain("t('receivedInvites.notJoined'");
    expect(en.receivedInvites.notJoined).toBe(
      "You didn't join {circle}. Your invitation is still under Received invites if you change your mind.",
    );
  });

  it("the notice's main button says what agreeing does", () => {
    expect(modal).toContain('purpose="join"');
    expect(notice).toContain("props.purpose === 'create' ? t('consent.createCircle') : t('consent.joinCircle')");
    // The buttons name the sharing, as both phones' do. A join made here starts
    // the person's phones sharing with the circle, and on the protective
    // reading of Quebec's s. 8.1 the act that turns a location function on must
    // name it.
    expect(en.consent.joinCircle).toBe('Join and share my location');
    expect(en.consent.createCircle).toBe('Create and share my location');
    // Quebec reads French first: the same words as Track Android's values-fr.
    expect(locales.fr.consent.joinCircle).toBe('Rejoindre et partager ma position');
    expect(locales.fr.consent.createCircle).toBe('Créer et partager ma position');
    expect(notice).not.toContain('joinAndShare');
    expect(notice).not.toContain('createAndShare');
  });

  it('a line under the buttons says the phone shares, not the browser', () => {
    expect(en.consent.browserNote).toBe("Track on your phone shares it. This browser doesn't.");
    expect(locales.fr.consent.browserNote).toBe("C'est Track sur votre téléphone qui la partage, pas ce navigateur.");
    // Inside the footer, after both buttons, and read with the main one.
    const foot = between(notice, '<div class="consent-foot">', '</div>');
    const line = foot.indexOf("{t('consent.browserNote')}");
    expect(line).toBeGreaterThan(foot.indexOf("t('consent.joinCircle')"));
    expect(line).toBeGreaterThan(foot.indexOf("t('consent.notNow')"));
    expect(foot).toContain('<p id="consent-browser-note" class="consent-browser-note">');
    expect(foot).toContain('aria-describedby="consent-browser-note"');
  });

  it("the notice's heading says what is about to happen, for each purpose", () => {
    // "Before you join …" (and "Before you create …" for a new circle),
    // above the circle's name.
    expect(notice).toContain("<p>{props.purpose === 'create' ? t('consent.beforeYouCreate') : t('consent.beforeYouJoin')}</p>");
    expect(notice).toContain('<h2 id="consent-title">{props.circleName}</h2>');
    expect(en.consent.beforeYouJoin).toBe('Before you join');
    expect(en.consent.beforeYouCreate).toBe('Before you create');
    expect(notice).not.toContain('beforeYouShare');
  });

  it("every language's buttons are Track Android's own words for them", () => {
    // track-android res/values*/strings.xml, location_notice_join and
    // location_notice_create, so the web and the phone say the same.
    const ANDROID: Record<string, [string, string]> = {
      en: ['Join and share my location', 'Create and share my location'],
      de: ['Beitreten und meinen Standort teilen', 'Erstellen und meinen Standort teilen'],
      es: ['Unirme y compartir mi ubicación', 'Crear y compartir mi ubicación'],
      fr: ['Rejoindre et partager ma position', 'Créer et partager ma position'],
      ja: ['参加して位置情報を共有', '作成して位置情報を共有'],
      ko: ['참여하고 내 위치 공유하기', '서클을 만들고 내 위치 공유하기'],
      pt: ['Entrar e compartilhar minha localização', 'Criar e compartilhar minha localização'],
      zh: ['加入并共享我的位置', '创建并共享我的位置'],
    };
    expect(Object.keys(ANDROID).sort()).toEqual(Object.keys(locales).sort());
    for (const [lang, [join, create]] of Object.entries(ANDROID)) {
      expect(locales[lang].consent.joinCircle, `${lang} consent.joinCircle`).toBe(join);
      expect(locales[lang].consent.createCircle, `${lang} consent.createCircle`).toBe(create);
    }
  });

  it('every language has the new words, and none keeps the old keys', () => {
    const SHARE = /share|teil|compart|partag|共有|공유|共享|分享/i;
    for (const [lang, strings] of Object.entries(locales)) {
      for (const key of ['joinCircle', 'createCircle', 'browserNote', 'beforeYouJoin', 'beforeYouCreate']) {
        expect(strings.consent[key], `${lang} consent.${key}`).toBeTruthy();
      }
      for (const old of ['joinAndShare', 'createAndShare', 'beforeYouShare']) {
        expect(old in strings.consent, `${lang} still has consent.${old}`).toBe(false);
      }
      // Both buttons name the sharing in every language...
      expect(strings.consent.joinCircle, `${lang} consent.joinCircle`).toMatch(SHARE);
      expect(strings.consent.createCircle, `${lang} consent.createCircle`).toMatch(SHARE);
      // ...and the note names the phone's app, where the sharing happens.
      expect(strings.consent.browserNote, `${lang} consent.browserNote`).toContain('Track');
      // The heading above the circle's name still says only join or create.
      expect(`${strings.consent.beforeYouJoin} ${strings.consent.beforeYouCreate}`, lang).not.toMatch(SHARE);
    }
  });

  it('the consent travels WITH the accept, in the same request', () => {
    expect(accept).toContain('apiPost(`/api/v1/invites/${inviteId}/accept`, {');
    expect(accept).toContain("location_consent: { client_notice_version: noticeVersion, surface: 'web' }");
  });

  it('there is no second request to record it, and so nothing to undo', () => {
    // Accepting, then sending the consent, then leaving if that failed
    // would make "joined without consent" reachable between the two.
    expect(accept).not.toContain('/api/v1/consent/location/circles/');
    expect(accept).not.toContain('/leave');
  });

  it('the accept cannot be called without the version that was on screen', () => {
    const signature = store.slice(store.indexOf('const acceptReceivedInvite'), store.indexOf('const acceptReceivedInvite') + 220);
    expect(signature).toContain('noticeVersion: string');
    // Not optional: a caller that skipped the notice would otherwise compile.
    expect(signature).not.toContain('noticeVersion?:');
  });
});

/**
 * There is no /invite/{token} link path.
 *
 * It would be an ungated way into a circle, joining on page load with no
 * notice and no consent row, and the server has no routes for it (`GET
 * /invite/{token}/info`, `POST /circles/{id}/join`). The only way in is
 * accepting an invitation from the received list, which the tests above gate
 * on the notice. An old link just lands on the map.
 */
describe('the invite LINK is gone', () => {
  it('no page or store code resolves or joins by token any more', () => {
    for (const [name, text] of [['MapView', mapView], ['circles store', store]] as const) {
      expect(text, name).not.toContain('resolveInviteToken');
      expect(text, name).not.toContain('/invite/${encodeURIComponent');
      expect(text, name).not.toMatch(/\/join['`]/);
      expect(text, name).not.toContain('inviteLinkConsent');
    }
  });

  it('an old /invite/… URL lands on the map, joining nothing', () => {
    const at = mapView.indexOf("/^\\/invite\\//");
    expect(at).toBeGreaterThan(-1);
    const line = mapView.slice(at, mapView.indexOf('\n', at));
    expect(line).toContain("navigate('/', { replace: true })");
  });
});

/**
 * Creating a circle is agreeing: the notice comes first and a decline creates
 * nothing. Created first and asked after, a creator who declined would be a
 * member sharing nothing.
 */
describe('creating a circle is agreeing', () => {
  const handleCreate = between(create, 'const handleCreate', 'const onAnswer');
  const onAnswer = between(create, 'const onAnswer', 'const handleClose');
  const storeCreate = between(store, 'const createCircle = async', 'const sharesLocationWith');

  it('pressing Create shows the notice and creates nothing yet', () => {
    expect(handleCreate).toContain('setAskingFor(circleName)');
    expect(handleCreate).not.toContain('createCircle');
    expect(create).toContain('<LocationConsentModal purpose="create"');
  });

  it('not agreeing creates nothing, says nothing, and keeps the name typed in (like both apps)', () => {
    const declineBranch = onAnswer.slice(0, onAnswer.indexOf('setIsCreating(true)'));
    expect(declineBranch).toContain('if (!circleName || !agreed) return;');
    expect(declineBranch).not.toContain('createCircle');
    expect(declineBranch).not.toContain('setName');
    expect(create).not.toContain('createNotAgreed');
    expect(en.circles.createNotAgreed).toBeUndefined();
  });

  it('agreeing creates, with the version that was on screen', () => {
    expect(onAnswer).toContain('circlesStore.createCircle(circleName, noticeVersion');
  });

  it('the consent travels WITH the create, in the same request', () => {
    expect(storeCreate).toContain('noticeVersion: string');
    expect(storeCreate).not.toContain('noticeVersion?:');
    expect(storeCreate).toContain("location_consent: { client_notice_version: noticeVersion, surface: 'web' }");
    expect(storeCreate).not.toContain('/api/v1/consent/location/circles/');
  });

  it('a tab without its keys retries the handoff instead of asking to sign out', () => {
    // This is the create the button actually runs.
    expect(storeCreate).toContain('authStore.retryKeyHandoff({ remind: true })');
    expect(storeCreate).not.toMatch(/log out and log back in/i);
  });
});

/**
 * Stopping sharing is leaving, and the circle's own Leave action does it.
 * There is no "Stop sharing my location" button: an owner can't leave, so it
 * could only show them a message, and for a member it would lead to Leave, one
 * tap from the circle's own. The server keeps its withdraw route (DELETE
 * /consent/location/circles/{id}); the web doesn't call it.
 */
describe('the "Stop sharing my location" button is gone', () => {
  const REMOVED = ['stopSharing', 'stopTitle', 'stopConfirm', 'stopConfirmOwner', 'leaveCircle', 'pauseInstead', 'stopFailed'];
  const handlePause = between(privacy, 'const handlePause', 'const handleResume');

  it('no button, no confirmation, and nothing that ran them', () => {
    for (const gone of ['consent.stopSharing', 'confirmStop', 'stopAndLeave', 'pauseInstead', 'stopBusy', 'stopError', 'onLeft']) {
      expect(privacy, gone).not.toContain(gone);
    }
    for (const key of REMOVED) expect(privacy, key).not.toContain(`consent.${key}`);
  });

  it('nothing in the web withdraws: the store call went, and no code deletes a consent', () => {
    expect(store).not.toContain('stopSharingAndLeave');
    expect(mapView).not.toContain('onLeft=');
    // Nor are there controls that keep a member sharing nothing.
    for (const gone of ['fetchLocationConsent', 'grantLocationConsent', 'withdrawLocationConsent']) {
      expect(store, gone).not.toContain(gone);
      expect(privacy, gone).not.toContain(gone);
      expect(mapView, gone).not.toContain(gone);
    }
    for (const [name, text] of [['store', store], ['privacy', privacy], ['mapView', mapView]] as const) {
      expect(text, name).not.toMatch(/apiDelete[^;]*consent\/location/);
    }
  });

  it('every language drops its words', () => {
    for (const [lang, strings] of Object.entries(locales)) {
      for (const key of REMOVED) expect(key in strings.consent, `${lang} still has consent.${key}`).toBe(false);
    }
  });

  it('what stays: the membership note, the pause, and the circle\'s own Leave', () => {
    expect(privacy).toContain("{t('consent.isMembership')}");
    expect(en.consent.isMembership).toBe(MEMBERSHIP_NOTE);
    expect(handlePause).toContain('privacyStore.pauseSharing(props.circleId, pauseDuration())');
    expect(handlePause).not.toContain('/api/v1/consent/');
    expect(privacy).toContain('onClick={handlePause}');
    // Leaving is the circle's own action, which still forgets the circle here.
    expect(store).toContain('const leaveCircle = async (circleId: string)');
    expect(store).toContain('`/api/v1/circles/${circleId}/leave`');
    const forget = between(mapView, 'const forgetLeftCircle', 'await fetchCircles();');
    expect(forget).toContain('deleteCircleKey(circleId)');
    expect(forget).toContain('forgetCircle(circleId)');
    expect(forget).toContain('forgetDeliveryApprovals(');
    expect(mapView).toContain('await forgetLeftCircle(circleId);');
  });
});

/**
 * The membership note names every way out. An owner can't leave a circle, so
 * for them stopping for good is deleting it, or transferring ownership and
 * then leaving: a transfer keeps the former owner in the circle as a member,
 * so it alone doesn't stop sharing. One string for every member: no role
 * branching. Each language uses its own existing word for the app's transfer
 * of ownership (the transferOwnership strings).
 */
const MEMBERSHIP_NOTE =
  'Sharing your location is part of being in this circle. You can pause it any time; ' +
  'to stop sharing for good, you leave the circle. As its owner, you delete it, or transfer ownership and then leave.';

describe('the membership note names the owner\'s ways out too', () => {
  /** Each language's existing word for the transfer, as its transferOwnership strings use it. */
  const TRANSFER: Record<string, RegExp> = {
    en: /transfer ownership/,
    de: /übergib|übergeb|Übergabe/,
    es: /traspas/,
    fr: /transfér/,
    ja: /譲渡/,
    ko: /인계/,
    pt: /transfer/,
    zh: /移交/,
  };

  it('the English is exactly the owner-approved sentence', () => {
    expect(en.consent.isMembership).toBe(MEMBERSHIP_NOTE);
    expect(en.consent.isMembership).not.toMatch(/hand (it )?over/i);
  });

  /** And that leaving comes after the transfer, in each language's words. */
  const THEN_LEAVE: Record<string, string> = {
    en: 'transfer ownership and then leave',
    de: 'übergibst die Eigentümerschaft und verlässt ihn dann',
    es: 'traspasas la propiedad y después sales',
    fr: 'en transférez la propriété puis vous le quittez',
    ja: 'ほかのメンバーにオーナー権限を譲渡してから退出します',
    ko: '소유권을 인계한 뒤 나가면 됩니다',
    pt: 'transfere a propriedade e depois sai',
    zh: '移交所有权后再离开',
  };

  it('every language says it, with its own word for the transfer, and leaving after it', () => {
    for (const [lang, strings] of Object.entries(locales)) {
      const note = strings.consent.isMembership;
      expect(note, `${lang} consent.isMembership`).toMatch(TRANSFER[lang]);
      expect(note, `${lang}: leaving comes after the transfer`).toContain(THEN_LEAVE[lang]);
      if (lang !== 'en') {
        const own = Object.values((strings as Record<string, Record<string, string>>).transferOwnership ?? {}).join(' ');
        expect(own, `${lang} transferOwnership uses the same word`).toMatch(TRANSFER[lang]);
      }
    }
  });

  it('one string for every member: no owner-only variant, and the dialog shows it once', () => {
    for (const [lang, strings] of Object.entries(locales)) {
      expect(Object.keys(strings.consent).filter((k) => k.startsWith('isMembership')), lang).toEqual(['isMembership']);
    }
    expect(privacy.match(/consent\.isMembership/g)?.length).toBe(1);
    expect(privacy).not.toMatch(/isOwner\(\)\s*\?\s*t\('consent\.isMembership/);
  });
});

/**
 * There is no member-without-consent state, and memberships from before the
 * notice are left alone, so nothing asks them later either.
 */
describe('no member sharing nothing, and no later prompts', () => {
  it('the backlog sweep and its banner are gone', () => {
    for (const gone of ['drainNoticeBacklog', 'reviewNextBacklog', 'backlogConsent', 'checkedBacklog', 'LocationConsentModal']) {
      expect(mapView, gone).not.toContain(gone);
    }
  });

  it('the privacy settings no longer offer to answer later', () => {
    expect(privacy).not.toContain('LocationConsentModal');
    expect(privacy).not.toContain('Review and start sharing');
    expect(privacy).not.toContain('have not been asked');
    expect(privacy).toContain("{t('consent.isMembership')}");
  });

  it('the Location sharing section explains membership only to a member who said yes', () => {
    // A membership from before the notice (implied, none, a withdrawal that
    // stayed) gets no question, like both apps. The section shows for it only
    // to say that its own sharing here is off or paused, in the words the
    // others see.
    const body = between(store, 'const sharesLocationWith', '\n  };');
    expect(body).toContain("res.data.status === 'granted' && res.data.mode === 'presented'");
    const section = between(privacy, '<Show when={sharing() === true || ownStatus() !== null}>', '\n        </Show>');
    expect(section).toContain("{t('consent.sectionTitle')}");
    const saidYes = between(section, '<Show when={sharing() === true}>', '</Show>\n          </div>');
    expect(saidYes).toContain("{t('consent.isMembership')}");
    expect(saidYes).not.toContain('<button');
    expect(privacy.match(/consent\.sectionTitle/g)?.length).toBe(1);
    expect(privacy.match(/consent\.isMembership/g)?.length).toBe(1);
  });

  it('no screen says a member is sharing nothing', () => {
    const texts = [store, modal, create, privacy, mapView, JSON.stringify(en)];
    for (const text of texts) {
      expect(text).not.toMatch(/nothing of yours is being sent/i);
      expect(text).not.toMatch(/can see everyone else, but/i);
    }
  });
});

/**
 * An invitation whose circle name this page can't read yet: the notice says
 * "this circle" in the page's language, never the English words in a French
 * notice ("Avant de rejoindre / this circle").
 */
describe('a circle the invitee cannot name yet', () => {
  it("is \"this circle\" in the page's language", () => {
    expect(modal).toContain("invite.circleName || t('circles.thisCircle'),");
    expect(modal).not.toContain("'this circle'");
    expect(locales.fr.consent).toBeTruthy();
    const fr = JSON.parse(readCode(join(root, 'lib/i18n/locales/fr.json')));
    expect(fr.circles.thisCircle).toBe('ce cercle');
  });
});
