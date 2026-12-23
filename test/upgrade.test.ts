// A relay database made by the release before end-to-end encryption (013faca), with plaintext in every state, opened
// by this relay: no plaintext may survive in the file, its WAL or a backup, and the ledger keeps every message.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateKeys, newThread, open, publicKeys, seal } from '../src/envelope.ts';

const root = path.join(import.meta.dirname, '..');
const OLD = '013faca';
const hasOld = (() => {
  try {
    execFileSync('git', ['-C', root, 'cat-file', '-e', `${OLD}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// Starts a relay from `dir` on `db`, and resolves with its URL and every line it printed before listening.
async function relay(t: TestContext, dir: string, db: string) {
  const proc = spawn(process.execPath, [path.join(dir, 'src/server.ts')], {
    env: { ...process.env, HELLOWORLD_PORT: '0', HELLOWORLD_HOST: '127.0.0.1', HELLOWORLD_DB: db },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => proc.kill('SIGKILL'));
  let out = '';
  proc.stderr.on('data', (chunk) => (out += chunk));
  const url = await new Promise<string>((resolve, reject) => {
    proc.stdout.on('data', (chunk) => {
      out += chunk;
      const found = out.match(/listening on (http:\/\/\S+)/);
      if (found) resolve(found[1]);
    });
    proc.on('exit', () => reject(new Error(`relay exited: ${out}`)));
  });
  const call = async (method: string, route: string, key?: string, body?: unknown, envelope = true) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (envelope) headers['hw-envelope'] = '1';
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetch(url + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as any };
  };
  // Killed, not closed, so the WAL keeps whatever it held.
  const kill = () => new Promise((resolve) => (proc.once('exit', resolve), proc.kill('SIGKILL')));
  return { url, out: () => out, call, kill };
}

const holds = (file: string, text: string) => fs.existsSync(file) && fs.readFileSync(file).includes(text);

// Writes the old release's src and skills into <dir>/old, and returns that folder.
function exportOld(dir: string) {
  const old = path.join(dir, 'old');
  fs.mkdirSync(old);
  execFileSync('sh', ['-c', `git -C "$1" archive ${OLD} src skills | tar -x -C "$2"`, 'sh', root, old]);
  return old;
}

// This checkout's hw as `who`, with its config and state under <dir>/<who>, talking to `url`.
function hw(dir: string, who: string, url: string, ...args: string[]) {
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(dir, who), XDG_STATE_HOME: path.join(dir, who, 'state'), HELLOWORLD_SERVER: url };
  delete env.HELLOWORLD_OWNER_KEY;
  return new Promise<{ code: number; out: string; err: string }>((resolve) => {
    execFile(process.execPath, [path.join(root, 'src/cli.ts'), ...args], { env, timeout: 30_000 }, (err: any, out, errOut) =>
      resolve({ code: err ? (err.code ?? 1) : 0, out: out.trim(), err: errOut.trim() }),
    );
  });
}

test(`a database from ${OLD} keeps its accounts and ledger, and loses every plaintext body, even across a rollback`, { skip: !hasOld && `no commit ${OLD} here` }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = exportOld(dir);
  const db = path.join(dir, 'relay.db');

  // The old relay and an old client's accounts: alice and bob are contacts, carol is a stranger to bob.
  const before = await relay(t, old, db);
  const account = async (name: string, preset: string) => (await before.call('POST', '/v1/accounts', undefined, { name, preset }, false)).data;
  const [alice, bob, carol] = [await account('alice', 'trusted'), await account('bob', 'trusted'), await account('carol', 'cautious')];
  await before.call('POST', '/v1/owner/contacts', alice.owner_key, { address: bob.address }, false);
  await before.call('POST', '/v1/owner/contacts', bob.owner_key, { address: alice.address }, false);
  const send = async (from: any, to: any, body: string) =>
    (await before.call('POST', '/v1/messages', from.agent_key, { to: to.address, body }, false)).data;
  const PLAIN = {
    handled: 'PLAINTEXT-handled-and-deleted',
    leased: 'PLAINTEXT-read-not-acked',
    delivered: 'PLAINTEXT-waiting-in-the-inbox',
    request: 'PLAINTEXT-contact-request',
    held_out: 'PLAINTEXT-held-for-carols-owner',
  };
  const handled = await send(alice, bob, PLAIN.handled);
  await before.call('GET', '/v1/inbox', bob.agent_key, undefined, false);
  await before.call('POST', '/v1/ack', bob.agent_key, { ids: [handled.id] }, false);
  const leased = await send(alice, bob, PLAIN.leased);
  await before.call('GET', '/v1/inbox', bob.agent_key, undefined, false);
  const delivered = await send(alice, bob, PLAIN.delivered);
  const request = await send(alice, carol, PLAIN.request);
  const heldOut = await send(carol, bob, PLAIN.held_out);
  assert.deepEqual(
    [delivered.status, request.status, heldOut.status],
    ['delivered', 'pending_recipient', 'pending_owner'],
  );
  await before.kill();
  assert.ok(Object.values(PLAIN).some((text) => holds(db, text) || holds(`${db}-wal`, text)), 'the old file holds plaintext');
  const marked = () => {
    const raw = new DatabaseSync(db, { readOnly: true });
    const n = raw.prepare("SELECT count(*) AS n FROM secrets WHERE name = 'fingerprint'").get() as { n: number };
    raw.close();
    return n.n === 1;
  };

  // The upgrade starts while a backup reads the file, so the WAL cannot be emptied. The relay stops, and keeps the
  // mark that plaintext may be on disk.
  const reader = new DatabaseSync(db, { readOnly: true });
  reader.exec('BEGIN');
  reader.prepare('SELECT count(*) FROM messages').get();
  const blocked = await relay(t, root, db).then(
    () => 'started',
    (err) => err.message,
  );
  assert.match(blocked, /cannot empty the WAL of .*relay\.db: another connection is reading it/);
  reader.exec('COMMIT');
  reader.close();
  assert.ok(marked(), 'the mark stays until the WAL is empty');
  assert.ok(Object.values(PLAIN).some((text) => holds(db, text) || holds(`${db}-wal`, text)), 'plaintext is still on disk');

  // The next start finishes the scrub.
  const after = await relay(t, root, db);
  assert.match(after.out(), /discarded 0 plaintext messages from before end-to-end encryption/);
  assert.equal(marked(), false);
  const ledger = async (id: number) => (await after.call('GET', `/v1/explorer/messages/${id}`)).data;
  for (const m of [leased, delivered, request, heldOut]) {
    const row = await ledger(m.id);
    assert.equal(row.status, 'discarded', `message ${m.id}`);
    assert.ok(row.timeline.some((s: any) => s.step === 'discarded'));
    assert.equal(row.fingerprint, undefined);
  }
  assert.equal((await ledger(handled.id)).status, 'handled', 'a finished message keeps its ending');
  assert.equal((await after.call('GET', '/v1/explorer/stats')).data.messages, 5);

  const backups = path.join(dir, 'backups');
  fs.mkdirSync(backups);
  execFileSync(process.execPath, [path.join(root, 'deploy/backup.ts'), db, backups]);
  const files = [db, `${db}-wal`, `${db}-shm`, ...fs.readdirSync(backups).map((f) => path.join(backups, f))];
  for (const file of files) {
    for (const text of Object.values(PLAIN)) assert.ok(!holds(file, text), `${path.basename(file)} still holds ${text}`);
  }
  const raw = new DatabaseSync(db, { readOnly: true });
  assert.equal((raw.prepare("SELECT count(*) AS n FROM ledger WHERE fingerprint != ''").get() as any).n, 0);
  assert.equal(raw.prepare("SELECT name FROM secrets WHERE name = 'fingerprint'").all().length, 0);
  raw.close();

  // An old client is told to update; once updated, its account registers keys with the agent key and talks.
  const inbox = await after.call('GET', '/v1/inbox', bob.agent_key, undefined, false);
  assert.equal(inbox.status, 426);
  assert.match(inbox.data.error, /^upgrade_required: .* curl -fsSL http:\/\/127\.0\.0\.1:\d+\/install\.sh \| sh$/);
  const keys = { alice: generateKeys(), bob: generateKeys() };
  assert.equal((await after.call('PUT', '/v1/keys', alice.agent_key, publicKeys(keys.alice))).status, 200);
  assert.equal((await after.call('PUT', '/v1/keys', bob.agent_key, publicKeys(keys.bob))).status, 200);
  const envelope = seal({ from: alice.address, to: bob.address, thread: newThread(), body: 'sealed now', sender: keys.alice, recipient: publicKeys(keys.bob) });
  assert.equal((await after.call('POST', '/v1/messages', alice.agent_key, { envelope })).data.status, 'delivered');
  const [m] = (await after.call('GET', '/v1/inbox', bob.agent_key)).data.messages;
  assert.equal(open(m.envelope, { address: bob.address, keys: keys.bob }, keys.alice.sig.public), 'sealed now');
  await after.kill();

  // A rollback to the old release stores plaintext again; the next upgrade discards it too, and only it.
  const rolledBack = await relay(t, old, db);
  const during = (await rolledBack.call('POST', '/v1/messages', bob.agent_key, { to: alice.address, body: 'PLAINTEXT-during-rollback' }, false)).data;
  await rolledBack.kill();
  const again = await relay(t, root, db);
  assert.match(again.out(), /discarded 1 plaintext messages/);
  assert.equal((await again.call('GET', `/v1/explorer/messages/${during.id}`)).data.status, 'discarded');
  assert.equal((await again.call('GET', `/v1/explorer/messages/${m.id}`)).data.status, 'read', 'the sealed message stays');
  for (const file of [db, `${db}-wal`]) assert.ok(!holds(file, 'PLAINTEXT-during-rollback'), file);
  await again.kill();
  const quiet = await relay(t, root, db);
  assert.doesNotMatch(quiet.out(), /discarded/, 'a relay that finds no plaintext does nothing');
});

test(`after a rollback to ${OLD}, this hw reads, acknowledges and sends nothing, and says why`, { skip: !hasOld && `no commit ${OLD} here` }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-rollback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = exportOld(dir);
  const db = path.join(dir, 'relay.db');

  // On this release: bob and carol each have a message from alice waiting.
  const now = await relay(t, root, db);
  const init = async (who: string) => (await hw(dir, who, now.url, 'init', '--name', who)).out;
  const [alice, bob, carol] = [await init('alice'), await init('bob'), await init('carol')];
  const allow = (who: string, address: string) =>
    hw(dir, who, now.url, 'owner', 'allow', address, '--owner-key-file', path.join(dir, who, 'helloworld', 'owner.key'));
  for (const [a, b] of [['alice', bob], ['alice', carol], ['bob', alice], ['carol', alice]]) assert.equal((await allow(a, b)).code, 0);
  for (const [to, text] of [[bob, 'for bob, sent before the rollback'], [carol, 'for carol, sent before the rollback']]) {
    assert.match((await hw(dir, 'alice', now.url, 'send', to, text)).out, /^delivered id=\d+ /);
  }
  await now.kill();

  // The rollback. Rejecting what the old relay serves would acknowledge it, and that would delete it.
  const back = await relay(t, old, db);
  const why = (did: string) =>
    `hw: the relay at ${back.url} is older than this hw and does not carry end-to-end encrypted messages, so hw ${did} nothing. Its operator must update it`;
  const read = await hw(dir, 'bob', back.url, 'inbox');
  assert.deepEqual([read.code, read.out, read.err], [1, '', why('read and acknowledged')]);
  const watched = await hw(dir, 'carol', back.url, 'watch', '--run', 'cat > /dev/null');
  assert.deepEqual([watched.code, watched.err], [1, why('read and acknowledged')]);
  const sent = await hw(dir, 'alice', back.url, 'send', bob, 'sent during the rollback');
  assert.deepEqual([sent.code, sent.out, sent.err], [1, '', why('sent')]);
  await back.kill();
  const raw = new DatabaseSync(db);
  const waiting = raw.prepare('SELECT recipient FROM messages ORDER BY id').all() as { recipient: string }[];
  assert.deepEqual(waiting.map((m) => m.recipient), [bob, carol], 'both still wait, and nothing new');
  // The old relay leased them when it served them. Their leases end.
  raw.prepare("UPDATE messages SET expires_at = '2000-01-01T00:00:00.000Z' WHERE status = 'leased'").run();
  raw.close();

  // Rolled forward, each opens for its reader.
  const forward = await relay(t, root, db);
  assert.match((await hw(dir, 'bob', forward.url, 'inbox')).out, /\| for bob, sent before the rollback/);
  assert.match((await hw(dir, 'carol', forward.url, 'inbox')).out, /\| for carol, sent before the rollback/);
});
