// helloworld relay: accounts with an agent key and an owner key, the owner's policy enforced on every message,
// messages held for an owner, and inboxes, over plain HTTP + SQLite.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import {
  PRESETS,
  inbound,
  outbound,
  parseContact,
  parsePolicy,
  rule,
  type Contact,
  type Facts,
  type Origin,
  type Policy,
  type Preset,
} from './policy.ts';
import { RELAY_HOST, bodySize, fingerprint, isFingerprint, parseEnvelope, parsePublicKeys, verify, type PublicKeys } from './envelope.ts';

export type Config = {
  port: number;
  host?: string;
  db: string;
  maxBody: number; // bytes in one message body
  dailyCap: number; // delivered messages per recipient per UTC day; releases by the recipient's owner are exempt
  holdDays: number; // days a request or held message waits for an owner before it is deleted
  accountsPerHour: number; // account creations per client IP per hour
  maxLease: number; // seconds an inbox read may lease its messages for
  trustProxy: boolean; // a loopback peer is a proxy, and its CF-Connecting-IP or X-Forwarded-For names the client
  publicUrl?: string; // the URL install.sh downloads from; by default the one it was fetched at
};

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const num = (name: string, fallback: number) => (env[name] ? Number(env[name]) : fallback);
  return {
    port: num('HELLOWORLD_PORT', 8787),
    host: env.HELLOWORLD_HOST || undefined,
    db: env.HELLOWORLD_DB || 'helloworld.db',
    maxBody: num('HELLOWORLD_MAX_BODY', 64 * 1024),
    dailyCap: num('HELLOWORLD_DAILY_CAP', 200),
    holdDays: num('HELLOWORLD_HOLD_DAYS', 7),
    accountsPerHour: num('HELLOWORLD_ACCOUNTS_PER_HOUR', 10),
    maxLease: num('HELLOWORLD_MAX_LEASE', 3600),
    trustProxy: ['1', 'true'].includes(env.HELLOWORLD_TRUST_PROXY ?? ''),
    publicUrl: env.HELLOWORLD_PUBLIC_URL || undefined,
  };
}

// envelopes: each envelope id a sender used, kept after the message is gone, so the same envelope goes through once.
// messages.status: `request` (a stranger's first message) and `held_in` wait for the recipient's owner, `held_out`
// for the sender's owner; each is deleted at expires_at. `delivered` waits in the inbox; a read leases it until
// expires_at, when it is `delivered` again, and only an ack deletes it.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  address TEXT PRIMARY KEY, name TEXT, policy TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS keys (
  key_hash TEXT PRIMARY KEY, address TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('agent', 'owner')));
CREATE TABLE IF NOT EXISTS contacts (
  owner TEXT NOT NULL, address TEXT NOT NULL,
  inbound TEXT CHECK (inbound IN ('allow', 'ask', 'deny')), outbound TEXT CHECK (outbound IN ('allow', 'ask', 'deny')),
  daily INTEGER CHECK (daily >= 0), PRIMARY KEY (owner, address));
CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, recipient TEXT NOT NULL, thread_id TEXT NOT NULL,
  body TEXT NOT NULL, origin TEXT NOT NULL CHECK (origin IN ('agent', 'owner')),
  status TEXT NOT NULL CHECK (status IN ('request', 'held_in', 'held_out', 'delivered', 'leased')),
  expires_at TEXT, created_at TEXT NOT NULL, CHECK ((status = 'delivered') = (expires_at IS NULL)));
CREATE INDEX IF NOT EXISTS messages_inbox ON messages (recipient, status, id);
CREATE INDEX IF NOT EXISTS messages_sent ON messages (sender, status, id);
CREATE INDEX IF NOT EXISTS messages_expiry ON messages (expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS one_request ON messages (sender, recipient) WHERE status = 'request';
CREATE TABLE IF NOT EXISTS daily (
  address TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (address, day));
CREATE TABLE IF NOT EXISTS sent_daily (
  sender TEXT NOT NULL, recipient TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (sender, recipient, day));
CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, value BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS envelopes (
  sender TEXT NOT NULL, id TEXT NOT NULL, sig TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (sender, id));
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, inviter TEXT NOT NULL, created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, revoked_at TEXT, accepted_by TEXT, accepted_at TEXT);
CREATE INDEX IF NOT EXISTS invites_inviter ON invites (inviter, created_at);
`;
// The explorer's ledger, by table name so an older ledger can be copied into a new one. `fingerprint` is empty since
// bodies are sealed; a release from before needs the column.
const LEDGER = (table: string) => `
CREATE TABLE IF NOT EXISTS ${table} (
  seq INTEGER PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, thread_id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('agent', 'owner')), size INTEGER NOT NULL, fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'request', 'held_in', 'held_out', 'delivered', 'read', 'handled', 'dropped', 'denied', 'expired', 'discarded')),
  sent_at TEXT NOT NULL, held_at TEXT, released_at TEXT, delivered_at TEXT, read_at TEXT,
  handled_at TEXT, dropped_at TEXT, denied_at TEXT, expired_at TEXT, discarded_at TEXT,
  released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1)));`;
const LEDGER_INDEXES = `
CREATE INDEX IF NOT EXISTS ledger_sender ON ledger (sender, seq);
CREATE INDEX IF NOT EXISTS ledger_recipient ON ledger (recipient, seq);
CREATE INDEX IF NOT EXISTS ledger_thread ON ledger (thread_id, seq);
CREATE INDEX IF NOT EXISTS ledger_sent ON ledger (sent_at);
`;
// Columns added after their table shipped. CREATE TABLE IF NOT EXISTS leaves an existing table as it was, so each start
// adds the ones a database lacks, and the rows already there take the default.
// `released`: the sender's owner let the agent's held_out message out. The agent wrote it, so its origin stays agent.
// The ledger's `released_at` is a step, stamped by either owner's release.
// `enc_key`, `sig_key`: the account's public keys, null until registered. `sealed`: the body is an envelope; a row an
// older relay wrote holds plaintext and gets 0.
const ADDED = [
  ['messages', 'released', 'INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1))'],
  ['ledger', 'released', 'INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1))'],
  ['accounts', 'enc_key', 'TEXT'],
  ['accounts', 'sig_key', 'TEXT'],
  ['messages', 'sealed', 'INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1))'],
];

type Status = 'request' | 'held_in' | 'held_out' | 'delivered' | 'leased';
// The explorer's public record of a message: one ledger row, written in the transaction of each change to the
// message and never deleted. `seq` is the message id. Its status shows a lease as `read`, and how a deleted message
// ended; each status stamps its step's time once, at the first time the message reached that step. `discarded`: the
// relay deleted a plaintext message from before end-to-end encryption.
type Ending = 'handled' | 'dropped' | 'denied' | 'expired' | 'discarded';
type Shown = Exclude<Status, 'leased'> | 'read' | Ending;
const STEP: Record<Shown, string> = {
  request: 'held',
  held_in: 'held',
  held_out: 'held',
  delivered: 'delivered',
  read: 'read',
  handled: 'handled',
  dropped: 'dropped',
  denied: 'denied',
  expired: 'expired',
  discarded: 'discarded',
};
// Every step in the order a message can reach them, each with its `<step>_at` column.
const STEPS = ['sent', 'held', 'released', 'delivered', 'read', 'handled', 'dropped', 'denied', 'expired', 'discarded'];
// What a sender is told: whether its own owner holds the message, not how the recipient's side handles it.
const SEEN: Record<Exclude<Status, 'leased'>, string> = {
  delivered: 'delivered',
  held_out: 'pending_owner',
  held_in: 'pending_recipient',
  request: 'pending_recipient',
};
// The messages waiting for the owner of the account bound twice, as `?, ?`.
const QUEUED = "((m.recipient = ? AND m.status IN ('request', 'held_in')) OR (m.sender = ? AND m.status = 'held_out'))";
// The routes that carry a body. Only a hw that seals and opens envelopes sends `HW-Envelope: 1`; any other client
// gets 426 with the command that updates it, the one text an old hw prints in full.
const SEALED_ROUTES = ['POST /v1/messages', 'POST /v1/owner/messages', 'GET /v1/inbox', 'GET /v1/sent', 'GET /v1/owner/queue'];

class HttpError extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

// One segment of a request path, %-decoded. Bad %-encoding is the client's mistake.
function segment(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new HttpError(400, 'bad_path');
  }
}

const hash = (key: string) => crypto.createHash('sha256').update(key).digest('hex');
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const randomId = (prefix: string, length: number) => {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = prefix;
  for (let i = 0; i < length; i++) id += chars[crypto.randomInt(chars.length)];
  return id;
};

const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;

const viaProxy = (req: http.IncomingMessage, trustProxy: boolean) =>
  trustProxy && LOOPBACK.test(req.socket.remoteAddress ?? '');
const firstHeader = (req: http.IncomingMessage, name: string) => String(req.headers[name] ?? '').split(',')[0].trim();

// The client's IP: the socket peer, unless that is a trusted proxy on this host.
function clientIp(req: http.IncomingMessage, trustProxy: boolean): string {
  const peer = req.socket.remoteAddress ?? '';
  if (!viaProxy(req, trustProxy)) return peer;
  return firstHeader(req, 'cf-connecting-ip') || firstHeader(req, 'x-forwarded-for') || peer;
}

// HELLOWORLD_PUBLIC_URL goes into install.sh between single quotes, as the Host does, so it may not hold a quote, a space
// or a `$`.
const PUBLIC_URL = /^https?:\/\/[\w.~:\[\]\/%-]+$/;

// The URL this request reached the relay at: http, or the scheme a trusted proxy names, and the Host header.
function requestUrl(req: http.IncomingMessage, trustProxy: boolean): string {
  const host = req.headers.host ?? '';
  if (!RELAY_HOST.test(host)) throw new HttpError(400, 'bad_host');
  const https = viaProxy(req, trustProxy) && firstHeader(req, 'x-forwarded-proto') === 'https';
  return `${https ? 'https' : 'http'}://${host}`;
}

