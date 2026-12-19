// The pure policy decisions, table by table, with expectations taken from docs/specs/inbox-policy.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESETS,
  inbound,
  outbound,
  parseContact,
  parsePolicy,
  type Action,
  type Contact,
  type Facts,
  type Policy,
} from '../src/policy.ts';

const known: Contact = { inbound: null, outbound: null, daily: null }; // a contact that follows the policy
const agent = (sentToday = 0, hasPendingRequest = false): Facts => ({ origin: 'agent', sentToday, hasPendingRequest });
const owner = (sentToday = 0, hasPendingRequest = false): Facts => ({ origin: 'owner', sentToday, hasPendingRequest });
const policy = (contacts: Partial<Policy['contacts']> = {}, strangers: Partial<Policy['strangers']> = {}): Policy => ({
  contacts: { inbound: 'allow', outbound: 'allow', daily: 20, ...contacts },
  strangers: { inbound: 'ask', outbound: 'allow', ...strangers },
});

test('presets: what an agent-origin message does on each side, for a contact and for a stranger', () => {
  const table = [
    // preset,   outbound contact, outbound stranger, inbound contact, inbound stranger
    ['trusted', 'send', 'send', 'deliver', 'request'],
    ['cautious', 'send', 'hold', 'deliver', 'request'],
    ['manual', 'hold', 'hold', 'hold', 'request'],
  ] as const;
  assert.deepEqual(Object.keys(PRESETS).sort(), table.map((row) => row[0]).sort());
  for (const [name, outContact, outStranger, inContact, inStranger] of table) {
    const p = PRESETS[name];
    assert.equal(outbound(p, known, agent()), outContact, `${name} outbound to a contact`);
    assert.equal(outbound(p, null, agent()), outStranger, `${name} outbound to a stranger`);
    assert.equal(inbound(p, known, agent()), inContact, `${name} inbound from a contact`);
    assert.equal(inbound(p, null, agent()), inStranger, `${name} inbound from a stranger`);
  }
  assert.deepEqual(
    Object.values(PRESETS).map((p) => p.contacts.daily),
    [100, 20, 20],
  );
});

test('actions: a contact field overrides the policy, a null field follows it', () => {
  const table: [Action | null, Action, string, string][] = [
    // contact field, policy default, outbound verdict, inbound verdict
    ['allow', 'deny', 'send', 'deliver'],
    ['ask', 'allow', 'hold', 'hold'],
    ['deny', 'allow', 'reject', 'blocked'],
    [null, 'allow', 'send', 'deliver'],
    [null, 'ask', 'hold', 'hold'],
    [null, 'deny', 'reject', 'blocked'],
  ];
  for (const [field, fallback, out, inn] of table) {
    const p = policy({ inbound: fallback, outbound: fallback });
    const c: Contact = { inbound: field, outbound: field, daily: null };
    assert.equal(outbound(p, c, agent()), out, `outbound ${field} over ${fallback}`);
    assert.equal(inbound(p, c, agent()), inn, `inbound ${field} over ${fallback}`);
  }
});

test('daily: past the limit an allowed agent message waits for the owner, on either side', () => {
  const table: [number | null, number, number, 'send' | 'hold', 'deliver' | 'hold'][] = [
    // contact daily, policy daily, sent today, outbound, inbound
    [3, 20, 0, 'send', 'deliver'],
    [3, 20, 2, 'send', 'deliver'],
    [3, 20, 3, 'hold', 'hold'],
    [3, 20, 50, 'hold', 'hold'],
    [0, 20, 0, 'hold', 'hold'],
    [null, 20, 19, 'send', 'deliver'],
    [null, 20, 20, 'hold', 'hold'],
    [null, 0, 0, 'hold', 'hold'],
  ];
  for (const [daily, fallback, sent, out, inn] of table) {
    const p = policy({ daily: fallback });
    const c: Contact = { inbound: null, outbound: null, daily };
    assert.equal(outbound(p, c, agent(sent)), out, `outbound, daily ${daily ?? fallback}, ${sent} sent`);
    assert.equal(inbound(p, c, agent(sent)), inn, `inbound, daily ${daily ?? fallback}, ${sent} sent`);
  }
});

