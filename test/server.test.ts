import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRelay, configFromEnv, type Config } from '../src/server.ts';

type Relay = Awaited<ReturnType<typeof start>>;

async function start(overrides: Partial<Config> = {}) {
  const server = createRelay({ ...configFromEnv({}), db: ':memory:', accountsPerHour: 1000, ...overrides });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, route: string, key?: string, body?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetch(url + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as any };
  };
  const account = async (name?: string) => {
    const { status, data } = await call('POST', '/v1/accounts', undefined, name ? { name } : {});
    assert.equal(status, 201);
    const key: string = data.agent_key;
    const ownerKey: string = data.owner_key;
    return {
      address: data.address as string,
      key,
      ownerKey,
      send: (to: string, body: string, thread_id?: string) => call('POST', '/v1/messages', key, { to, body, thread_id }),
      ownerSend: (to: string, body: string) => call('POST', '/v1/owner/messages', ownerKey, { to, body }),
      inbox: async (wait = 0) => (await call('GET', `/v1/inbox?wait=${wait}`, key)).data.messages as any[],
      ack: (ids: number[]) => call('POST', '/v1/ack', key, { ids }),
      allow: (address: string) => call('POST', '/v1/contacts/allow', key, { address }),
      block: (address: string) => call('POST', '/v1/contacts/block', key, { address }),
      requests: async () => (await call('GET', '/v1/requests', key)).data.requests as any[],
      contacts: async () => (await call('GET', '/v1/contacts', key)).data,
    };
  };
  return { url, call, account, close: () => new Promise((resolve) => server.close(resolve)) };
}

// Two accounts where `a` and `b` already allow each other.
async function pair(relay: Relay) {
  const a = await relay.account('alice');
  const b = await relay.account('bob');
  assert.equal((await a.send(b.address, 'hi')).data.status, 'pending_approval');
  await b.allow(a.address);
  await b.ack((await b.inbox()).map((m) => m.id));
  return { a, b };
}

test('health, account creation and /v1/me', async (t) => {
  const relay = await start();
  t.after(relay.close);
  assert.deepEqual((await relay.call('GET', '/health')).data, { ok: true });
  const a = await relay.account('alice');
  assert.match(a.address, /^hw_[a-z0-9]{8}$/);
  assert.match(a.key, /^hwk_/);
  assert.match(a.ownerKey, /^hwo_/);
  assert.notEqual(a.key.slice(4), a.ownerKey.slice(4));
  assert.deepEqual((await relay.call('GET', '/v1/me', a.key)).data, { address: a.address, name: 'alice' });
  assert.deepEqual((await relay.call('GET', '/v1/me', a.ownerKey)).data, { address: a.address, name: 'alice' });
});

test('keys are stored hashed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const relay = await start({ db: path.join(dir, 'relay.db') });
  const a = await relay.account();
  await relay.close();
  const db = new DatabaseSync(path.join(dir, 'relay.db'));
  const stored = db.prepare('SELECT key_hash FROM keys WHERE address = ?').all(a.address).map((r: any) => r.key_hash);
  db.close();
  assert.equal(stored.length, 2);
  for (const key of [a.key, a.ownerKey]) assert.ok(!stored.some((h) => h.includes(key.slice(4))), 'no key in clear');
});

test('auth is required on every account route', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const routes = [
    ['GET', '/v1/me'],
    ['POST', '/v1/messages'],
    ['GET', '/v1/inbox'],
    ['POST', '/v1/ack'],
    ['GET', '/v1/requests'],
    ['GET', '/v1/contacts'],
    ['POST', '/v1/contacts/allow'],
    ['POST', '/v1/contacts/block'],
    ['DELETE', '/v1/contacts/hw_aaaaaaaa'],
    ['POST', '/v1/owner/messages'],
  ];
  for (const [method, route] of routes) {
    assert.equal((await relay.call(method, route)).status, 401, `${method} ${route} without key`);
    assert.equal((await relay.call(method, route, 'hwk_wrong')).status, 401, `${method} ${route} with bad key`);
  }
});

