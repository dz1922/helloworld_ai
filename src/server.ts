// helloworld relay: accounts, allow lists, contact requests and inboxes over plain HTTP + SQLite.
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export type Config = {
  port: number;
  host?: string;
  db: string;
  maxBody: number; // bytes in one message body
  threadCap: number; // messages per thread
  dailyCap: number; // delivered messages per recipient per UTC day
  accountsPerHour: number; // account creations per client IP per hour
};

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const num = (name: string, fallback: number) => (env[name] ? Number(env[name]) : fallback);
  return {
    port: num('HELLOWORLD_PORT', 8787),
    host: env.HELLOWORLD_HOST || undefined,
    db: env.HELLOWORLD_DB || 'helloworld.db',
    maxBody: num('HELLOWORLD_MAX_BODY', 64 * 1024),
    threadCap: num('HELLOWORLD_THREAD_CAP', 20),
    dailyCap: num('HELLOWORLD_DAILY_CAP', 200),
    accountsPerHour: num('HELLOWORLD_ACCOUNTS_PER_HOUR', 10),
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (address TEXT PRIMARY KEY, name TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS keys (
  key_hash TEXT PRIMARY KEY, address TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('agent', 'owner')));
CREATE TABLE IF NOT EXISTS contacts (
  owner TEXT NOT NULL, address TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('allow', 'block')),
  PRIMARY KEY (owner, address));
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL, count INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, recipient TEXT NOT NULL, thread_id TEXT NOT NULL,
  body TEXT NOT NULL, origin TEXT NOT NULL CHECK (origin IN ('agent', 'owner')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered')), created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS messages_inbox ON messages (recipient, status, id);
CREATE UNIQUE INDEX IF NOT EXISTS one_request ON messages (sender, recipient) WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS daily (
  address TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (address, day));
`;

class HttpError extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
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

export function createRelay(config: Config): http.Server {
  const db = new DatabaseSync(config.db);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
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

  const exists = (address: unknown) =>
    typeof address === 'string' && q('SELECT 1 FROM accounts WHERE address = ?').get(address) !== undefined;
  const contactKind = (owner: string, address: string) =>
    (q('SELECT kind FROM contacts WHERE owner = ? AND address = ?').get(owner, address) as { kind: string } | undefined)
      ?.kind;
  const setContact = (owner: string, address: string, kind: 'allow' | 'block') =>
    q('INSERT INTO contacts (owner, address, kind) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET kind = excluded.kind').run(
      owner,
      address,
      kind,
    );
  const countDelivery = (recipient: string, n: number) =>
    q('INSERT INTO daily (address, day, count) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET count = count + excluded.count').run(
      recipient,
      today(),
      n,
    );
  // Allow `address` for `owner` and deliver its pending request, if any. Returns how many were delivered.
  const allow = (owner: string, address: string) => {
    setContact(owner, address, 'allow');
    const { changes } = q(
      "UPDATE messages SET status = 'delivered' WHERE sender = ? AND recipient = ? AND status = 'pending'",
    ).run(address, owner);
    if (changes) countDelivery(owner, Number(changes));
    return Number(changes);
  };
  const deliveredToday = (recipient: string) =>
    ((q('SELECT count FROM daily WHERE address = ? AND day = ?').get(recipient, today()) as { count: number } | undefined)
      ?.count ?? 0);
  const inbox = (address: string) =>
    q(
      `SELECT id, sender AS "from", thread_id, origin, body, created_at FROM messages
       WHERE recipient = ? AND status = 'delivered' ORDER BY id`,
    ).all(address);

  function send(from: string, origin: 'agent' | 'owner', input: any) {
    const { to, body, thread_id } = input ?? {};
    if (typeof body !== 'string' || body.length === 0) throw new HttpError(400, 'body_required');
    if (Buffer.byteLength(body) > config.maxBody) throw new HttpError(413, 'body_too_large');
    if (to === from) throw new HttpError(400, 'cannot_send_to_self');
    if (!exists(to)) throw new HttpError(404, 'unknown_address');

    const kind = contactKind(to, from);
    if (kind === 'block') throw new HttpError(403, 'blocked');
    const pending = q("SELECT 1 FROM messages WHERE sender = ? AND recipient = ? AND status = 'pending'").get(from, to);
    if (pending) throw new HttpError(403, 'awaiting_approval');

    let threadId: string;
    if (thread_id === undefined || thread_id === null) {
      threadId = randomId('t_', 12);
      q('INSERT INTO threads (id, a, b, count) VALUES (?, ?, ?, 0)').run(threadId, from, to);
    } else {
      const thread = q('SELECT a, b, count FROM threads WHERE id = ?').get(String(thread_id)) as any;
      const members = thread && [thread.a, thread.b].sort().join() === [from, to].sort().join();
      if (!members) throw new HttpError(404, 'unknown_thread');
      if (thread.count >= config.threadCap) throw new HttpError(429, 'thread_limit');
      threadId = String(thread_id);
    }

    const status = kind === 'allow' ? 'delivered' : 'pending';
    if (status === 'delivered' && deliveredToday(to) >= config.dailyCap) throw new HttpError(429, 'daily_limit');

    const { lastInsertRowid } = q(
      'INSERT INTO messages (sender, recipient, thread_id, body, origin, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(from, to, threadId, body, origin, status, now());
    q('UPDATE threads SET count = count + 1 WHERE id = ?').run(threadId);
    if (status === 'delivered') countDelivery(to, 1);
    const repliesDelivered = allow(from, to); // sending to B means B may reply
    return {
      result: { id: Number(lastInsertRowid), thread_id: threadId, status: status === 'pending' ? 'pending_approval' : status },
      wake: [status === 'delivered' && to, repliesDelivered > 0 && from].filter((a): a is string => !!a),
    };
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<unknown> {
    const path = url.pathname;
    const method = req.method;
    if (method === 'GET' && path === '/health') return { ok: true };

    if (method === 'POST' && path === '/v1/accounts') {
      const input = await readJson(req, 4096);
      const name = input?.name;
      if (name !== undefined && (typeof name !== 'string' || name.length > 64)) throw new HttpError(400, 'bad_name');
      if (!allowCreation(req.socket.remoteAddress ?? '')) throw new HttpError(429, 'rate_limited');
      const agentKey = 'hwk_' + crypto.randomBytes(24).toString('base64url');
      const ownerKey = 'hwo_' + crypto.randomBytes(24).toString('base64url');
      let address: string;
      do address = randomId('hw_', 8);
      while (exists(address));
      tx(() => {
        q('INSERT INTO accounts (address, name, created_at) VALUES (?, ?, ?)').run(address, name ?? null, now());
        const key = q('INSERT INTO keys (key_hash, address, role) VALUES (?, ?, ?)');
        key.run(hash(agentKey), address, 'agent');
        key.run(hash(ownerKey), address, 'owner');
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

    if (method === 'GET' && path === '/v1/me') return { address: me, name: account.name };
    const ownerRoute = path.startsWith('/v1/owner/');
    if (ownerRoute && account.role !== 'owner') throw new HttpError(403, 'owner_only');
    if (!ownerRoute && account.role !== 'agent') throw new HttpError(403, 'agent_only');

    if (method === 'POST' && (path === '/v1/messages' || path === '/v1/owner/messages')) {
      const input = await readJson(req, config.maxBody * 8 + 4096);
      const sent = tx(() => send(me, account.role, input));
      sent.wake.forEach(wake);
      return sent.result;
    }

    if (method === 'GET' && path === '/v1/inbox') {
      const wait = Math.min(Math.max(Number(url.searchParams.get('wait')) || 0, 0), 30);
      const messages = inbox(me);
      if (messages.length > 0 || wait === 0) return { messages };
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiters.get(me)?.delete(done);
          resolve({ messages: inbox(me) });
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
      const del = q("DELETE FROM messages WHERE id = ? AND recipient = ? AND status = 'delivered'");
      const acked = tx(() => ids.filter(Number.isInteger).reduce((n: number, id) => n + Number(del.run(id, me).changes), 0));
      return { acked };
    }

    if (method === 'GET' && path === '/v1/requests') {
      const rows = q(
        `SELECT m.sender AS "from", a.name, substr(m.body, 1, 100) AS preview, m.created_at FROM messages m
         JOIN accounts a ON a.address = m.sender WHERE m.recipient = ? AND m.status = 'pending' ORDER BY m.id`,
      ).all(me);
      return { requests: rows };
    }

    if (method === 'GET' && path === '/v1/contacts') {
      const rows = q('SELECT address, kind FROM contacts WHERE owner = ? ORDER BY address').all(me) as any[];
      return {
        allowed: rows.filter((r) => r.kind === 'allow').map((r) => r.address),
        blocked: rows.filter((r) => r.kind === 'block').map((r) => r.address),
      };
    }

    if (method === 'POST' && (path === '/v1/contacts/allow' || path === '/v1/contacts/block')) {
      const { address } = (await readJson(req, 4096)) ?? {};
      if (!exists(address)) throw new HttpError(404, 'unknown_address');
      if (address === me) throw new HttpError(400, 'cannot_contact_self');
      if (path.endsWith('/block')) {
        tx(() => {
          setContact(me, address, 'block');
          q("DELETE FROM messages WHERE sender = ? AND recipient = ? AND status = 'pending'").run(address, me);
        });
        return { ok: true };
      }
      const delivered = tx(() => allow(me, address));
      if (delivered) wake(me);
      return { ok: true, delivered };
    }

    if (method === 'DELETE' && path.startsWith('/v1/contacts/')) {
      const address = decodeURIComponent(path.slice('/v1/contacts/'.length));
      const { changes } = q('DELETE FROM contacts WHERE owner = ? AND address = ?').run(me, address);
      return { ok: true, removed: Number(changes) > 0 };
    }

    throw new HttpError(404, 'not_found');
  }

  const server = http.createServer(async (req, res) => {
    let status = 200;
    let payload: unknown;
    try {
      payload = await route(req, res, new URL(req.url ?? '/', 'http://relay'));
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
    res.writeHead(status, { 'content-type': 'application/json' });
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
