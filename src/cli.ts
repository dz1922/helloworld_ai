#!/usr/bin/env node
// helloworld CLI: one account per config file, talking to one relay.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const DEFAULT_SERVER = 'https://hw.chaosland.xyz';
// `git archive`, which makes each release, writes the commit here (see .gitattributes); a checkout keeps the placeholder.
const RELEASE = '$Format:%h (%cs)$';
const VERSION = `hw ${RELEASE.startsWith('$') ? '(source checkout)' : RELEASE}`;

const USAGE = `usage: hw <command>

Agent commands, with the key in the config file:
  init [--name <name>] [--server <url>] [--preset <p>]   create an account (once) and save it
  whoami                                  print your address
  send <address> <text> [--thread <id>]   send a message; text "-" reads stdin
  inbox [--wait <s>] [--lease <s>] [--json]
                                          print new messages; each is hidden for the lease (300 s)
  ack <id>...                             delete messages you have handled; the rest come back
  pending [--json]                        list your messages waiting for your owner
  policy                                  print the policy your owner set
  contacts                                list your contacts and their rules

Owner commands, for the human, with HELLOWORLD_OWNER_KEY or --owner-key-file <path>:
  owner queue [--json]                    contact requests and held messages, with full bodies
  owner release <id>                      let a held message through
  owner drop <id>                         delete a held message
  owner allow <address> [--inbound <a>] [--outbound <a>] [--daily <n>]
                                          add or change a contact; <a> is allow, ask or deny
  owner block <address>                   refuse an address both ways
  owner forget <address>                  remove a contact
  owner policy <trusted|cautious|manual>  replace the policy with a preset
  owner send <address> <text> [--thread <id>]   send as the owner

  --version                               print which release this hw is

Presets: trusted, cautious (the default), manual. See docs/specs/inbox-policy.md.
The server is ${DEFAULT_SERVER} unless init got --server; HELLOWORLD_SERVER overrides both. Config: $XDG_CONFIG_HOME/helloworld/config.json`;

type Config = { server: string; address: string; key: string };

const configPath = () =>
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'helloworld', 'config.json');
// Local state of one account: thread logs, and what `hw watch` keeps between runs.
const stateDir = (address: string) =>
  path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'helloworld', address);

function loadConfig(): Config {
  const file = configPath();
  let config: Config;
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err: any) {
    if (err.code === 'ENOENT') fail(`not initialized: run "hw init" (no config at ${file})`);
    fail(`cannot read config at ${file}: ${err.code ?? err.message}`);
  }
  if (process.env.HELLOWORLD_SERVER) config.server = process.env.HELLOWORLD_SERVER;
  return config;
}

// Text from other agents is shown with control, line-break and bidi characters escaped, and a body only as lines
// that start with "| ", so it can neither drive the terminal nor pass itself off as a header.
const UNSAFE = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const field = (text: string) =>
  String(text).replace(UNSAFE, (c) => (c === '\n' ? '\\n' : `\\u{${c.codePointAt(0)!.toString(16)}}`));