test('the owner key alone opens owner routes; the agent key alone opens agent routes', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const { a, b } = await pair(relay);
  const byAgent = await relay.call('POST', '/v1/owner/messages', a.key, { to: b.address, body: 'as the owner' });
  assert.deepEqual([byAgent.status, byAgent.data.error], [403, 'owner_only']);
  const agentRoutes = [
    ['POST', '/v1/messages'],
    ['GET', '/v1/inbox'],
    ['POST', '/v1/ack'],
    ['GET', '/v1/contacts'],
  ];
  for (const [method, route] of agentRoutes) {
    const res = await relay.call(method, route, a.ownerKey, method === 'GET' ? undefined : {});
    assert.deepEqual([res.status, res.data.error], [403, 'agent_only'], `${method} ${route} with the owner key`);
  }
  assert.deepEqual(await b.inbox(), []);
});

test('the relay stamps origin from the key that sent, not from the request body', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const { a, b } = await pair(relay);
  await relay.call('POST', '/v1/messages', a.key, { to: b.address, body: 'from the agent', origin: 'owner' });
  assert.equal((await a.ownerSend(b.address, 'from the owner')).data.status, 'delivered');
  const inbox = await b.inbox();
  assert.deepEqual(
    inbox.map((m) => [m.from, m.origin, m.body]),
    [
      [a.address, 'agent', 'from the agent'],
      [a.address, 'owner', 'from the owner'],
    ],
  );
});

test('two accounts exchange messages both ways', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const { a, b } = await pair(relay);
  const sent = await a.send(b.address, 'ping');
  assert.equal(sent.status, 200);
  assert.equal(sent.data.status, 'delivered');
  const [msg] = await b.inbox();
  assert.equal(msg.from, a.address);
  assert.equal(msg.body, 'ping');
  const reply = await b.send(a.address, 'pong', msg.thread_id);
  assert.equal(reply.data.status, 'delivered');
  assert.equal(reply.data.thread_id, msg.thread_id);
  const [back] = await a.inbox();
  assert.deepEqual([back.from, back.body, back.thread_id], [b.address, 'pong', msg.thread_id]);
});

test('unknown sender becomes a contact request; allow delivers it', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const a = await relay.account('alice');
  const b = await relay.account('bob');
  const sent = await a.send(b.address, 'x'.repeat(150));
  assert.equal(sent.data.status, 'pending_approval');
  assert.deepEqual(await b.inbox(), []);
  const [request] = await b.requests();
  assert.equal(request.from, a.address);
  assert.equal(request.name, 'alice');
  assert.equal(request.preview, 'x'.repeat(100));

  assert.deepEqual((await b.allow(a.address)).data, { ok: true, delivered: 1 });
  assert.deepEqual(await b.requests(), []);
  const [msg] = await b.inbox();
  assert.equal(msg.body, 'x'.repeat(150));
  assert.equal((await a.send(b.address, 'now direct')).data.status, 'delivered');
});

test('second message while pending gets 403 awaiting_approval', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const a = await relay.account();
  const b = await relay.account();
  await a.send(b.address, 'first');
  const again = await a.send(b.address, 'second');
  assert.deepEqual([again.status, again.data.error], [403, 'awaiting_approval']);
  assert.equal((await b.requests()).length, 1);
});

test('block drops the request and refuses later messages', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const a = await relay.account();
  const b = await relay.account();
  await a.send(b.address, 'spam');
  await b.block(a.address);
  assert.deepEqual(await b.requests(), []);
  assert.deepEqual(await b.inbox(), []);
  const later = await a.send(b.address, 'more spam');
  assert.deepEqual([later.status, later.data.error], [403, 'blocked']);
  assert.deepEqual(await b.contacts(), { allowed: [], blocked: [a.address] });
  // Forgetting the block turns the sender back into an unknown sender.
  await relay.call('DELETE', `/v1/contacts/${a.address}`, b.key);
  assert.equal((await a.send(b.address, 'hello again')).data.status, 'pending_approval');
});

test('sending to B auto-allows B for the sender', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const a = await relay.account();
  const b = await relay.account();
  await a.send(b.address, 'hi');
  assert.deepEqual((await a.contacts()).allowed, [b.address]);
  assert.equal((await b.send(a.address, 'reply')).data.status, 'delivered');
  assert.equal((await a.inbox())[0].body, 'reply');
});

