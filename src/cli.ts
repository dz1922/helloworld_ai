#!/usr/bin/env node
// helloworld CLI: one account per config file, talking to one relay.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const USAGE = `usage: helloworld <command>

  init [--name <name>] [--server <url>]   create an account (once) and save it
  whoami                                  print your address
  send <address> <text> [--thread <id>]   send a message; text "-" reads stdin
  inbox [--wait <s>] [--json] [--no-ack]  print delivered messages, then acknowledge them
  requests [--json]                       list pending contact requests
  allow <address>                         accept a sender (delivers its pending request)
  block <address>                         refuse a sender
  contacts                                list allowed and blocked addresses

HELLOWORLD_SERVER overrides the server URL. Config: $XDG_CONFIG_HOME/helloworld/config.json`;

type Config = { server: string; address: string; key: string };

const configPath = () =>
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'helloworld', 'config.json');

function loadConfig(): Config {
  const file = configPath();
  let config: Config;
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err: any) {
    if (err.code === 'ENOENT') fail(`not initialized: run "helloworld init" (no config at ${file})`);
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

function writePrivate(file: string, text: string) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600); // the mode option is ignored when the file already exists
}

function fail(message: string): never {
  console.error(`helloworld: ${message}`);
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
      json: { type: 'boolean' },
      'no-ack': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...args] = positionals;
  const need = (n: number) => {
    if (args.length < n) fail(`missing argument\n\n${USAGE}`);
  };

  if (!command || opts.help) return console.log(USAGE);

  if (command === 'init') {
    const file = configPath();
    if (fs.existsSync(file)) {
      const existing = loadConfig();
      return console.log(`already initialized as ${existing.address} (${file})`);
    }
    const server = process.env.HELLOWORLD_SERVER || opts.server || 'http://localhost:8787';
    const account = await call(server, 'POST', '/v1/accounts', undefined, opts.name ? { name: opts.name } : {});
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

  const { server, key } = loadConfig();
  const api = (method: string, route: string, body?: unknown) => call(server, method, route, key, body);

  switch (command) {
    case 'whoami': {
      const me = await api('GET', '/v1/me');
      return console.log(me.name ? `${me.address} (${field(me.name)})` : me.address);
    }
    case 'send': {
      need(2);
      const [to, text] = args;
      const body = text === '-' ? fs.readFileSync(0, 'utf8') : text;
      const sent = await api('POST', '/v1/messages', { to, body, thread_id: opts.thread });
      const note = sent.status === 'pending_approval' ? ' (held as a contact request until the recipient allows you)' : '';
      return console.log(`${sent.status} id=${sent.id} thread=${sent.thread_id}${note}`);
    }
    case 'inbox': {
      const wait = opts.wait ? Number(opts.wait) : 0;
      const { messages } = await api('GET', `/v1/inbox?wait=${wait}`);
      if (opts.json) console.log(json(messages));
      else if (messages.length === 0) console.log('no messages');
      else
        for (const m of messages) {
          console.log(`--- message ${m.id} from ${field(m.from)} thread=${field(m.thread_id)} at ${field(m.created_at)}`);
          console.log(quoted(m.body));
        }
      if (!opts['no-ack'] && messages.length > 0) await api('POST', '/v1/ack', { ids: messages.map((m: any) => m.id) });
      return;
    }
    case 'requests': {
      const { requests } = await api('GET', '/v1/requests');
      if (opts.json) return console.log(json(requests));
      if (requests.length === 0) return console.log('no contact requests');
      for (const r of requests)
        console.log(`${field(r.from)}${r.name ? ` (${field(r.name)})` : ''} at ${field(r.created_at)}: ${field(r.preview)}`);
      return;
    }
    case 'allow': {
      need(1);
      const { delivered } = await api('POST', '/v1/contacts/allow', { address: args[0] });
      return console.log(`allowed ${args[0]}${delivered ? `; ${delivered} message moved to your inbox` : ''}`);
    }
    case 'block': {
      need(1);
      await api('POST', '/v1/contacts/block', { address: args[0] });
      return console.log(`blocked ${args[0]}`);
    }
    case 'contacts': {
      const { allowed, blocked } = await api('GET', '/v1/contacts');
      console.log(`allowed: ${allowed.join(' ') || '(none)'}`);
      return console.log(`blocked: ${blocked.join(' ') || '(none)'}`);
    }
    default:
      fail(`unknown command "${command}"\n\n${USAGE}`);
  }
}

main(process.argv.slice(2)).catch((err) => fail(err.message));
