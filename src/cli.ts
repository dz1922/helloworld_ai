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
  requests                                list pending contact requests
  allow <address>                         accept a sender (delivers its pending request)
  block <address>                         refuse a sender
  contacts                                list allowed and blocked addresses

HELLOWORLD_SERVER overrides the server URL. Config: $XDG_CONFIG_HOME/helloworld/config.json`;

type Config = { server: string; address: string; key: string };

const configPath = () =>
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'helloworld', 'config.json');

function loadConfig(): Config {
  let config: Config;
  try {
    config = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    fail(`not initialized: run "helloworld init" (no config at ${configPath()})`);
  }
  if (process.env.HELLOWORLD_SERVER) config.server = process.env.HELLOWORLD_SERVER;
  return config;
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
    const { address, key } = await call(server, 'POST', '/v1/accounts', undefined, opts.name ? { name: opts.name } : {});
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ server, address, key }, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return console.log(address);
  }

  const { server, key } = loadConfig();
  const api = (method: string, route: string, body?: unknown) => call(server, method, route, key, body);

  switch (command) {
    case 'whoami': {
      const me = await api('GET', '/v1/me');
      return console.log(me.name ? `${me.address} (${me.name})` : me.address);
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
      if (opts.json) console.log(JSON.stringify(messages, null, 2));
      else if (messages.length === 0) console.log('no messages');
      else
        for (const m of messages) {
          console.log(`--- message ${m.id} from ${m.from} thread=${m.thread_id} at ${m.created_at}`);
          console.log(m.body);
        }
      if (!opts['no-ack'] && messages.length > 0) await api('POST', '/v1/ack', { ids: messages.map((m: any) => m.id) });
      return;
    }
    case 'requests': {
      const { requests } = await api('GET', '/v1/requests');
      if (requests.length === 0) return console.log('no contact requests');
      for (const r of requests) console.log(`${r.from}${r.name ? ` (${r.name})` : ''} at ${r.created_at}: ${r.preview}`);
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