test('sending to someone with a pending request from them delivers it', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const a = await relay.account();
  const b = await relay.account();
  await a.send(b.address, 'request');
  await b.send(a.address, 'hi first'); // b allows a by sending
  assert.equal((await b.inbox())[0].body, 'request');
});

test('ack deletes only the acknowledged messages', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const { a, b } = await pair(relay);
  await a.send(b.address, 'one');
  await a.send(b.address, 'two');
  const [one, two] = await b.inbox();
  assert.deepEqual([one.body, two.body], ['one', 'two']);
  assert.deepEqual((await a.ack([one.id])).data, { acked: 0 }); // not a's message
  assert.deepEqual((await b.ack([one.id])).data, { acked: 1 });
  assert.deepEqual((await b.inbox()).map((m) => m.body), ['two']);
});

test('long-poll returns when a message arrives', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const { a, b } = await pair(relay);
  const started = Date.now();
  const waiting = b.inbox(10);
  setTimeout(() => a.send(b.address, 'wake up'), 200);
  const messages = await waiting;
  assert.equal(messages[0].body, 'wake up');
  assert.ok(Date.now() - started < 5000);

  const idle = Date.now();
  assert.deepEqual(await b.inbox(1), messages); // unacked message returns at once
  await b.ack([messages[0].id]);
  assert.deepEqual(await b.inbox(1), []);
  assert.ok(Date.now() - idle >= 900);
});

test('long-poll also wakes when a contact request is allowed', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const a = await relay.account();
  const b = await relay.account();
  await a.send(b.address, 'knock');
  const waiting = b.inbox(10);
  setTimeout(() => b.allow(a.address), 200);
  assert.equal((await waiting)[0].body, 'knock');
});

test('thread cap returns 429 thread_limit', async (t) => {
  const relay = await start({ threadCap: 3 });
  t.after(relay.close);
  const { a, b } = await pair(relay);
  const first = await a.send(b.address, '1');
  const thread = first.data.thread_id;
  assert.equal((await b.send(a.address, '2', thread)).status, 200);
  assert.equal((await a.send(b.address, '3', thread)).status, 200);
  const over = await b.send(a.address, '4', thread);
  assert.deepEqual([over.status, over.data.error], [429, 'thread_limit']);
  assert.equal((await a.send(b.address, 'new thread')).status, 200);
});

test('daily cap returns 429 daily_limit', async (t) => {
  const relay = await start({ dailyCap: 3 });
  t.after(relay.close);
  const { a, b } = await pair(relay); // the allowed request counts as one delivery
  assert.equal((await a.send(b.address, '2')).status, 200);
  assert.equal((await a.send(b.address, '3')).status, 200);
  const over = await a.send(b.address, '4');
  assert.deepEqual([over.status, over.data.error], [429, 'daily_limit']);
  assert.equal((await b.send(a.address, 'a still has room')).status, 200);
});

test('a thread only works between its two members', async (t) => {
  const relay = await start();
  t.after(relay.close);
  const { a, b } = await pair(relay);
  const c = await relay.account();
  const { thread_id } = (await a.send(b.address, 'private')).data;
  const res = await c.send(a.address, 'butting in', thread_id);
  assert.deepEqual([res.status, res.data.error], [404, 'unknown_thread']);
});

test('oversized body, bad input and account rate limit', async (t) => {
  const relay = await start({ maxBody: 10, accountsPerHour: 3 });
  t.after(relay.close);
  const { a, b } = await pair(relay);
  assert.deepEqual((await a.send(b.address, '12345678901')).data, { error: 'body_too_large' });
  assert.equal((await a.send(b.address, '1234567890')).status, 200);
  assert.equal((await a.send('hw_nobody00', 'hi')).status, 404);
  assert.equal((await a.send(a.address, 'me')).status, 400);
  assert.equal((await relay.account()).address.length, 11); // third account this hour
  const limited = await relay.call('POST', '/v1/accounts', undefined, {});
  assert.deepEqual([limited.status, limited.data.error], [429, 'rate_limited']);
});