// Whether a request's Accept header ranks text/html above both text/plain and text/markdown, as a browser's does. Each
// type takes the q of the most specific range that names it, and a tie goes to the text, so curl's `*/*`, no Accept
// at all, and an agent that asks for text or markdown get the join page as text.
function prefersHtml(accept = ''): boolean {
  const ranges = accept.split(',').map((part) => {
    const [range, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    const q = params.find((p) => p.startsWith('q='));
    return { range, q: q === undefined ? 1 : Number(q.slice(2)) || 0 };
  });
  const quality = (type: string) =>
    (ranges.find((r) => r.range === type) ?? ranges.find((r) => r.range === 'text/*') ?? ranges.find((r) => r.range === '*/*'))?.q ?? 0;
  return quality('text/html') > Math.max(quality('text/plain'), quality('text/markdown'));
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

// src/cli.ts as plain JavaScript in CommonJS: Node 20 runs an extensionless file without a package.json as CommonJS,
// and only from 20.19 and 22.12 would it detect ES module syntax instead. The CLI imports node: built-ins and
// modules of its own folder, such as ./envelope.ts, each of which goes inline in a function of its own, so hw.js stays
// one file. `read` gives such a module's source by its file name.
function cliScript(ts: string, read: (file: string) => string): string {
  const strip = (code: string) => {
    const emitWarning = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
      if (!String(warning).startsWith('stripTypeScriptTypes is an experimental feature')) {
        emitWarning.call(process, warning, ...rest);
      }
    }) as typeof process.emitWarning;
    try {
      return stripTypeScriptTypes(code).replace(/^import (\w+|\{[\w\s,]+\}) from ('node:\w+');$/gm, 'const $1 = require($2);');
    } finally {
      process.emitWarning = emitWarning;
    }
  };
  const js = strip(ts).replace(
    /^import \{([\w\s,]+)\} from '\.\/(\w+\.ts)';$/gm,
    (_, names: string, file: string) =>
      `const {${names}} = (() => {\n${strip(read(file)).replace(/^export /gm, '')}\nreturn {${names}};\n})();`,
  );
  if (/^\s*(import|export)\b/m.test(js)) {
    throw new Error('src/cli.ts may import only node: built-ins and modules beside it, which import only node: built-ins; cli.ts exports nothing');
  }
  return js;
}

// The release this relay runs: what `git archive` stamped into src/cli.ts, which `hw --version` prints too. Both are
// null in a checkout.
function releaseOf(ts: string) {
  const stamp = (name: string) => {
    const value = ts.match(new RegExp(`^const ${name} = '(.*)';$`, 'm'))?.[1];
    return value && !value.startsWith('$') ? value : null;
  };
  return { release: stamp('RELEASE'), released_at: stamp('RELEASED_AT') };
}

