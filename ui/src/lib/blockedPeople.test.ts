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

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { join } from 'path';
import en from './i18n/locales/en.json';

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiDelete = vi.fn();
vi.mock('./apiClient', () => ({
  apiGet: (...a: unknown[]) => apiGet(...a),
  apiPost: (...a: unknown[]) => apiPost(...a),
  apiDelete: (...a: unknown[]) => apiDelete(...a),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
}));

import {
  addressToBlock, blockedListView, blockPerson, inListOrder, LIST_FULL_CODE, listAsKnown, listBlockedPeople, unblockPerson, type Settled,
} from './blockedPeople';
import { readCode } from './readCode.fixture';

const read = (...p: string[]) => readCode(join(__dirname, '..', ...p));

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  apiDelete.mockReset();
});

/**
 * The dialog's wording, pinned letter for letter: "They are not notified",
 * and in the description "even after changing their email address" (a block
 * stays with the person's account). User-facing copy does not change by
 * accident.
 */
describe('the words of "Blocked people"', () => {
  it('are the approved ones', () => {
    expect((en as Record<string, unknown>).blockedPeople).toEqual({
      title: 'Blocked people',
      description: "People you block can't invite you to a circle, even after changing their email address. They are not notified.",
      emailLabel: 'Email address',
      block: 'Block',
      unblock: 'Unblock',
      empty: "You haven't blocked anyone.",
      // A full list.
      full: 'Your list of blocked people is full. Unblock someone to add another.',
    });
  });
});

describe('the address to block', () => {
  const NONE: { blocked_email: string }[] = [];

  it('is what was typed, without the spaces around it', () => {
    expect(addressToBlock('  sam@example.test \n', NONE)).toBe('sam@example.test');
    expect(addressToBlock('Sam.O+circles@Example.co.uk', NONE)).toBe('Sam.O+circles@Example.co.uk');
  });

  it('is nothing for what is no address', () => {
    for (const typed of ['', '   ', 'sam', 'sam@', '@example.test', 'sam@example', 'sam example@x.test', 'sam@exa mple.test', 'a@b@c.test']) {
      expect(addressToBlock(typed, NONE), JSON.stringify(typed)).toBeNull();
    }
  });

  it('is nothing for an address that is already blocked, whatever its case', () => {
    const blocked = [{ blocked_email: 'sam@example.test' }];
    expect(addressToBlock('SAM@Example.TEST', blocked)).toBeNull();
    expect(addressToBlock(' sam@example.test ', blocked)).toBeNull();
    expect(addressToBlock('pat@example.test', blocked)).toBe('pat@example.test');
  });

  it('is nothing for the person\'s own address, whatever its case', () => {
    expect(addressToBlock('Me@Example.test', NONE, 'me@example.test')).toBeNull();
    expect(addressToBlock('me@example.test', NONE, ' ME@EXAMPLE.TEST ')).toBeNull();
    expect(addressToBlock('you@example.test', NONE, 'me@example.test')).toBe('you@example.test');
    expect(addressToBlock('me@example.test', NONE, null)).toBe('me@example.test');
    expect(addressToBlock('me@example.test', NONE, '')).toBe('me@example.test');
  });
});

describe('the list', () => {
  it('is shown by address, whatever its case, and the list it was given is left as it was', () => {
    // Capitals sort before every small letter as plain text.
    const given = [{ blocked_email: 'Zoe@x.test' }, { blocked_email: 'adam@x.test' }, { blocked_email: 'Mia@x.test' }, { blocked_email: 'bea@x.test' }];
    expect(inListOrder(given).map((b) => b.blocked_email)).toEqual(['adam@x.test', 'bea@x.test', 'Mia@x.test', 'Zoe@x.test']);
    expect(given.map((b) => b.blocked_email)).toEqual(['Zoe@x.test', 'adam@x.test', 'Mia@x.test', 'bea@x.test']);
  });
});

