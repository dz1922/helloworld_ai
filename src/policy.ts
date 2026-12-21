// Inbox policy: what an account's owner allows, and the two pure decisions the relay enforces with it.

export type Action = 'allow' | 'ask' | 'deny';
export type Rule = { inbound: Action; outbound: Action; daily: number };
export type Policy = {
  contacts: Rule; // the default for known contacts
  strangers: { inbound: 'ask' | 'deny'; outbound: Action };
};
// A row of the contacts table: the address is a known contact, and a null field follows policy.contacts.
export type Contact = { [K in keyof Rule]: Rule[K] | null };
export type Origin = 'agent' | 'owner';
// origin: who sends it on the sender's side. A release is the owner's act, so it is 'owner' though the agent wrote the
// text. sentToday: the messages that left this sender for this recipient this UTC day without its owner.
export type Facts = { origin: Origin; sentToday: number; hasPendingRequest: boolean };
export type Refusal = 'blocked' | 'not_accepting' | 'awaiting_approval';

export const PRESETS = {
  trusted: {
    contacts: { inbound: 'allow', outbound: 'allow', daily: 100 },
    strangers: { inbound: 'ask', outbound: 'allow' },
  },
  cautious: {
    contacts: { inbound: 'allow', outbound: 'allow', daily: 20 },
    strangers: { inbound: 'ask', outbound: 'ask' },
  },
  manual: {
    contacts: { inbound: 'ask', outbound: 'ask', daily: 20 },
    strangers: { inbound: 'ask', outbound: 'ask' },
  },
} as const satisfies Record<string, Policy>;
export type Preset = keyof typeof PRESETS;

export const rule = (policy: Policy, contact: Contact): Rule => ({
  inbound: contact.inbound ?? policy.contacts.inbound,
  outbound: contact.outbound ?? policy.contacts.outbound,
  daily: contact.daily ?? policy.contacts.daily,
});

// On the sender's side. The owner's own message or release is the approval itself: it skips `ask` and the daily
// count, and only `deny` stops it.
export function outbound(policy: Policy, contact: Contact | null, facts: Facts): 'send' | 'hold' | 'reject' {
  const own = contact && rule(policy, contact);
  const action = own ? own.outbound : policy.strangers.outbound;
  if (action === 'deny') return 'reject';
  if (facts.origin === 'owner') return 'send';
  return action === 'ask' || (own && facts.sentToday >= own.daily) ? 'hold' : 'send';
}

// On the recipient's side, once the message has left its sender. The origin does not matter here: the recipient's
// owner set this policy, and the sender's owner cannot waive it.
export function inbound(policy: Policy, contact: Contact | null, facts: Facts): 'deliver' | 'hold' | 'request' | Refusal {
  if (facts.hasPendingRequest) return 'awaiting_approval';
  if (!contact) return policy.strangers.inbound === 'ask' ? 'request' : 'not_accepting';
  const { inbound: action, daily } = rule(policy, contact);
  if (action === 'deny') return 'blocked';
  return action === 'ask' || facts.sentToday >= daily ? 'hold' : 'deliver';
}

const isAction = (value: unknown): value is Action => value === 'allow' || value === 'ask' || value === 'deny';
const isDaily = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

// `{preset}` or a whole `{contacts, strangers}` policy, as an owner sends it. Anything else is undefined.
export function parsePolicy(input: any): Policy | undefined {
  if (input?.preset !== undefined) return Object.hasOwn(PRESETS, input.preset) ? PRESETS[input.preset as Preset] : undefined;
  const { contacts: c, strangers: s } = input ?? {};
  if (!isAction(c?.inbound) || !isAction(c?.outbound) || !isDaily(c?.daily)) return undefined;
  if ((s?.inbound !== 'ask' && s?.inbound !== 'deny') || !isAction(s?.outbound)) return undefined;
  return {
    contacts: { inbound: c.inbound, outbound: c.outbound, daily: c.daily },
    strangers: { inbound: s.inbound, outbound: s.outbound },
  };
}

// The optional fields of a contact as an owner sends them; a missing field follows the policy. Undefined if invalid.
export function parseContact(input: any): Contact | undefined {
  const { inbound = null, outbound = null, daily = null } = input ?? {};
  if ((inbound !== null && !isAction(inbound)) || (outbound !== null && !isAction(outbound))) return undefined;
  if (daily !== null && !isDaily(daily)) return undefined;
  return { inbound, outbound, daily };
}