test("owner messages skip their own side's ask and daily count, not a deny or the other side", () => {
  const over = owner(1000);
  for (const action of ['allow', 'ask'] as const) {
    assert.equal(outbound(policy({ outbound: action }), known, over), 'send', `own contact ${action}`);
    assert.equal(outbound(policy({}, { outbound: action }), null, over), 'send', `own stranger ${action}`);
  }
  assert.equal(outbound(policy({ outbound: 'deny' }), known, over), 'reject');
  assert.equal(outbound(policy({}, { outbound: 'deny' }), null, over), 'reject');
  // On the recipient's side the origin changes nothing.
  assert.equal(inbound(policy({ daily: 5 }), known, owner(5)), 'hold');
  assert.equal(inbound(policy({ inbound: 'ask' }), known, owner()), 'hold');
  assert.equal(inbound(policy({ inbound: 'deny' }), known, owner()), 'blocked');
  assert.equal(inbound(policy({}, { inbound: 'deny' }), null, owner()), 'not_accepting');
});

test('strangers: ask makes one contact request, deny refuses, a pending request refuses the rest', () => {
  const table: [Policy['strangers']['inbound'], boolean, string][] = [
    ['ask', false, 'request'],
    ['ask', true, 'awaiting_approval'],
    ['deny', false, 'not_accepting'],
    ['deny', true, 'awaiting_approval'],
  ];
  for (const [action, pending, verdict] of table) {
    assert.equal(inbound(policy({}, { inbound: action }), null, agent(0, pending)), verdict, `${action}, pending ${pending}`);
  }
  // A request still pending holds back the sender even once it is a contact.
  assert.equal(inbound(policy(), known, agent(0, true)), 'awaiting_approval');
  // The daily limit is per contact: it does not apply to a stranger.
  assert.equal(outbound(policy({ daily: 1 }, { outbound: 'allow' }), null, agent(5)), 'send');
  for (const action of ['allow', 'ask', 'deny'] as const) {
    const verdict = { allow: 'send', ask: 'hold', deny: 'reject' }[action];
    assert.equal(outbound(policy({}, { outbound: action }), null, agent()), verdict, `stranger outbound ${action}`);
  }
});

test('block is inbound deny and outbound deny', () => {
  const blocked: Contact = { inbound: 'deny', outbound: 'deny', daily: null };
  for (const p of Object.values(PRESETS)) {
    assert.equal(outbound(p, blocked, agent()), 'reject');
    assert.equal(outbound(p, blocked, owner()), 'reject');
    assert.equal(inbound(p, blocked, agent()), 'blocked');
  }
});

test('parsePolicy takes a preset name or a whole policy, and nothing else', () => {
  assert.deepEqual(parsePolicy({ preset: 'manual' }), PRESETS.manual);
  const whole = { contacts: { inbound: 'ask', outbound: 'deny', daily: 0 }, strangers: { inbound: 'deny', outbound: 'ask' } };
  assert.deepEqual(parsePolicy({ ...whole, extra: 1 }), whole);
  const bad = [
    undefined,
    {},
    { preset: 'toString' },
    { preset: 'open' },
    { ...whole, contacts: { ...whole.contacts, daily: -1 } },
    { ...whole, contacts: { ...whole.contacts, daily: 1.5 } },
    { ...whole, contacts: { ...whole.contacts, inbound: 'maybe' } },
    { ...whole, strangers: { ...whole.strangers, inbound: 'allow' } },
    { contacts: whole.contacts },
  ];
  for (const input of bad) assert.equal(parsePolicy(input), undefined, JSON.stringify(input));
});

test('parseContact fills missing fields with null and refuses bad ones', () => {
  assert.deepEqual(parseContact({ address: 'hw_x' }), { inbound: null, outbound: null, daily: null });
  assert.deepEqual(parseContact({ inbound: 'deny', outbound: 'ask', daily: 3 }), { inbound: 'deny', outbound: 'ask', daily: 3 });
  for (const input of [{ inbound: 'yes' }, { outbound: 1 }, { daily: -2 }, { daily: '5' }]) {
    assert.equal(parseContact(input), undefined, JSON.stringify(input));
  }
});