describe('the three requests', () => {
  it('reads the list from the server', async () => {
    const rows = [{ blocked_email: 'sam@example.test', created_at: '2026-10-07T00:00:00Z' }];
    apiGet.mockResolvedValue({ success: true, data: rows });
    expect(await listBlockedPeople()).toEqual(rows);
    expect(apiGet).toHaveBeenCalledWith('/api/v1/invites/blocks');
  });

  it('a list that could not be read is no list, never an empty one', async () => {
    apiGet.mockResolvedValue({ success: false, error: 'nope' });
    expect(await listBlockedPeople()).toBeNull();
    apiGet.mockRejectedValue(new Error('offline'));
    expect(await listBlockedPeople()).toBeNull();
    apiGet.mockResolvedValue({ success: true, data: { not: 'a list' } });
    expect(await listBlockedPeople()).toBeNull();
    // The server said no: whatever else its answer carries is not the list.
    apiGet.mockResolvedValue({ success: false, data: [{ blocked_email: 'sam@example.test', created_at: '2026-10-07T00:00:00Z' }] });
    expect(await listBlockedPeople()).toBeNull();
  });

  it('blocks with one request that names the address, and says what became of it', async () => {
    apiPost.mockResolvedValue({ success: true, data: null });
    expect(await blockPerson('sam@example.test')).toBe('blocked');
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledWith('/api/v1/invites/block', { email: 'sam@example.test' });
    apiPost.mockResolvedValue({ success: false, error: 'no', status: 400 });
    expect(await blockPerson('pat@example.test')).toBe('failed');
    apiPost.mockRejectedValue(new Error('offline'));
    expect(await blockPerson('pat@example.test')).toBe('failed');
  });

  /**
   * The server refuses the block of one address too many with 409
   * `blocked_people_limit`. It has its own words: nothing was unreachable, so
   * "Pingolin couldn't reach the server, so nothing has changed yet." would be
   * wrong, and trying again never helps.
   */
  it('a full list is told apart by the server\'s code for it, never by its status or its words', async () => {
    expect(LIST_FULL_CODE).toBe('blocked_people_limit');
    apiPost.mockResolvedValue({ success: false, status: 409, errorCode: 'blocked_people_limit', error: 'whatever the server says' });
    expect(await blockPerson('pat@example.test')).toBe('full');
    // The same status with another code, or none, is a block that did not go through.
    apiPost.mockResolvedValue({ success: false, status: 409, errorCode: 'invite_already_exists' });
    expect(await blockPerson('pat@example.test')).toBe('failed');
    apiPost.mockResolvedValue({ success: false, status: 409, error: 'Your list of blocked people is full. Unblock someone to add another.' });
    expect(await blockPerson('pat@example.test')).toBe('failed');
    // And an answer that says it worked is one that worked, whatever else it carries.
    apiPost.mockResolvedValue({ success: true, errorCode: 'blocked_people_limit' });
    expect(await blockPerson('pat@example.test')).toBe('blocked');
  });

  /**
   * The address goes in the body, like a block's. A path is what a proxy's
   * access log keeps: every address a person unblocked would stand there in
   * the clear, for as long as the log is kept.
   */
  it('unblocks with the address in the BODY, never in the path', async () => {
    apiPost.mockResolvedValue({ success: true, data: null });
    expect(await unblockPerson('sam+circles@example.test')).toBe(true);
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledWith('/api/v1/invites/unblock', { email: 'sam+circles@example.test' });
    expect(apiDelete).not.toHaveBeenCalled();
    apiPost.mockResolvedValue({ success: false });
    expect(await unblockPerson('sam@example.test')).toBe(false);
    apiPost.mockRejectedValue(new Error('offline'));
    expect(await unblockPerson('sam@example.test')).toBe(false);
    // No request of this module carries an address anywhere but in a body: the
    // list's own read included (made here, so that this looks at one).
    apiGet.mockResolvedValue({ success: true, data: [] });
    await listBlockedPeople();
    expect(apiGet.mock.calls.length).toBeGreaterThan(0);
    expect(apiPost.mock.calls.length).toBeGreaterThan(0);
    for (const call of [...apiGet.mock.calls, ...apiPost.mock.calls]) expect(String(call[0])).not.toContain('@');
    expect(read('lib', 'blockedPeople.ts')).not.toContain('apiDelete');
    // (That the route is the server's is checked by the server's own test,
    // `no_route_of_the_block_list_carries_an_address_in_its_path`. A pin on
    // the backend's source here would be read only when the page changes, so
    // a backend change could go unnoticed until then.)
  });
});