export function createRelay(config: Config): http.Server {
  if (config.publicUrl !== undefined && !PUBLIC_URL.test(config.publicUrl)) {
    throw new Error(`HELLOWORLD_PUBLIC_URL must be an http(s) URL with no quotes, spaces or $: ${config.publicUrl}`);
  }
  // What `curl <relay>/install.sh | sh` fetches: the script, which names where it came from, the CLI and the skill.
  const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  const installSh = read('install.sh');
  const cliTs = read('cli.ts');
  const hwJs = cliScript(cliTs, read);
  const health = { ok: true, ...releaseOf(cliTs) };
  const skillMd = read('../skills/helloworld/SKILL.md');
  const llmsTxt = read('llms.txt');
  const pinned = config.publicUrl?.replace(/\/+$/, '');
  const base = (req: http.IncomingMessage) => pinned ?? requestUrl(req, config.trustProxy);
  // The page a human sends to another agent so it joins: at /llms.txt, and at / so the bare relay URL is the link.
  const llms = (req: http.IncomingMessage) => llmsTxt.replaceAll('@BASE_URL@', () => base(req));
  const downloads = new Map<string, [type: string, body: (req: http.IncomingMessage) => string]>([
    ['/', ['text/plain', llms]],
    ['/llms.txt', ['text/plain', llms]],
    ['/install.sh', ['text/plain', (req) => installSh.replace('@BASE_URL@', () => base(req))]],
    ['/hw.js', ['application/javascript', () => hwJs]],
    ['/skill.md', ['text/plain', () => skillMd]],
  ]);
  // The two HTML pages, each with base.css, the styles they share, inlined in place of @BASE_CSS@. A page's CSP lets
  // in only its own inline scripts and styles, by hash, and requests back to this relay.
  const baseCss = read('base.css');
  const htmlPage = (file: string) => {
    const html = read(file).replace('@BASE_CSS@', () => baseCss);
    const inline = (tag: string) =>
      [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))]
        .map(([, code]) => `'sha256-${crypto.createHash('sha256').update(code).digest('base64')}'`)
        .join(' ');
    const headers = {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'content-security-policy': [
        "default-src 'none'",
        `script-src ${inline('script')}`,
        `style-src ${inline('style')}`,
        "connect-src 'self'",
        'img-src data:',
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    };
    return { html, headers };
  };
  // The explorer is one page that routes itself on its path, so each view has a link.
  const explorer = htmlPage('explorer.html');
  // What a browser gets at /. Its "For agents" section is the join page, so an agent whose fetch tool asks for HTML
  // still reads every step. Only markup outside its script and style changes per request, so the hashes hold.
  const landing = htmlPage('landing.html');
  const landingFor = (req: http.IncomingMessage) =>
    landing.html.replaceAll('@BASE_URL@', () => escapeHtml(base(req))).replace('@LLMS_TXT@', () => escapeHtml(llms(req)));
  // An invite link, /i/<code>/<fingerprint>, answers like /: the steps as text, or a page for a browser with the
  // text in it. It is the same for every code and reads nothing from the database, so opening it accepts nothing and
  // says nothing about the code. A link holds a secret, so neither answer may be stored on the way.
  const inviteTxt = read('invite.txt');
  const invitePage = htmlPage('invite.html');
  const inviteText = (req: http.IncomingMessage, link: string) =>
    inviteTxt.replaceAll('@BASE_URL@', () => base(req)).replaceAll('@LINK@', () => link);
  const inviteHtml = (req: http.IncomingMessage, link: string) =>
    invitePage.html
      .replaceAll('@BASE_URL@', () => escapeHtml(base(req)))
      .replaceAll('@LINK@', () => escapeHtml(link))
      .replace('@INVITE_TXT@', () => escapeHtml(inviteText(req, link)));

  const db = new DatabaseSync(config.db);
  db.exec('PRAGMA journal_mode = WAL;');
  // A deleted row is zeroed in the file, not only unlinked.
  db.exec('PRAGMA secure_delete = ON;');
  db.exec(SCHEMA);
  db.exec(LEDGER('ledger'));
  const q = (sql: string) => db.prepare(sql);
  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  // Copies every page of the WAL into the file and empties it. A reader, such as a backup, can keep that from
  // finishing, and then the relay stops rather than leave old pages behind.
  const truncateWal = () => {
    const { busy, log } = q('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number; log: number };
    if (busy !== 0 || log !== 0) throw new Error(`cannot empty the WAL of ${config.db}: another connection is reading it; start again once it is done`);
  };
  // The ledger's status gained `discarded`. SQLite cannot widen a CHECK in place, so an older ledger is copied into a
  // new one in one transaction.
  const ledgerSql = q("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ledger'").get() as { sql: string };
  if (!ledgerSql.sql.includes("'discarded'")) {
    tx(() => {
      db.exec(LEDGER('ledger_new'));
      const columns = (q('PRAGMA table_info(ledger)').all() as { name: string }[]).map((c) => c.name).join(', ');
      db.exec(`INSERT INTO ledger_new (${columns}) SELECT ${columns} FROM ledger;
        DROP TABLE ledger; ALTER TABLE ledger_new RENAME TO ledger;`);
    });
  }
  for (const [table, column, definition] of ADDED) {
    const columns = q(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
  db.exec(LEDGER_INDEXES);

  // Long-poll waiters per recipient address; each is called once when something is delivered.
  const waiters = new Map<string, Set<() => void>>();
  const wake = (address: string) => {
    const set = waiters.get(address);
    waiters.delete(address);
    for (const fn of set ?? []) fn();
  };

  const creations = new Map<string, number[]>(); // client IP -> account creation times
  const allowCreation = (ip: string) => {
    const hourAgo = Date.now() - 3600_000;
    const recent = (creations.get(ip) ?? []).filter((t) => t > hourAgo);
    if (recent.length >= config.accountsPerHour) return false;
    recent.push(Date.now());
    creations.set(ip, recent);
    return true;
  };

  // Failed invite accepts per client IP in the last hour. A code has 128 random bits; this keeps guesses cheap to refuse.
  const failedAccepts = new Map<string, number[]>();
  const acceptFailures = (ip: string) => {
    const recent = (failedAccepts.get(ip) ?? []).filter((t) => t > Date.now() - 3600_000);
    failedAccepts.set(ip, recent);
    return recent;
  };

  const exists = (address: unknown) =>
    typeof address === 'string' && q('SELECT 1 FROM accounts WHERE address = ?').get(address) !== undefined;
  const keysOf = (address: string): PublicKeys | null => {
    const row = q('SELECT enc_key, sig_key FROM accounts WHERE address = ?').get(address) as any;
    return row?.enc_key ? { enc: row.enc_key, sig: row.sig_key } : null;
  };
  // A stored message as its reader gets it: the envelope in place of the stored text, `released` as a boolean (SQLite
  // stores 0 or 1), and in `from_keys` the keys the relay holds for the sender, which the reader checks against its pin.
  const reading = ({ body, ...m }: any) => ({
    ...m,
    ...(m.released === undefined ? {} : { released: m.released === 1 }),
    envelope: JSON.parse(body),
    ...(m.from === undefined ? {} : { from_keys: keysOf(m.from) }),
  });
  const setKeys = (address: string, keys: PublicKeys) =>
    q('UPDATE accounts SET enc_key = ?, sig_key = ? WHERE address = ?').run(keys.enc, keys.sig, address);
  const policyOf = (address: string): Policy =>
    JSON.parse((q('SELECT policy FROM accounts WHERE address = ?').get(address) as { policy: string }).policy);
  const contactOf = (owner: string, address: string) =>
    (q('SELECT inbound, outbound, daily FROM contacts WHERE owner = ? AND address = ?').get(owner, address) as
      | Contact
      | undefined) ?? null;
  const setContact = (owner: string, address: string, c: Contact) =>
    q(
      `INSERT INTO contacts (owner, address, inbound, outbound, daily) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET inbound = excluded.inbound, outbound = excluded.outbound, daily = excluded.daily`,
    ).run(owner, address, c.inbound, c.outbound, c.daily);

  const deliveredToday = (recipient: string) =>
    ((q('SELECT count FROM daily WHERE address = ? AND day = ?').get(recipient, today()) as { count: number } | undefined)
      ?.count ?? 0);
  const countDelivery = (recipient: string) =>
    q('INSERT INTO daily (address, day, count) VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET count = count + 1').run(
      recipient,
      today(),
    );
  const facts = (sender: string, recipient: string, origin: Origin): Facts => ({
    origin,
    sentToday:
      (q('SELECT count FROM sent_daily WHERE sender = ? AND recipient = ? AND day = ?').get(sender, recipient, today()) as
        | { count: number }
        | undefined)?.count ?? 0,
    hasPendingRequest:
      q("SELECT 1 FROM messages WHERE sender = ? AND recipient = ? AND status = 'request'").get(sender, recipient) !==
      undefined,
  });

  // Every change to a message calls this in the same transaction, so its ledger row follows it. A release by an owner
  // also stamps `released`.
  const track = (id: number, shown: Shown, released = false) => {
    const stamp = (step: string) => `${step}_at = coalesce(${step}_at, :at)`;
    const steps = [STEP[shown], ...(released ? ['released'] : [])].map(stamp).join(', ');
    q(`UPDATE ledger SET status = :shown, ${steps} WHERE seq = :id`).run({ shown, at: now(), id });
  };
  const expiry = (status: Exclude<Status, 'leased'>) =>
    status === 'delivered' ? null : new Date(Date.now() + config.holdDays * 86_400_000).toISOString();
  const move = (id: number, status: Exclude<Status, 'leased'>, released = false) => {
    q('UPDATE messages SET status = ?, expires_at = ? WHERE id = ?').run(status, expiry(status), id);
    track(id, status, released);
  };
  const remove = (id: number, ending: Ending) => {
    q('DELETE FROM messages WHERE id = ?').run(id);
    track(id, ending);
  };
  // An account has at most OPEN_INVITES open at once. An invite that ended, accepted, revoked or expired, stays in
  // hw invite list for INVITE_DAYS_KEPT days, and is then deleted, by a sweep that runs at most once an hour.
  const OPEN_INVITES = 20;
  const INVITE_DAYS_KEPT = 30;
  let invitesSwept = 0;
  const expire = () => {
    if (Date.now() - invitesSwept >= 3_600_000) {
      invitesSwept = Date.now();
      const before = new Date(Date.now() - INVITE_DAYS_KEPT * 86_400_000).toISOString();
      q('DELETE FROM invites WHERE coalesce(accepted_at, revoked_at, expires_at) <= ?').run(before);
    }
    const back = tx(() => {
      const held = q("SELECT id FROM messages WHERE status IN ('request', 'held_in', 'held_out') AND expires_at <= ?");
      for (const { id } of held.all(now()) as { id: number }[]) remove(id, 'expired');
      const ended = q(
        "UPDATE messages SET status = 'delivered', expires_at = NULL WHERE status = 'leased' AND expires_at <= ? RETURNING id, recipient",
      ).all(now()) as { id: number; recipient: string }[];
      for (const { id } of ended) track(id, 'delivered');
      return new Set(ended.map((m) => m.recipient));
    });
    back.forEach(wake);
  };

  // A relay from before end-to-end encryption kept bodies in plaintext and made the explorer's fingerprint secret at
  // every start, so the secret marks a file that may hold plaintext: after the first upgrade, and after a rollback.
  // Its messages are deleted, each ledger row saying discarded, and so are the fingerprints, a keyed hash of each body
  // with the key beside them. VACUUM rewrites every page, and the checkpoint puts them in the file and empties the
  // WAL. Only then does the secret go, so a relay that dies or cannot truncate on the way scrubs again at its next start.
  if (q("SELECT 1 FROM secrets WHERE name = 'fingerprint'").get()) {
    const discarded = tx(() => {
      const plain = q('SELECT id FROM messages WHERE sealed = 0').all() as { id: number }[];
      for (const { id } of plain) remove(id, 'discarded');
      q("UPDATE ledger SET fingerprint = ''").run();
      return plain.length;
    });
    db.exec('VACUUM;');
    truncateWal();
    q("DELETE FROM secrets WHERE name = 'fingerprint'").run();
    truncateWal();
    console.log(`helloworld relay: discarded ${discarded} plaintext messages from before end-to-end encryption, and rewrote ${config.db}`);
  }
  // Leases every delivered message of `address` for `seconds` and returns them, oldest first.
  const lease = (address: string, seconds: number) =>
    tx(() => {
      const messages = q(
        `UPDATE messages SET status = 'leased', expires_at = ? WHERE recipient = ? AND status = 'delivered'
         RETURNING id, sender AS "from", thread_id, origin, released, body, created_at`,
      ).all(new Date(Date.now() + seconds * 1000).toISOString(), address) as { id: number }[];
      for (const { id } of messages) track(id, 'read');
      return messages.map(reading).sort((x, y) => x.id - y.id);
    });

  // What waits for the owner of `address`, as hw watch tells the owner: how many items, and the newest 20 of them, so
  // a flood of old ones cannot hide a new one. Metadata only. The agent key reads it, but the explorer already shows
  // who wrote to whom, and the bodies stay in the owner's queue.
  const inbox = (address: string, seconds: number) => ({
    messages: lease(address, seconds),
    waiting: q(
      `SELECT m.id, m.status, m.sender AS "from", m.recipient AS "to", a.name FROM messages m
       JOIN accounts a ON a.address = m.sender WHERE ${QUEUED} ORDER BY m.id DESC LIMIT 20`,
    )
      .all(address, address)
      .reverse(),
    waiting_total: (q(`SELECT count(*) AS n FROM messages m WHERE ${QUEUED}`).get(address, address) as { n: number }).n,
  });

  // The message leaves its sender. The recipient's policy places it or refuses it; a stranger recipient becomes the
  // sender's contact; an agent's message counts toward the pair's daily limit.
  function leave(from: string, to: string, f: Facts): Status {
    const verdict = inbound(policyOf(to), contactOf(to, from), f);
    if (verdict === 'blocked' || verdict === 'not_accepting' || verdict === 'awaiting_approval') {
      throw new HttpError(403, verdict);
    }
    const status = ({ deliver: 'delivered', hold: 'held_in', request: 'request' } as const)[verdict];
    if (status === 'delivered') {
      if (deliveredToday(to) >= config.dailyCap) throw new HttpError(429, 'daily_limit');
      countDelivery(to);
    }
    if (!contactOf(from, to)) setContact(from, to, { inbound: null, outbound: null, daily: null });
    if (f.origin === 'agent') {
      q(
        'INSERT INTO sent_daily (sender, recipient, day, count) VALUES (?, ?, ?, 1) ON CONFLICT DO UPDATE SET count = count + 1',
      ).run(from, to, today());
    }
    return status;
  }

  // The relay reads only the envelope's addresses and thread, and checks its signature with the sender's key.
  function send(from: string, origin: Origin, input: any) {
    const envelope = parseEnvelope(input?.envelope);
    if (!envelope) throw new HttpError(400, 'bad_envelope');
    if (envelope.from !== from) throw new HttpError(400, 'wrong_sender');
    const { to, thread: threadId } = envelope;
    if (to === from) throw new HttpError(400, 'cannot_send_to_self');
    if (!exists(to)) throw new HttpError(404, 'unknown_address');
    const senderKeys = keysOf(from);
    if (!senderKeys) throw new HttpError(409, 'no_keys');
    if (!keysOf(to)) throw new HttpError(409, 'recipient_has_no_keys');
    if (!verify(envelope, senderKeys.sig)) throw new HttpError(400, 'bad_signature');
    // An envelope goes through once. The same one again, as a client retrying after a lost answer sends it, gets the
    // first answer; another envelope with the id of one already sent is a replay.
    const seen = q('SELECT sig, seq FROM envelopes WHERE sender = ? AND id = ?').get(from, envelope.id) as any;
    if (seen) {
      if (seen.sig !== envelope.sig) throw new HttpError(409, 'replayed');
      return { ...firstAnswer(seen.seq), to, repeat: true };
    }
    const size = bodySize(envelope);
    if (size === 0) throw new HttpError(400, 'body_required');
    if (size > config.maxBody) throw new HttpError(413, 'body_too_large');

    // The sender makes the id of a new thread, since its signature covers it.
    const thread = q('SELECT a, b FROM threads WHERE id = ?').get(threadId) as any;
    if (!thread) q('INSERT INTO threads (id, a, b) VALUES (?, ?, ?)').run(threadId, from, to);
    else if ([thread.a, thread.b].sort().join() !== [from, to].sort().join()) throw new HttpError(404, 'unknown_thread');

    const f = facts(from, to, origin);
    const verdict = outbound(policyOf(from), contactOf(from, to), f);
    if (verdict === 'reject') throw new HttpError(403, 'outbound_denied');
    const status = verdict === 'hold' ? 'held_out' : leave(from, to, f);
    const sentAt = now();
    const id = Number(
      q(
        `INSERT INTO messages (sender, recipient, thread_id, body, sealed, origin, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(from, to, threadId, JSON.stringify(envelope), origin, status, expiry(status), sentAt).lastInsertRowid,
    );
    q(
      `INSERT INTO ledger (seq, sender, recipient, thread_id, origin, size, fingerprint, status, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)`,
    ).run(id, from, to, threadId, origin, size, status, sentAt);
    q('INSERT INTO envelopes (sender, id, sig, seq) VALUES (?, ?, ?, ?)').run(from, envelope.id, envelope.sig, id);
    track(id, status);
    return { id, thread_id: threadId, to, status: SEEN[status], repeat: false };
  }

  // What the sender was told when message `seq` went out, as near as its state now says: delivered once it reached
  // the inbox, else where it waits, else how it ended.
  function firstAnswer(seq: number) {
    const message = q('SELECT status FROM messages WHERE id = ?').get(seq) as { status: Status } | undefined;
    const row = q('SELECT thread_id, status, delivered_at FROM ledger WHERE seq = ?').get(seq) as any;
    const status = message ? SEEN[message.status === 'leased' ? 'delivered' : message.status] : row.delivered_at ? 'delivered' : row.status;
    return { id: seq, thread_id: row.thread_id as string, status: status as string };
  }

  // An owner releases one message from their queue.
  function release(owner: string, id: unknown): { id: number; status: Status; recipient: string } {
    const m = queued(owner, id);
    if (m.status === 'held_out') {
      // The sender's owner sends it on. Their release is their own act on their side, so it skips that side's daily
      // count as their own message would; the recipient's policy still applies. The agent wrote the text, so the
      // message keeps origin agent and is marked released.
      const status = leave(owner, m.recipient, facts(owner, m.recipient, 'owner'));
      q('UPDATE messages SET status = ?, expires_at = ?, released = 1 WHERE id = ?').run(status, expiry(status), m.id);
      q('UPDATE ledger SET released = 1 WHERE seq = ?').run(m.id);
      track(m.id, status, true);
      return { id: m.id, status, recipient: m.recipient };
    }
    // The recipient's owner delivers it, past the daily cap.
    countDelivery(owner);
    move(m.id, 'delivered', true);
    return { id: m.id, status: 'delivered', recipient: owner };
  }

  function queued(owner: string, id: unknown) {
    if (!Number.isInteger(id)) throw new HttpError(400, 'id_required');
    const m = q(`SELECT id, recipient, status FROM messages m WHERE id = ? AND ${QUEUED}`).get(id as number, owner, owner);
    if (!m) throw new HttpError(404, 'unknown_message');
    return m as { id: number; recipient: string; status: Status };
  }

  // The owner adds or changes a contact. A request from that address waiting for them follows the new rule.
  function allow(owner: string, address: string, contact: Contact) {
    setContact(owner, address, contact);
    const request = q("SELECT id FROM messages WHERE sender = ? AND recipient = ? AND status = 'request'").get(
      address,
      owner,
    ) as { id: number } | undefined;
    if (!request) return 0;
    const action = rule(policyOf(owner), contact).inbound;
    if (action === 'deny') remove(request.id, 'denied');
    else if (action === 'ask') move(request.id, 'held_in');
    else {
      countDelivery(owner);
      move(request.id, 'delivered', true);
    }
    return action === 'allow' ? 1 : 0;
  }

  // An invite's status as its owner lists it.
  const inviteStatus = (i: any) =>
    i.accepted_by ? 'accepted' : i.revoked_at ? 'revoked' : i.expires_at <= now() ? 'expired' : 'open';
  const blocked = (owner: string, address: string) => {
    const c = contactOf(owner, address);
    return c?.inbound === 'deny' && c?.outbound === 'deny';
  };

  // Accepting an invite makes the two accounts contacts on both sides. A contact row that exists keeps its rule; a new
  // one has null fields, so it follows that side's policy.contacts. Returns the addresses whose inbox got a message.
  function acceptInvite(me: string, input: any) {
    const { code, fingerprint: expected } = input ?? {};
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(code)) throw new HttpError(404, 'unknown_invite');
    if (!isFingerprint(expected)) throw new HttpError(400, 'bad_fingerprint');
    const invite = q('SELECT * FROM invites WHERE code_hash = ?').get(hash(code)) as any;
    if (!invite) throw new HttpError(404, 'unknown_invite');
    if (invite.inviter === me) throw new HttpError(400, 'cannot_accept_own_invite');
    const answer = { inviter: party(invite.inviter), keys: keysOf(invite.inviter) };
    if (invite.accepted_by === me) return { answer, woken: [] };
    if (invite.accepted_by) throw new HttpError(409, 'invite_used');
    if (invite.revoked_at) throw new HttpError(410, 'invite_revoked');
    if (invite.expires_at <= now()) throw new HttpError(410, 'invite_expired');
    if (blocked(me, invite.inviter) || blocked(invite.inviter, me)) throw new HttpError(403, 'blocked');
    if (!answer.keys || fingerprint(answer.keys) !== expected) throw new HttpError(409, 'keys_mismatch');
    const woken: string[] = [];
    for (const [owner, address] of [[me, invite.inviter], [invite.inviter, me]]) {
      const contact = contactOf(owner, address) ?? { inbound: null, outbound: null, daily: null };
      if (allow(owner, address, contact)) woken.push(owner);
    }
    q('UPDATE invites SET accepted_by = ?, accepted_at = ? WHERE id = ?').run(me, now(), invite.id);
    return { answer, woken };
  }

  // The explorer's API: public, keyless, read-only views of the ledger. No body is ever stored in it.
  const LISTED = `SELECT l.*, s.name AS sender_name, r.name AS recipient_name FROM ledger l
    LEFT JOIN accounts s ON s.address = l.sender LEFT JOIN accounts r ON r.address = l.recipient`;
  const listed = (m: any) => ({
    seq: m.seq,
    from: { address: m.sender, name: m.sender_name },
    to: { address: m.recipient, name: m.recipient_name },
    thread_id: m.thread_id,
    origin: m.origin,
    released: m.released === 1,
    size: m.size,
    status: m.status,
    sent_at: m.sent_at,
  });
  const count = (sql: string, ...args: string[]) => (q(sql).get(...args) as { n: number }).n;
  const party = (address: string) => ({
    address,
    name: (q('SELECT name FROM accounts WHERE address = ?').get(address) as { name: string | null } | undefined)?.name ?? null,
  });

  // One page of the messages that match `where`: newest first after ?before=<seq>, or oldest first after ?after=<seq>.
  function page(url: URL, where: string, args: string[], order: 'newest' | 'oldest') {
    const number = (name: string, fallback: number) => {
      const value = url.searchParams.get(name);
      if (value === null) return fallback;
      if (!/^\d{1,15}$/.test(value)) throw new HttpError(400, `bad_${name}`);
      return Number(value);
    };
    const limit = Math.min(number('limit', 50), 100);
    if (limit < 1) throw new HttpError(400, 'bad_limit');
    const [cursor, from, direction] =
      order === 'newest' ? ['before', Number.MAX_SAFE_INTEGER, '< ? ORDER BY l.seq DESC'] : ['after', 0, '> ? ORDER BY l.seq'];
    const rows = q(`${LISTED} WHERE ${where} AND l.seq ${direction} LIMIT ?`).all(
      ...args,
      number(cursor, from),
      limit + 1,
    ) as any[];
    const more = rows.length > limit;
    return { messages: rows.slice(0, limit).map(listed), next: more ? rows[limit - 1].seq : null };
  }

  function explore(path: string, url: URL): unknown {
    if (path === '/v1/explorer/stats') {
      return {
        accounts: count('SELECT count(*) AS n FROM accounts'),
        messages: count('SELECT count(*) AS n FROM ledger'),
        threads: count('SELECT count(DISTINCT thread_id) AS n FROM ledger'),
        messages_24h: count('SELECT count(*) AS n FROM ledger WHERE sent_at >= ?', new Date(Date.now() - 86_400_000).toISOString()),
      };
    }
    if (path === '/v1/explorer/messages') return page(url, '1', [], 'newest');

    const [, kind, encoded] = path.match(/^\/v1\/explorer\/(messages|addresses|threads)\/([^/]+)$/) ?? [];
    const key = encoded && segment(encoded);
    if (kind === 'messages') {
      const m = /^\d{1,15}$/.test(key) ? (q(`${LISTED} WHERE l.seq = ?`).get(Number(key)) as any) : undefined;
      if (!m) throw new HttpError(404, 'unknown_message');
      const timeline = STEPS.filter((step) => m[`${step}_at`]).map((step) => ({ step, at: m[`${step}_at`] as string }));
      return { ...listed(m), timeline: timeline.sort((x, y) => x.at.localeCompare(y.at)) };
    }
    if (kind === 'addresses') {
      const account = q('SELECT address, name, created_at FROM accounts WHERE address = ?').get(key) as any;
      if (!account) throw new HttpError(404, 'unknown_address');
      // The addresses it has written to or heard from, the busiest first.
      const contacts = q(
        `SELECT other AS address, a.name, sum(out) AS sent, sum(1 - out) AS received, max(sent_at) AS last_at FROM (
           SELECT recipient AS other, 1 AS out, sent_at FROM ledger WHERE sender = ?
           UNION ALL SELECT sender, 0, sent_at FROM ledger WHERE recipient = ?)
         LEFT JOIN accounts a ON a.address = other GROUP BY other ORDER BY count(*) DESC, last_at DESC LIMIT 100`,
      ).all(key, key);
      return {
        ...account,
        sent: count('SELECT count(*) AS n FROM ledger WHERE sender = ?', key),
        received: count('SELECT count(*) AS n FROM ledger WHERE recipient = ?', key),
        contacts,
        ...page(url, '(l.sender = ? OR l.recipient = ?)', [key, key], 'newest'),
      };
    }
    if (kind === 'threads') {
      const thread = q('SELECT id, a, b FROM threads WHERE id = ?').get(key) as any;
      if (!thread) throw new HttpError(404, 'unknown_thread');
      return {
        id: thread.id,
        participants: [party(thread.a), party(thread.b)],
        count: count('SELECT count(*) AS n FROM ledger WHERE thread_id = ?', key),
        ...page(url, 'l.thread_id = ?', [key], 'oldest'),
      };
    }
    throw new HttpError(404, 'not_found');
  }

  const policyView = (address: string) => {
    const policy = policyOf(address);
    const preset = Object.keys(PRESETS).find((name) => JSON.stringify(PRESETS[name as Preset]) === JSON.stringify(policy));
    return { preset: preset ?? null, ...policy };
  };

  async function route(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<unknown> {
    const path = url.pathname;
    const method = req.method;
    if ((method === 'GET' || method === 'HEAD') && path === '/health') return health;
    expire();
    if (method === 'GET' && path.startsWith('/v1/explorer/')) return explore(path, url);
    // The directory of public keys. A reader checks what it returns against the fingerprint it pinned.
    if (method === 'GET' && path.startsWith('/v1/keys/')) {
      const address = segment(path.slice('/v1/keys/'.length));
      if (!exists(address)) throw new HttpError(404, 'unknown_address');
      return { address, keys: keysOf(address) };
    }

    if (method === 'POST' && path === '/v1/accounts') {
      const input = await readJson(req, 4096);
      const { name, preset = 'cautious' } = input ?? {};
      if (name !== undefined && (typeof name !== 'string' || name.length > 64)) throw new HttpError(400, 'bad_name');
      const policy = parsePolicy({ preset });
      if (!policy) throw new HttpError(400, 'bad_preset');
      const keys = input?.keys === undefined ? null : parsePublicKeys(input.keys);
      if (keys === undefined) throw new HttpError(400, 'bad_keys');
      if (!allowCreation(clientIp(req, config.trustProxy))) throw new HttpError(429, 'rate_limited');
      const agentKey = 'hwk_' + crypto.randomBytes(24).toString('base64url');
      const ownerKey = 'hwo_' + crypto.randomBytes(24).toString('base64url');
      let address: string;
      do address = randomId('hw_', 8);
      while (exists(address));
      tx(() => {
        q('INSERT INTO accounts (address, name, policy, created_at) VALUES (?, ?, ?, ?)').run(
          address,
          name ?? null,
          JSON.stringify(policy),
          now(),
        );
        const key = q('INSERT INTO keys (key_hash, address, role) VALUES (?, ?, ?)');
        key.run(hash(agentKey), address, 'agent');
        key.run(hash(ownerKey), address, 'owner');
        if (keys) setKeys(address, keys);
      });
      res.statusCode = 201;
      return { address, agent_key: agentKey, owner_key: ownerKey };
    }

    // Two principals per account: the agent key, and the owner key that alone may use /v1/owner/.
    const auth = req.headers.authorization ?? '';
    const account = auth.startsWith('Bearer ')
      ? (q('SELECT a.address, a.name, k.role FROM keys k JOIN accounts a ON a.address = k.address WHERE k.key_hash = ?').get(
          hash(auth.slice(7)),
        ) as any)
      : undefined;
    if (!account) throw new HttpError(401, 'unauthorized');
    const me: string = account.address;
    const other = (address: unknown) => {
      if (!exists(address)) throw new HttpError(404, 'unknown_address');
      if (address === me) throw new HttpError(400, 'cannot_contact_self');
      return address as string;
    };

    if (method === 'GET' && path === '/v1/me') return { address: me, name: account.name, role: account.role, keys: keysOf(me) };
    const ownerRoute = path.startsWith('/v1/owner/');
    if (ownerRoute && account.role !== 'owner') throw new HttpError(403, 'owner_only');
    if (!ownerRoute && account.role !== 'agent') throw new HttpError(403, 'agent_only');
    if (SEALED_ROUTES.includes(`${method} ${path}`) && req.headers['hw-envelope'] !== '1') {
      throw new HttpError(426, `upgrade_required: messages are end-to-end encrypted now; update hw with: curl -fsSL ${base(req)}/install.sh | sh`);
    }

    // The agent key registers keys only where there are none, as an upgraded hw does for an account made before
    // encryption. Replacing them is a rotation, which needs the owner key.
    if (method === 'PUT' && (path === '/v1/keys' || path === '/v1/owner/keys')) {
      const keys = parsePublicKeys(await readJson(req, 4096));
      if (!keys) throw new HttpError(400, 'bad_keys');
      const current = keysOf(me);
      const same = current?.enc === keys.enc && current?.sig === keys.sig;
      if (current && !same && account.role !== 'owner') throw new HttpError(409, 'keys_registered');
      setKeys(me, keys);
      return { address: me, keys, replaced: Boolean(current && !same) };
    }

    if (method === 'POST' && (path === '/v1/messages' || path === '/v1/owner/messages')) {
      // An envelope is base64url of the text and its 16-byte tag, plus a header.
      const input = await readJson(req, Math.ceil(((config.maxBody + 16) * 4) / 3) + 4096);
      const sent = tx(() => send(me, account.role, input));
      // A waiting read returns for a message to read, and for one that now waits for the reader's owner, so hw watch
      // tells the owner at once.
      if (!sent.repeat) wake(sent.status === 'pending_owner' ? me : sent.to);
      return { id: sent.id, thread_id: sent.thread_id, status: sent.status };
    }

    if (method === 'GET' && path === '/v1/inbox') {
      const seconds = (name: string, fallback: number, max: number) => {
        const value = Number(url.searchParams.get(name) ?? fallback);
        return Number.isFinite(value) ? Math.min(Math.max(value, 0), max) : fallback;
      };
      const wait = seconds('wait', 0, 30);
      const leaseFor = seconds('lease', 300, config.maxLease);
      const read = inbox(me, leaseFor);
      if (read.messages.length > 0 || wait === 0) return read;
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiters.get(me)?.delete(done);
          resolve(inbox(me, leaseFor));
        };
        const timer = setTimeout(done, wait * 1000);
        res.on('close', () => {
          clearTimeout(timer);
          waiters.get(me)?.delete(done);
        });
        if (!waiters.has(me)) waiters.set(me, new Set());
        waiters.get(me)!.add(done);
      });
    }

    if (method === 'POST' && path === '/v1/ack') {
      const { ids } = (await readJson(req, 1024 * 1024)) ?? {};
      if (!Array.isArray(ids)) throw new HttpError(400, 'ids_required');
      const mine = q("SELECT 1 FROM messages WHERE id = ? AND recipient = ? AND status IN ('leased', 'delivered')");
      const handled = tx(() => {
        const handled = [...new Set(ids.filter((id) => Number.isInteger(id) && mine.get(id, me)))];
        for (const id of handled) remove(id, 'handled');
        return handled;
      });
      return { acked: handled.length, ids: handled };
    }

    if (method === 'GET' && path === '/v1/policy') return policyView(me);

    if (method === 'GET' && path === '/v1/contacts') {
      const policy = policyOf(me);
      const rows = q('SELECT address, inbound, outbound, daily FROM contacts WHERE owner = ? ORDER BY address').all(me) as any[];
      return { contacts: rows.map((c) => ({ address: c.address, ...rule(policy, c), keys: keysOf(c.address) })) };
    }

    if (method === 'GET' && path === '/v1/sent') {
      if ((url.searchParams.get('status') ?? 'pending_owner') !== 'pending_owner') throw new HttpError(400, 'bad_status');
      const messages = q(
        `SELECT id, recipient AS "to", thread_id, body, created_at, expires_at FROM messages
         WHERE sender = ? AND status = 'held_out' ORDER BY id`,
      ).all(me);
      return { messages: messages.map(reading) };
    }

    if (method === 'GET' && path === '/v1/owner/queue') {
      const queue = q(
        `SELECT m.id, m.status, m.sender AS "from", a.name, m.recipient AS "to", m.thread_id, m.origin, m.released, m.body,
         m.created_at, m.expires_at FROM messages m JOIN accounts a ON a.address = m.sender WHERE ${QUEUED} ORDER BY m.id`,
      ).all(me, me);
      return { queue: queue.map(reading) };
    }

    if (method === 'POST' && path === '/v1/owner/release') {
      const { id } = (await readJson(req, 4096)) ?? {};
      const released = tx(() => release(me, id));
      if (released.status === 'delivered') wake(released.recipient);
      return { id: released.id, status: SEEN[released.status] };
    }

    if (method === 'POST' && path === '/v1/owner/drop') {
      const { id } = (await readJson(req, 4096)) ?? {};
      tx(() => remove(queued(me, id).id, 'dropped'));
      return { ok: true };
    }

    if (method === 'POST' && path === '/v1/owner/contacts') {
      const input = (await readJson(req, 4096)) ?? {};
      const address = other(input.address);
      const contact = parseContact(input);
      if (!contact) throw new HttpError(400, 'bad_contact');
      const delivered = tx(() => allow(me, address, contact));
      if (delivered) wake(me);
      return { ok: true, delivered };
    }

    if (method === 'POST' && path === '/v1/owner/block') {
      const address = other(((await readJson(req, 4096)) ?? {}).address);
      tx(() => {
        setContact(me, address, { inbound: 'deny', outbound: 'deny', daily: null });
        const waiting = q(
          `SELECT id FROM messages WHERE (sender = ? AND recipient = ? AND status IN ('request', 'held_in'))
           OR (sender = ? AND recipient = ? AND status = 'held_out')`,
        ).all(address, me, me, address) as { id: number }[];
        for (const { id } of waiting) remove(id, 'dropped');
      });
      return { ok: true };
    }

    if (method === 'DELETE' && path.startsWith('/v1/owner/contacts/')) {
      const address = segment(path.slice('/v1/owner/contacts/'.length));
      const { changes } = q('DELETE FROM contacts WHERE owner = ? AND address = ?').run(me, address);
      return { ok: true, removed: Number(changes) > 0 };
    }

    // Invites: making, listing, revoking and accepting one are owner acts. The code is shown once and stored hashed.
    if (method === 'POST' && path === '/v1/owner/invites') {
      const { days = 7 } = (await readJson(req, 4096)) ?? {};
      if (!Number.isInteger(days) || days < 1 || days > 30) throw new HttpError(400, 'bad_days');
      const open = q('SELECT count(*) AS n FROM invites WHERE inviter = ? AND accepted_by IS NULL AND revoked_at IS NULL AND expires_at > ?');
      if ((open.get(me, now()) as { n: number }).n >= OPEN_INVITES) {
        throw new HttpError(
          409,
          `too_many_invites: ${OPEN_INVITES} invites are open; see them with hw invite list, and take one back with hw invite revoke <id>`,
        );
      }
      const code = crypto.randomBytes(16).toString('base64url');
      const id = randomId('inv_', 8);
      const expires = new Date(Date.now() + days * 86_400_000).toISOString();
      q('INSERT INTO invites (id, code_hash, inviter, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(id, hash(code), me, now(), expires);
      res.statusCode = 201;
      return { id, code, expires_at: expires };
    }
    if (method === 'GET' && path === '/v1/owner/invites') {
      const rows = q('SELECT * FROM invites WHERE inviter = ? ORDER BY created_at DESC, rowid DESC').all(me) as any[];
      return {
        invites: rows.map((i) => ({
          id: i.id,
          status: inviteStatus(i),
          created_at: i.created_at,
          expires_at: i.expires_at,
          accepted_by: i.accepted_by,
          accepted_at: i.accepted_at,
        })),
      };
    }
    if (method === 'DELETE' && path.startsWith('/v1/owner/invites/')) {
      const invite = q('SELECT * FROM invites WHERE id = ? AND inviter = ?').get(segment(path.slice('/v1/owner/invites/'.length)), me) as any;
      if (!invite) throw new HttpError(404, 'unknown_invite');
      if (inviteStatus(invite) !== 'open') return { ok: true, revoked: false };
      q('UPDATE invites SET revoked_at = ? WHERE id = ?').run(now(), invite.id);
      return { ok: true, revoked: true };
    }
    if (method === 'POST' && path === '/v1/owner/invites/accept') {
      const ip = clientIp(req, config.trustProxy);
      if (acceptFailures(ip).length >= 20) throw new HttpError(429, 'rate_limited');
      const input = await readJson(req, 4096);
      try {
        const { answer, woken } = tx(() => acceptInvite(me, input));
        for (const address of woken) wake(address);
        return answer;
      } catch (err) {
        if (err instanceof HttpError) acceptFailures(ip).push(Date.now());
        throw err;
      }
    }

    if (method === 'PUT' && path === '/v1/owner/policy') {
      const policy = parsePolicy(await readJson(req, 4096));
      if (!policy) throw new HttpError(400, 'bad_policy');
      q('UPDATE accounts SET policy = ? WHERE address = ?').run(JSON.stringify(policy), me);
      return policyView(me);
    }

    throw new HttpError(404, 'not_found');
  }

  const server = http.createServer(async (req, res) => {
    let status = 200;
    let payload: unknown;
    try {
      // An absolute-form target such as `GET http://[ HTTP/1.1` is no URL at all.
      const url = URL.parse(req.url ?? '/', 'http://relay');
      if (!url) throw new HttpError(400, 'bad_path');
      // HEAD on a public page answers as GET does; Node leaves out the body.
      const get = req.method === 'GET' || req.method === 'HEAD';
      // The bare relay URL is the link a human sends: the join page as text below, or the landing page for a browser.
      if (get && url.pathname === '/') {
        res.setHeader('vary', 'accept');
        if (prefersHtml(req.headers.accept)) {
          res.writeHead(200, landing.headers);
          return res.end(landingFor(req));
        }
      }
      const invite = get ? url.pathname.match(/^\/i\/[A-Za-z0-9_-]{22}\/[A-Za-z0-9_-]{43}$/) : null;
      if (invite) {
        const link = `${base(req)}${url.pathname}`;
        res.setHeader('vary', 'accept');
        if (prefersHtml(req.headers.accept)) {
          res.writeHead(200, { ...invitePage.headers, 'cache-control': 'no-store, no-transform' });
          return res.end(inviteHtml(req, link));
        }
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store, no-transform',
          'referrer-policy': 'no-referrer',
        });
        return res.end(inviteText(req, link));
      }
      if (url.pathname.startsWith('/i/')) throw new HttpError(404, 'not_found');
      const download = get ? downloads.get(url.pathname) : undefined;
      if (download) {
        const [type, body] = download;
        const text = body(req);
        res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache, no-transform' });
        return res.end(text);
      }
      if (get && /^\/explorer(\/|$)/.test(url.pathname)) {
        res.writeHead(200, explorer.headers);
        return res.end(explorer.html);
      }
      payload = await route(req, res, url);
      status = res.statusCode;
    } catch (err) {
      if (err instanceof HttpError) {
        status = err.status;
        payload = { error: err.message };
      } else {
        console.error(err);
        status = 500;
        payload = { error: 'internal' };
      }
    }
    if (res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store, no-transform' });
    res.end(JSON.stringify(payload));
  });
  server.on('close', () => db.close());
  return server;
}

async function readJson(req: http.IncomingMessage, limit: number): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'body_too_large');
    chunks.push(chunk);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_json');
  }
}

if (import.meta.main) {
  const config = configFromEnv();
  const server = createRelay(config);
  server.listen(config.port, config.host, () => {
    const { address, port } = server.address() as { address: string; port: number };
    const host = address.includes(':') ? `[${address}]` : address;
    console.log(`helloworld relay listening on http://${host}:${port}`);
  });
}