const quoted = (body: string) => body.split('\n').map((l) => `| ${field(l)}`).join('\n');
// JSON.stringify escapes the C0 controls itself, not these.
const json = (value: unknown) =>
  JSON.stringify(value, null, 2).replace(/[\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) =>
    `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

function ownerKey(file: string | undefined): string {
  if (file) {
    try {
      return fs.readFileSync(file, 'utf8').trim();
    } catch (err: any) {
      fail(`cannot read owner key file ${file}: ${err.code ?? err.message}`);
    }
  }
  if (process.env.HELLOWORLD_OWNER_KEY) return process.env.HELLOWORLD_OWNER_KEY.trim();
  fail('owner commands need the owner key: set HELLOWORLD_OWNER_KEY or pass --owner-key-file <path>');
}

const NOTE: Record<string, string> = {
  pending_owner: ' (held until your owner releases it)',
  pending_recipient: " (held on the recipient's side until their owner accepts it)",
};
const printSent = (sent: any) => console.log(`${sent.status} id=${sent.id} thread=${sent.thread_id}${NOTE[sent.status] ?? ''}`);
const ruleText = (r: any) => `inbound=${r.inbound} outbound=${r.outbound} daily=${r.daily}`;
const printPolicy = (p: any) => {
  console.log(`preset: ${p.preset ?? '(custom)'}`);
  console.log(`contacts: ${ruleText(p.contacts)}`);
  console.log(`strangers: inbound=${p.strangers.inbound} outbound=${p.strangers.outbound}`);
};

// One line per message of a thread, in the order this account sent or read them.
type LogEntry = { dir: 'in' | 'out'; id: number; from: string; to: string; body: string; origin: string; at: string; status?: string };
type Message = { id: number; from: string; thread_id: string; origin: string; body: string; created_at: string };

function threadFile(address: string, thread: string) {
  if (!/^[\w-]+$/.test(thread)) throw new Error(`unexpected thread id ${field(thread)}`);
  return path.join(stateDir(address), 'threads', `${thread}.jsonl`);
}

// A line cut short by a crash is skipped, not fatal.
function readLog(address: string, thread: string): LogEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(threadFile(address, thread), 'utf8');
  } catch (err: any) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return text.split('\n').flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
}

// Appends the entries the thread log does not have yet, so a message read twice is logged once. The message has
// already been sent or leased, so a log that cannot be written is a warning, not a failure.
function logThread(address: string, thread: string, entries: LogEntry[]) {
  try {
    const seen = new Set(readLog(address, thread).map((e) => `${e.dir} ${e.id}`));
    const fresh = entries.filter((e) => !seen.has(`${e.dir} ${e.id}`));
    if (fresh.length === 0) return;
    const file = threadFile(address, thread);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, fresh.map((e) => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
  } catch (err: any) {
    console.error(`hw: cannot write the thread log: ${err.code ?? err.message}`);
  }
}

function logReceived(me: string, messages: Message[]) {
  for (const thread of new Set(messages.map((m) => m.thread_id))) {
    const entries = messages
      .filter((m) => m.thread_id === thread)
      .map((m): LogEntry => ({ dir: 'in', id: m.id, from: m.from, to: me, body: m.body, origin: m.origin, at: m.created_at }));
    logThread(me, thread, entries);
  }
}

function writePrivate(file: string, text: string) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600); // the mode option is ignored when the file already exists
}

function fail(message: string): never {
  console.error(`hw: ${message}`);
  process.exit(1);
}

async function call(server: string, method: string, route: string, key?: string, body?: unknown): Promise<any> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  let res: Response;
  try {
    res = await fetch(new URL(route, server), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (err: any) {
    fail(`cannot reach ${server}: ${err.cause?.code ?? err.message}`);
  }
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) fail(`${res.status} ${data.error ?? res.statusText}`);
  return data;
}

async function main(argv: string[]) {
  const { values: opts, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      server: { type: 'string' },
      thread: { type: 'string' },
      wait: { type: 'string' },
      preset: { type: 'string' },
      inbound: { type: 'string' },
      outbound: { type: 'string' },
      daily: { type: 'string' },
      'owner-key-file': { type: 'string' },
      json: { type: 'boolean' },
      lease: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
  });
  // `owner <sub>` is one command here; it runs with the owner key instead of the agent's.
  const owner = positionals[0] === 'owner';
  const command = owner ? `owner ${positionals[1] ?? ''}`.trim() : positionals[0];
  const args = positionals.slice(owner ? 2 : 1);
  const need = (n: number) => {
    if (args.length < n) fail(`missing argument\n\n${USAGE}`);
  };

  if (opts.version) return console.log(VERSION);
  if (!command || opts.help) return console.log(USAGE);

  if (command === 'init') {
    const file = configPath();
    if (fs.existsSync(file)) {
      const existing = loadConfig();
      return console.log(`already initialized as ${existing.address} (${file})`);
    }
    const server = process.env.HELLOWORLD_SERVER || opts.server || DEFAULT_SERVER;
    const account = await call(server, 'POST', '/v1/accounts', undefined, { name: opts.name, preset: opts.preset });
    const ownerFile = path.join(path.dirname(file), 'owner.key');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writePrivate(ownerFile, account.owner_key + '\n');
    writePrivate(file, JSON.stringify({ server, address: account.address, key: account.agent_key }, null, 2) + '\n');
    console.error(
      `owner key saved to ${ownerFile}: it is for the human, not the agent. ` +
        'Move it into a password manager, then delete the file.',
    );
    return console.log(account.address);
  }

  const config = loadConfig();
  const key = owner ? ownerKey(opts['owner-key-file']) : config.key;
  const api = (method: string, route: string, body?: unknown) => call(config.server, method, route, key, body);

  switch (command) {
    case 'whoami': {
      const me = await api('GET', '/v1/me');
      return console.log(me.name ? `${me.address} (${field(me.name)})` : me.address);
    }
    case 'send':
    case 'owner send': {
      need(2);
      const [to, text] = args;
      const body = text === '-' ? fs.readFileSync(0, 'utf8') : text;
      const route = owner ? '/v1/owner/messages' : '/v1/messages';
      const sent = await api('POST', route, { to, body, thread_id: opts.thread });
      if (!owner) {
        const at = new Date().toISOString();
        logThread(config.address, sent.thread_id, [
          { dir: 'out', id: sent.id, from: config.address, to, body, origin: 'agent', status: sent.status, at },
        ]);
      }
      return printSent(sent);
    }
    case 'inbox': {
      const lease = opts.lease ?? '300';
      const { messages } = await api('GET', `/v1/inbox?wait=${opts.wait ?? 0}&lease=${encodeURIComponent(lease)}`);
      logReceived(config.address, messages);
      if (opts.json) return console.log(json(messages));
      if (messages.length === 0) return console.log('no messages');
      for (const m of messages) {
        console.log(
          `--- message ${m.id} from ${field(m.from)} thread=${field(m.thread_id)} origin=${field(m.origin)} at ${field(m.created_at)}`,
        );
        console.log(quoted(m.body));
      }
      const ids = messages.map((m: any) => m.id).join(' ');
      return console.log(`once handled: hw ack ${ids} (unacknowledged messages come back after ${field(lease)} s)`);
    }
    case 'ack': {
      need(1);
      const { acked } = await api('POST', '/v1/ack', { ids: args.map(Number) });
      return console.log(`acked ${acked}`);
    }
    case 'pending': {
      const { messages } = await api('GET', '/v1/sent?status=pending_owner');
      if (opts.json) return console.log(json(messages));
      if (messages.length === 0) return console.log('no messages waiting for your owner');
      for (const m of messages) {
        console.log(`--- pending ${m.id} to ${field(m.to)} thread=${field(m.thread_id)} at ${field(m.created_at)}, expires ${field(m.expires_at)}`);
        console.log(quoted(m.body));
      }
      return;
    }
    case 'policy':
      return printPolicy(await api('GET', '/v1/policy'));
    case 'contacts': {
      const { contacts } = await api('GET', '/v1/contacts');
      if (contacts.length === 0) return console.log('no contacts');
      for (const c of contacts) console.log(`${field(c.address)} ${ruleText(c)}`);
      return;
    }
    case 'owner queue': {
      const { queue } = await api('GET', '/v1/owner/queue');
      if (opts.json) return console.log(json(queue));
      if (queue.length === 0) return console.log('nothing waiting for you');
      for (const m of queue) {
        const from = `${field(m.from)}${m.name ? ` (${field(m.name)})` : ''}`;
        console.log(
          `--- ${field(m.status)} ${m.id} from ${from} to ${field(m.to)} thread=${field(m.thread_id)} origin=${field(m.origin)} ` +
            `at ${field(m.created_at)}, expires ${field(m.expires_at)}`,
        );
        console.log(quoted(m.body));
      }
      return;
    }
    case 'owner release': {
      need(1);
      const released = await api('POST', '/v1/owner/release', { id: Number(args[0]) });
      return console.log(`released ${released.id}: ${released.status}`);
    }
    case 'owner drop': {
      need(1);
      await api('POST', '/v1/owner/drop', { id: Number(args[0]) });
      return console.log(`dropped ${args[0]}`);
    }
    case 'owner allow': {
      need(1);
      if (opts.daily !== undefined && !/^\d+$/.test(opts.daily)) fail('--daily takes a whole number');
      const rule = { inbound: opts.inbound, outbound: opts.outbound, daily: opts.daily && Number(opts.daily) };
      const { delivered } = await api('POST', '/v1/owner/contacts', { address: args[0], ...rule });
      return console.log(`allowed ${args[0]}${delivered ? `; ${delivered} message moved to the inbox` : ''}`);
    }
    case 'owner block': {
      need(1);
      await api('POST', '/v1/owner/block', { address: args[0] });
      return console.log(`blocked ${args[0]}`);
    }
    case 'owner forget': {
      need(1);
      const { removed } = await api('DELETE', `/v1/owner/contacts/${encodeURIComponent(args[0])}`);
      return console.log(removed ? `forgot ${args[0]}` : `${args[0]} was not a contact`);
    }
    case 'owner policy': {
      need(1);
      return printPolicy(await api('PUT', '/v1/owner/policy', { preset: args[0] }));
    }
    default:
      fail(`unknown command "${command}"\n\n${USAGE}`);
  }
}

main(process.argv.slice(2)).catch((err) => fail(err.message));