/**
 * The dialog's decisions are functions, tested here, because a pin on the
 * source would miss a list that could not be read shown as "You haven't
 * blocked anyone.", an unblocked row left on screen, or an empty list after a
 * read that failed.
 */
describe('the list as it is known: what was read, put right by what the server took in this dialog', () => {
  const AT = '2026-10-07T12:00:00.000Z';
  const older = [{ blocked_email: 'older@example.test', created_at: '2026-10-01T00:00:00Z' }];
  const took = (...entries: [string, boolean][]) =>
    new Map<string, Settled>(entries.map(([address, blocked]) => [address.toLowerCase(), { blocked, address, at: AT }]));
  const NEW = took(['new@example.test', true]);

  it('with nothing taken, the list read is the list', () => {
    expect(listAsKnown(older, [], new Map())).toEqual(older);
    expect(listAsKnown([], older, new Map())).toEqual([]);
  });
  it('a list that could not be read leaves what was on screen: never an empty list', () => {
    expect(listAsKnown(null, older, new Map())).toEqual(older);
  });
  it('a block the server took is on the list when the read that follows fails', () => {
    expect(listAsKnown(null, older, NEW)).toEqual([...older, { blocked_email: 'new@example.test', created_at: AT }]);
  });
  it('and when that read is a moment behind and does not hold it yet', () => {
    expect(listAsKnown(older, older, NEW)).toEqual([...older, { blocked_email: 'new@example.test', created_at: AT }]);
    expect(listAsKnown([], [], NEW)).toEqual([{ blocked_email: 'new@example.test', created_at: AT }]);
  });
  it('is the list read back when it carries the new address, in any case, and never shows it twice', () => {
    const listed = [...older, { blocked_email: 'New@Example.test', created_at: '2026-10-07T11:59:59Z' }];
    expect(listAsKnown(listed, [], NEW)).toEqual(listed);
    expect(listAsKnown(null, older, took(['OLDER@example.test', true]))).toEqual(older);
  });
  it('the read-back replaces what was on screen: someone unblocked elsewhere is gone', () => {
    const listed = [{ blocked_email: 'new@example.test', created_at: AT }];
    expect(listAsKnown(listed, older, NEW)).toEqual(listed);
  });
  it('an address unblocked here leaves the screen at once, and stays off whatever a read says', () => {
    const gone = took(['Older@Example.test', false]);
    expect(listAsKnown(null, older, gone)).toEqual([]);
    expect(listAsKnown(older, older, gone)).toEqual([]);
    const others = [...older, { blocked_email: 'kept@example.test', created_at: AT }];
    expect(listAsKnown(others, [], gone)).toEqual([{ blocked_email: 'kept@example.test', created_at: AT }]);
  });
  it('keeps EVERY address blocked here, not only the last', () => {
    const two = took(['first@example.test', true], ['second@example.test', true]);
    expect(listAsKnown(older, older, two).map((b) => b.blocked_email)).toEqual(['older@example.test', 'first@example.test', 'second@example.test']);
  });
  it('the last thing the server took for an address is what counts', () => {
    expect(listAsKnown(older, older, took(['x@example.test', true], ['x@example.test', false]))).toEqual(older);
    expect(listAsKnown([], [], took(['x@example.test', false], ['x@example.test', true]))).toEqual([{ blocked_email: 'x@example.test', created_at: AT }]);
  });
});

describe('what stands under the field', () => {
  const one = [{ blocked_email: 'sam@example.test' }];
  it('"You haven\'t blocked anyone." only for a list that was READ and is empty', () => {
    expect(blockedListView([], false)).toBe('nobody');
  });
  it('a list that could not be read is not an empty one: nothing is said of it', () => {
    expect(blockedListView(null, false)).toBe('unread');
  });
  it('the people, when there are any', () => {
    expect(blockedListView(one, false)).toBe('people');
  });
  it('while it is being read, that and nothing else', () => {
    expect(blockedListView(null, true)).toBe('loading');
    expect(blockedListView([], true)).toBe('loading');
    expect(blockedListView(one, true)).toBe('loading');
  });
});

/**
 * The wiring, read from the source (the dialog is a component; its decisions
 * are the functions above).
 */
describe('where the words and the list are used', () => {
  const dialog = read('components', 'BlockedPeopleModal.tsx');
  const map = read('pages', 'MapView.tsx');

  it('the dialog shows the title, the description, a labelled field and the button', () => {
    expect(dialog).toContain("<h2 id=\"blocked-people-title\">{t('blockedPeople.title')}</h2>");
    expect(dialog).toContain("{t('blockedPeople.description')}");
    expect(dialog).toContain("<label for=\"blocked-people-address\">{t('blockedPeople.emailLabel')}</label>");
    expect(dialog).toContain('id="blocked-people-address"');
    expect(dialog).toContain("{t('blockedPeople.block')}");
  });

  it('the button sends only an address that is one, is not blocked yet and is not one\'s own, and never before the list is read', () => {
    expect(dialog).toContain('const ready = () => addressToBlock(typed(), people() ?? [], props.ownEmail);');
    expect(dialog).toContain('disabled={!ready() || busy() || people() === null}');
    expect(dialog).toContain('if (!address || busy() || people() === null) return;');
  });

  it('a list that could not be read is not shown as empty: the failure is said instead', () => {
    expect(dialog).toContain('setPeople(list === null ? null : listAsKnown(list, [], settled));\n    if (list === null) setFailed(true);');
    expect(dialog).toContain("<div class=\"error-message\" role=\"alert\">{t('circles.answerFailed')}</div>");
    // What stands under the field is `blockedListView`'s to say (tested above), and each of
    // its answers has one place: "nobody" is the only one that says nobody is blocked.
    expect(dialog).toContain("<Match when={blockedListView(people(), loading()) === 'nobody'}>\n                <p class=\"hint-text blocked-people-empty\">{t('blockedPeople.empty')}</p>");
    expect(dialog).toContain("<Match when={blockedListView(people(), loading()) === 'people'}>");
    expect(dialog).toContain("<Match when={blockedListView(people(), loading()) === 'loading'}>");
    expect(dialog.match(/t\('blockedPeople\.empty'\)/g)).toHaveLength(1);
    expect(dialog).not.toContain("=== 'unread'");
  });

  /**
   * After a block that went through, a re-read that fails must not put
   * "Pingolin couldn't reach the server, so nothing has changed yet." under it.
   * What the server took is shown at once and kept whatever the read says
   * (`listAsKnown`); only a request that was not taken says it failed.
   */
  it('what the server took is recorded before the list is read again, and a read that fails says nothing', () => {
    expect(dialog).toContain(
      "    settled.set(address.toLowerCase(), { blocked, address, at: new Date().toISOString() });\n"
      + "    setPeople((prev) => listAsKnown(null, prev ?? [], settled));\n"
      + "    const list = await listBlockedPeople();\n"
      + "    setPeople((prev) => listAsKnown(list, prev ?? [], settled));\n"
      + "  };");
    const block = dialog.slice(dialog.indexOf('const block = async'), dialog.indexOf('const unblock = async'));
    expect(block).toContain(
      "const outcome = await blockPerson(address);\n"
      + "      if (outcome === 'blocked') {\n        setTyped('');\n        await showTaken(address, true);\n"
      + "      } else if (outcome === 'full') {\n        setFull(true);\n"
      + "      } else {\n        setFailed(true);\n      }");
    const unblock = dialog.slice(dialog.indexOf('const unblock = async'), dialog.indexOf('return ('));
    expect(unblock).toContain('if (await unblockPerson(email)) {\n        await showTaken(email, false);\n      } else {\n        setFailed(true);\n      }');
    // The failure is said in three places only: the first read, a block and an unblock the server did not take.
    expect(dialog.match(/setFailed\(true\)/g)).toHaveLength(3);
    // A dialog opened again starts from the server's list alone.
    expect(dialog).toContain("settled.clear();\n      void load();");
  });

  it('what was typed is kept when a block fails, and cleared when it is taken', () => {
    const block = dialog.slice(dialog.indexOf('const block = async'), dialog.indexOf('const unblock = async'));
    expect(block.indexOf("setTyped('');")).toBeGreaterThan(block.indexOf("if (outcome === 'blocked') {"));
    expect(block.indexOf("setTyped('');")).toBeLessThan(block.indexOf("} else if (outcome === 'full') {"));
  });

  /** The words for that refusal alone, in their own line. */
  it('a full list is said in its own approved words, and stops being said at the next thing done', () => {
    expect(dialog).toContain("<Show when={full()}>\n              <div class=\"error-message\" role=\"alert\">{t('blockedPeople.full')}</div>\n            </Show>");
    expect(dialog.match(/t\('blockedPeople\.full'\)/g)).toHaveLength(1);
    // Set by that outcome only.
    expect(dialog.match(/setFull\(true\)/g)).toHaveLength(1);
    // Cleared when a block or an unblock is sent, and when the field changes.
    expect(dialog.match(/setFull\(false\)/g)).toHaveLength(4);
    // And a dialog opened again starts without it.
    expect(dialog).toContain("if (props.isOpen) {\n      setFailed(false);\n      setFull(false);\n      setTyped('');");
    const block = dialog.slice(dialog.indexOf('const block = async'), dialog.indexOf('const unblock = async'));
    expect(block.indexOf('setFull(false);')).toBeLessThan(block.indexOf('await blockPerson(address)'));
    const unblock = dialog.slice(dialog.indexOf('const unblock = async'), dialog.indexOf('return ('));
    expect(unblock.indexOf('setFull(false);')).toBeLessThan(unblock.indexOf('await unblockPerson(email)'));
    expect(dialog).toContain('onInput={(e) => { setTyped(e.currentTarget.value); setFailed(false); setFull(false); }}');
    // It is not the line for a request that did not get through.
    expect(dialog).toContain("<Show when={failed()}>\n              <div class=\"error-message\" role=\"alert\">{t('circles.answerFailed')}</div>");
  });

  it('each row can be unblocked, and says whom to someone who cannot see the row', () => {
    expect(dialog).toContain("aria-label={`${t('blockedPeople.unblock')} ${person.blocked_email}`}");
    expect(dialog).toContain('onClick={() => void unblock(person.blocked_email)}');
    expect(dialog).toContain('<For each={inListOrder(people() ?? [])}>');
  });

  it('Track settings opens it, Escape closes it, and it is told whose address may not be blocked', () => {
    expect(map).toContain('onClick={() => setShowBlockedPeopleModal(true)}');
    expect(map).toContain("<span>{t('blockedPeople.title')}</span>");
    expect(map).toContain('[showBlockedPeopleModal, setShowBlockedPeopleModal],');
    expect(map).toContain('ownEmail={authStore.user()?.email ?? null}');
  });
});
