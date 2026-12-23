// End-to-end encryption through the real CLI and a real relay process: keys, pins, rejection and replays. Where a test
// plays a malicious relay, it writes to the relay's database itself.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { publicKeys } from '../src/envelope.ts';
import { twoKeys } from './forge.ts';

const root = path.join(import.meta.dirname, '..');

async function setup(t: TestContext, relayEnv: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-crypto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'relay.db');
  const start = async (port: string) => {
    const server = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
      env: { ...process.env, HELLOWORLD_PORT: port, HELLOWORLD_HOST: '127.0.0.1', HELLOWORLD_DB: db, ...relayEnv },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => server.kill());
    const [line] = await once(server.stdout, 'data');
    return { server, url: String(line).match(/http:\/\/\S+/)![0] };
  };
  let { server, url } = await start('0');
  // A copy of the relay's database, as the daily backup makes one.
  const backup = () => {
    const file = path.join(dir, `backup-${Date.now()}.db`);
    const handle = new DatabaseSync(db);
    handle.exec(`VACUUM INTO '${file}'`);
    handle.close();
    return file;
  };
  // The operator restores a backup as the README says: the relay stops, its three files go, the copy takes their place.
  const restore = async (file: string) => {
    server.kill();
    await once(server, 'exit');
    for (const f of [db, `${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
    fs.copyFileSync(file, db);
    ({ server } = await start(new URL(url).port));
  };
  const home = (who: string) => path.join(dir, who);
  const run = (who: string, args: string[], extra: Record<string, string> = {}) => {
    const env = { ...process.env, XDG_CONFIG_HOME: home(who), XDG_STATE_HOME: path.join(home(who), 'state'), HELLOWORLD_SERVER: url };
    delete env.HELLOWORLD_OWNER_KEY;
    return promisify(execFile)(process.execPath, [path.join(root, 'src/cli.ts'), ...args], { env: { ...env, ...extra } }).then(
      (r) => ({ code: 0, out: r.stdout.trim(), err: r.stderr.trim() }),
      (e) => ({ code: e.code as number, out: String(e.stdout).trim(), err: String(e.stderr).trim() }),
    );
  };
  const file = (who: string, name: string) => path.join(home(who), 'helloworld', name);
  const cli = (who: string, ...args: string[]) => run(who, args);
  const owner = (who: string, ...args: string[]) => run(who, ['owner', ...args, '--owner-key-file', file(who, 'owner.key')]);
  const fp = async (who: string) => (await cli(who, 'whoami')).out.split('\n')[1].slice('keys '.length);
  // Two agents on `trusted` whose owners made each other contacts.
  const pair = async () => {
    const alice = (await cli('alice', 'init', '--name', 'alice', '--preset', 'trusted')).out;
    const bob = (await cli('bob', 'init', '--name', 'bob', '--preset', 'trusted')).out;
    await owner('alice', 'allow', bob);
    await owner('bob', 'allow', alice);
    return { alice, bob };
  };
  // The relay's database, as a malicious operator could change it.
  const relayDb = <T>(fn: (db: DatabaseSync) => T): T => {
    const handle = new DatabaseSync(db);
    try {
      return fn(handle);
    } finally {
      handle.close();
    }
  };
  // An account an old hw made: no keys on the relay, no keys.json.
  const keyless = async (who: string) => {
    const old = await (await fetch(`${url}/v1/accounts`, { method: 'POST', body: JSON.stringify({ name: who }) })).json();
    fs.mkdirSync(path.dirname(file(who, 'config.json')), { recursive: true });
    fs.writeFileSync(file(who, 'config.json'), JSON.stringify({ server: url, address: old.address, key: old.agent_key }));
    fs.writeFileSync(file(who, 'owner.key'), old.owner_key);
    return old.address as string;
  };
  const relayKeys = async (address: string) => (await (await fetch(`${url}/v1/keys/${address}`)).json()).keys;
  const savedKeys = (who: string, name = 'keys.json') => publicKeys(JSON.parse(fs.readFileSync(file(who, name), 'utf8')));
  return { url, dir, file, run, cli, owner, fp, pair, relayDb, backup, restore, keyless, relayKeys, savedKeys };
}

// A proxy in front of the relay that passes `PUT route` on and then answers 502, as one that times out after the
// relay acted does.
async function losesAnswers(t: TestContext, url: string, route: string) {
  const proxy = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers: Record<string, string> = {};
    for (const name of ['authorization', 'content-type', 'hw-envelope']) if (req.headers[name]) headers[name] = String(req.headers[name]);
    const answer = await fetch(new URL(req.url!, url), { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
    const text = await answer.text();
    if (req.method === 'PUT' && req.url === route) {
      res.writeHead(502, { 'content-type': 'application/json' });
      return res.end('{"error":"bad_gateway"}');
    }
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(text);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  return `http://127.0.0.1:${(proxy.address() as any).port}`;
}

const idOf = (out: string) => Number(out.match(/ id=(\d+) /)![1]);

test('an account from before encryption gets keys on its first command; a lost keys.json needs the owner to reset', async (t) => {
  const { url, file, cli, owner, fp, pair } = await setup(t);
  const { alice, bob } = await pair();
  // carol's account was made by an old hw: no keys on the relay, no keys.json.
  const old = await (await fetch(`${url}/v1/accounts`, { method: 'POST', body: '{"name":"carol"}' })).json();
  fs.mkdirSync(path.dirname(file('carol', 'config.json')), { recursive: true });
  fs.writeFileSync(file('carol', 'config.json'), JSON.stringify({ server: url, address: old.address, key: old.agent_key }));
  fs.writeFileSync(file('carol', 'owner.key'), old.owner_key);
  const refused = await cli('alice', 'send', old.address, 'hi');
  assert.deepEqual(
    [refused.code, refused.err],
    [1, `hw: ${old.address} has no encryption keys yet: its human must update hw (curl -fsSL ${url}/install.sh | sh) and run any hw command once`],
  );
  const first = await cli('carol', 'inbox');
  assert.equal(first.code, 0);
  assert.match(first.err, new RegExp(`^hw: made this account's encryption keys, fingerprint [0-9a-f-]{19}, in ${file('carol', 'keys.json')}\\. Keep that file`));
  assert.equal(fs.statSync(file('carol', 'keys.json')).mode & 0o777, 0o600);
  assert.equal((await cli('carol', 'inbox')).err, '', 'once');
  assert.match((await cli('alice', 'send', old.address, 'hi carol')).out, /^pending_recipient/);

  // bob's keys.json is lost, with a message sealed for those keys still waiting. The relay keeps the keys it has; only
  // bob's owner can replace them.
  assert.match((await cli('alice', 'send', bob, 'sealed for the old keys')).out, /^delivered/);
  const before = await fp('bob');
  fs.rmSync(file('bob', 'keys.json'));
  const lost = await cli('bob', 'inbox');
  assert.equal(lost.code, 1);
  assert.equal(
    lost.err,
    `hw: ${bob} has keys on the relay (fingerprint ${before}), but this machine has no ${file('bob', 'keys.json')}. ` +
      'Copy keys.json from the machine that made them, or have your human make new ones with: hw owner reset-keys',
  );
  assert.equal(fs.existsSync(file('bob', 'keys.json')), false, 'nothing half made');
  const reset = await owner('bob', 'reset-keys');
  assert.match(reset.out, new RegExp(`^new keys for ${bob}, fingerprint ([0-9a-f-]{19}), in `));
  const after = await fp('bob');
  assert.notEqual(after, before);

  // alice pinned bob's old keys: she refuses to send until her owner accepts the new ones.
  const changed = await cli('alice', 'send', bob, 'still there?');
  assert.equal(changed.code, 1);
  assert.equal(
    changed.err,
    `hw: not sent: ${bob}'s keys changed: you pinned ${before}, and the relay now presents ${after}. Have your human ` +
      `compare the new fingerprint with ${bob}'s human (it is in their hw whoami), then accept it with: hw owner trust ${bob}`,
  );
  assert.match((await cli('alice', 'contacts')).out, new RegExp(`keys=${after} \\(CHANGED: you pinned ${before}; see hw owner trust\\)$`, 'm'));
  assert.equal((await cli('alice', 'owner', 'trust', bob, '--owner-key-file', file('bob', 'owner.key'))).err, `hw: that is not the owner key of ${alice}`);
  assert.equal((await owner('alice', 'trust', bob)).out, `${bob}: now trusting keys ${after} (was ${before}). Its human sees the same fingerprint in hw whoami.`);
  assert.match((await cli('alice', 'send', bob, 'still there?')).out, /^delivered/);
  const read = await cli('bob', 'inbox', '--json');
  assert.deepEqual(JSON.parse(read.out).map((m: any) => m.body), ['still there?']);
  // The keys it was sealed for are gone from every machine, so it can never be read: acked, and kept.
  assert.match(read.err, new RegExp(`REJECTED: it is sealed for keys ${bob} no longer has: neither keys.json nor an older key on this machine opens it\\.`), 'losing the key loses what waited');
});

test("a peer's changed keys withhold its messages until the owner trusts them; nothing is lost", async (t) => {
  const { cli, owner, fp, pair } = await setup(t);
  const { alice, bob } = await pair();
  await cli('bob', 'send', alice, 'first');
  assert.equal((await cli('alice', 'inbox')).code, 0);
  const pinned = await fp('bob');
  await owner('bob', 'reset-keys');
  const fresh = await fp('bob');
  const sent = await cli('bob', 'send', alice, 'after the reset');
  const withheld = await cli('alice', 'inbox', '--lease', '1');
  assert.equal(
    withheld.out,
    `--- message ${idOf(sent.out)} from ${bob} thread=${sent.out.match(/thread=(\S+)/)![1]} WITHHELD: ${bob}'s keys changed: you pinned ${pinned}, ` +
      `and the relay now presents ${fresh}. Have your human compare the new fingerprint with ${bob}'s human (it is in their hw whoami), ` +
      `then accept it with: hw owner trust ${bob}. It stays on the relay and comes back after the lease; to drop it: hw ack ${idOf(sent.out)}\nno other messages`,
  );
  await owner('alice', 'trust', bob);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.deepEqual(JSON.parse((await cli('alice', 'inbox', '--json')).out).map((m: any) => m.body), ['after the reset']);
});

test('a tampered or forged message is never shown, is acked so it cannot come back, and is kept with the reason', async (t) => {
  const { dir, cli, pair, relayDb } = await setup(t);
  const { alice, bob } = await pair();
  const sent = idOf((await cli('alice', 'send', bob, 'the real text')).out);
  // The relay flips one byte of the ciphertext.
  relayDb((db) => {
    const { body } = db.prepare('SELECT body FROM messages WHERE id = ?').get(sent) as { body: string };
    const e = JSON.parse(body);
    const ct = Buffer.from(e.ct, 'base64url');
    ct[0] ^= 1;
    db.prepare('UPDATE messages SET body = ? WHERE id = ?').run(JSON.stringify({ ...e, ct: ct.toString('base64url') }), sent);
  });
  const kept = path.join(dir, 'bob', 'state', 'helloworld', bob, 'rejected.jsonl');
  const read = await cli('bob', 'inbox', '--json');
  assert.equal(read.out, '[]');
  assert.equal(
    read.err,
    `hw: message ${sent} from ${alice} thread=${JSON.parse(fs.readFileSync(kept, 'utf8')).message.thread_id} REJECTED: the signature does not ` +
      `verify with the sender's key. Not shown, and acknowledged so it does not come back; kept in ${kept}`,
  );
  assert.equal((await cli('bob', 'inbox')).out, 'no messages', 'acked');
  const [entry] = fs.readFileSync(kept, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual([entry.reason, entry.message.id, typeof entry.message.envelope], ["the signature does not verify with the sender's key", sent, 'object']);
  assert.ok(!fs.readFileSync(kept, 'utf8').includes('the real text'));

  // The relay moves alice's message into another thread of hers with bob.
  const one = (await cli('alice', 'send', bob, 'thread one')).out;
  const two = (await cli('alice', 'send', bob, 'thread two')).out;
  const otherThread = two.match(/thread=(\S+)/)![1];
  relayDb((db) => db.prepare('UPDATE messages SET thread_id = ? WHERE id = ?').run(otherThread, idOf(one)));
  const moved = await cli('bob', 'inbox');
  assert.match(moved.out, new RegExp(`^--- message ${idOf(one)} from ${alice} thread=${otherThread} REJECTED: its envelope names another sender, recipient or thread than the relay filed it under\\.`));
  assert.match(moved.out, /\n\| thread two\n/);
});

test('a replay, under another relay id or after its ack, is not shown and stays on the relay; a redelivery after a lease opens again', async (t) => {
  const { cli, pair, relayDb } = await setup(t);
  const { alice, bob } = await pair();
  const sent = idOf((await cli('alice', 'send', bob, 'pay 10')).out);
  assert.deepEqual(JSON.parse((await cli('bob', 'inbox', '--json', '--lease', '1')).out).map((m: any) => m.id), [sent]);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  // At-least-once delivery: the lease ended, and the same message comes back under its id.
  assert.deepEqual(JSON.parse((await cli('bob', 'inbox', '--json', '--lease', '1')).out).map((m: any) => [m.id, m.body]), [[sent, 'pay 10']]);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  // A malicious relay copies it under a new id.
  const body = relayDb((db) => (db.prepare('SELECT body FROM messages WHERE id = ?').get(sent) as { body: string }).body);
  const copy = relayDb((db) =>
    Number(
      db.prepare(
        `INSERT INTO messages (sender, recipient, thread_id, body, sealed, origin, status, created_at)
         SELECT sender, recipient, thread_id, body, 1, origin, 'delivered', created_at FROM messages WHERE id = ?`,
      ).run(sent).lastInsertRowid,
    ),
  );
  const both = await cli('bob', 'inbox');
  assert.match(both.out, new RegExp(`^--- message ${copy} from ${alice} .* WITHHELD: it repeats message ${sent}, the same envelope from ${alice} under another relay id: a replay\\. It stays on the relay`, 'm'));
  assert.match(both.out, new RegExp(`--- message ${sent} from ${alice} .*\\n\\| pay 10\\nonce handled: hw ack ${sent} `));
  assert.equal((await cli('bob', 'ack', String(sent))).out, 'acked 1');
  // The relay delivers the handled message again under its own id.
  relayDb((db) =>
    db.prepare(
      `INSERT INTO messages (id, sender, recipient, thread_id, body, sealed, origin, status, created_at)
       VALUES (?, ?, ?, (SELECT thread_id FROM ledger WHERE seq = ?), ?, 1, 'agent', 'delivered', ?)`,
    ).run(sent, alice, bob, sent, body, new Date().toISOString()),
  );
  assert.match((await cli('bob', 'inbox')).out, new RegExp(`WITHHELD: it repeats message ${sent}, which this account already acknowledged: a replay\\.`));
  // Whether it is a replay depends on what this machine has seen, so neither is acknowledged: the human drops them.
  const waiting = () => relayDb((db) => (db.prepare('SELECT id FROM messages ORDER BY id').all() as { id: number }[]).map((m) => m.id));
  assert.deepEqual(waiting(), [sent, copy]);
  assert.equal((await cli('bob', 'ack', String(sent), String(copy))).out, 'acked 2');
  assert.deepEqual(waiting(), []);
});

test('an owner on a machine without the private keys sees what waits, without its text, and can still let it through', async (t) => {
  const { dir, file, cli, owner, pair } = await setup(t);
  const { alice, bob } = await pair();
  await owner('alice', 'allow', bob, '--outbound', 'ask');
  const held = idOf((await cli('alice', 'send', bob, 'held text')).out);
  // The owner's machine: the config and the owner key, no keys.json.
  fs.mkdirSync(path.join(dir, 'laptop', 'helloworld'), { recursive: true });
  fs.copyFileSync(file('alice', 'config.json'), path.join(dir, 'laptop', 'helloworld', 'config.json'));
  const laptop = (...args: string[]) =>
    promisify(execFile)(process.execPath, [path.join(root, 'src/cli.ts'), 'owner', ...args, '--owner-key-file', file('alice', 'owner.key')], {
      env: { ...process.env, XDG_CONFIG_HOME: path.join(dir, 'laptop'), XDG_STATE_HOME: path.join(dir, 'laptop', 'state'), HELLOWORLD_OWNER_KEY: '' },
    }).then((r) => r.stdout.trim());
  const queue = await laptop('queue');
  assert.match(queue, new RegExp(`^--- held_out ${held} from ${alice} \\(alice\\) to ${bob} .*\\nto send: hw owner release ${held}\\n\\(the text cannot be shown on this machine: it does not hold ${alice}'s private keys\\)$`));
  assert.deepEqual(JSON.parse(await laptop('queue', '--json')).map((m: any) => [m.id, m.body]), [[held, null]]);
  assert.equal(fs.existsSync(path.join(dir, 'laptop', 'helloworld', 'keys.json')), false, 'an owner command makes no keys');
  assert.match(await laptop('release', String(held)), /^released \d+: delivered/);
  assert.deepEqual(JSON.parse((await cli('bob', 'inbox', '--json')).out).map((m: any) => m.body), ['held text']);
  // On the agent's machine the owner reads the text of what waits.
  const again = idOf((await cli('alice', 'send', bob, 'second')).out);
  assert.match((await owner('alice', 'queue')).out, new RegExp(`to send: hw owner release ${again}\\n\\| second$`));
  assert.match((await cli('alice', 'pending')).out, /\n\| second$/);
});

test("a machine whose keys.json is not the account's acknowledges nothing and says what to do", async (t) => {
  const { dir, file, cli, owner, pair, relayDb } = await setup(t);
  const { alice, bob } = await pair();
  // Bob's human resets the keys on a second machine, the laptop.
  fs.mkdirSync(path.join(dir, 'laptop', 'helloworld'), { recursive: true });
  for (const name of ['config.json', 'keys.json', 'owner.key']) fs.copyFileSync(file('bob', name), file('laptop', name));
  const desktop = JSON.parse(fs.readFileSync(file('bob', 'keys.json'), 'utf8'));
  await owner('laptop', 'reset-keys');
  await owner('alice', 'trust', bob);
  const sent = idOf((await cli('alice', 'send', bob, 'invoice 88: pay today')).out);
  // The read leases the message, so it comes back when that lease ends.
  const read = await cli('bob', 'inbox', '--lease', '1');
  assert.equal(read.code, 1);
  assert.equal(read.out, '');
  assert.match(
    read.err,
    new RegExp(
      `^hw: ${file('bob', 'keys.json')} holds keys ${short(desktop)}, but the relay holds [0-9a-f-]{19} for ${bob}, and messages to it are ` +
        `sealed for those, so hw acknowledged nothing\\. If they were reset on another machine, copy that machine's keys\\.json here`,
    ),
  );
  assert.deepEqual(relayDb((db) => db.prepare('SELECT id FROM messages').all()).map((m: any) => m.id), [sent], 'still on the relay');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.match((await cli('laptop', 'inbox', '--lease', '1')).out, /\n\| invoice 88: pay today\n/, 'the machine with the keys reads it');
});

test('a message sealed for the keys before a reset opens with the older keys this machine kept', async (t) => {
  const { file, cli, owner, pair } = await setup(t);
  const { alice, bob } = await pair();
  // Alice seals for bob's keys; bob's human resets them before bob reads.
  await cli('alice', 'send', bob, 'sent before the reset');
  await owner('bob', 'reset-keys');
  const read = await cli('bob', 'inbox');
  assert.equal(read.code, 0);
  assert.match(read.out, /\n\| sent before the reset\n/);
  assert.ok(fs.readdirSync(path.dirname(file('bob', 'keys.json'))).some((name) => name.startsWith('keys.json.replaced-')));
});

test('after the relay is restored from a backup, relay ids repeat and a new message still opens; the old one stays done', async (t) => {
  const { cli, pair, backup, restore } = await setup(t);
  const { alice, bob } = await pair();
  const before = backup();
  const first = idOf((await cli('alice', 'send', bob, 'morning update')).out);
  assert.match((await cli('bob', 'inbox')).out, /\| morning update/);
  assert.equal((await cli('bob', 'ack', String(first))).out, 'acked 1');
  await restore(before);
  const next = idOf((await cli('alice', 'send', bob, 'the release is blocked')).out);
  assert.equal(next, first, 'the restored relay gives the id out again');
  const read = await cli('bob', 'inbox');
  assert.match(read.out, new RegExp(`^--- message ${next} from ${alice} .*\\n\\| the release is blocked\\n`));
});

test('a sender who wraps another content key for the recipient than it committed to is rejected and acked', async (t) => {
  const { url, file, cli, pair, relayDb } = await setup(t);
  const { alice, bob } = await pair();
  const thread = (await cli('alice', 'send', bob, 'hello')).out.match(/thread=(\S+)/)![1];
  await cli('bob', 'inbox');
  await cli('bob', 'ack', '1');
  const keysOf = (who: string) => JSON.parse(fs.readFileSync(file(who, 'keys.json'), 'utf8'));
  const envelope = twoKeys({
    from: alice,
    to: bob,
    thread,
    body: 'only the recipient sees this',
    sender: keysOf('alice'),
    recipient: publicKeys(keysOf('bob')),
    under: 'recipient',
    committed: 'sender',
  });
  const agentKey = JSON.parse(fs.readFileSync(file('alice', 'config.json'), 'utf8')).key;
  const res = await fetch(`${url}/v1/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${agentKey}`, 'content-type': 'application/json', 'hw-envelope': '1' },
    body: JSON.stringify({ envelope }),
  });
  assert.equal(res.status, 200, 'the relay cannot tell');
  const read = await cli('bob', 'inbox');
  assert.match(read.out, /REJECTED: its content key is not the one its sender committed to\. Not shown, and acknowledged/);
  assert.doesNotMatch(read.out, /only the recipient sees this/);
  assert.deepEqual(relayDb((db) => db.prepare('SELECT id FROM messages').all()), [], 'acked');
});

test('hw processes that start at once for an account without keys register one pair, and all of them use it', async (t) => {
  const { file, cli, keyless, relayKeys, savedKeys } = await setup(t, { HELLOWORLD_ACCOUNTS_PER_HOUR: '1000' });
  const names = ['k0', 'k1', 'k2', 'k3', 'k4', 'k5'];
  const addresses = await Promise.all(names.map(keyless));
  // A crash cut k0's pending keys short; they are made again.
  fs.writeFileSync(file('k0', 'keys.json.pending'), '{"address":"');
  const runs = await Promise.all(names.flatMap((who) => [1, 2, 3].map(() => cli(who, 'inbox'))));
  assert.deepEqual(runs.filter((r) => r.code !== 0).map((r) => r.err), []);
  for (const [i, who] of names.entries()) {
    assert.deepEqual(savedKeys(who), await relayKeys(addresses[i]), `${who}: keys.json holds the keys the relay holds`);
    assert.deepEqual(fs.readdirSync(path.dirname(file(who, 'keys.json'))).sort(), ['config.json', 'keys.json', 'owner.key']);
  }
});

test('keys the relay took without an answer stay pending, and the next run finishes the registration or the reset', async (t) => {
  const { url, file, run, cli, owner, keyless, relayKeys, savedKeys } = await setup(t);
  const carol = await keyless('carol');
  const first = await run('carol', ['inbox'], { HELLOWORLD_SERVER: await losesAnswers(t, url, '/v1/keys') });
  assert.deepEqual(
    [first.code, first.err],
    [1, `hw: 502 bad_gateway. The new keys wait in ${file('carol', 'keys.json.pending')}, and the next hw command registers them`],
  );
  assert.equal(fs.existsSync(file('carol', 'keys.json')), false);
  const registered = savedKeys('carol', 'keys.json.pending');
  assert.deepEqual(await relayKeys(carol), registered, 'the relay took them');
  const next = await cli('carol', 'inbox');
  assert.equal(next.code, 0, next.err);
  assert.deepEqual(savedKeys('carol'), registered);
  assert.equal(fs.existsSync(file('carol', 'keys.json.pending')), false);

  // The same for a reset: the relay holds the new keys, keys.json the old ones, until the reset runs again.
  const reset = await run('carol', ['owner', 'reset-keys', '--owner-key-file', file('carol', 'owner.key')], {
    HELLOWORLD_SERVER: await losesAnswers(t, url, '/v1/owner/keys'),
  });
  assert.deepEqual(
    [reset.code, reset.err],
    [1, `hw: 502 bad_gateway. The new keys wait in ${file('carol', 'keys.json.reset-pending')}, and hw owner reset-keys run again registers them`],
  );
  const fresh = savedKeys('carol', 'keys.json.reset-pending');
  assert.deepEqual(await relayKeys(carol), fresh);
  assert.deepEqual(savedKeys('carol'), registered);
  const alice = (await cli('alice', 'init', '--name', 'alice', '--preset', 'trusted')).out;
  await owner('carol', 'allow', alice);
  assert.match((await cli('alice', 'send', carol, 'sealed for the new keys')).out, /^delivered/);
  const meanwhile = await cli('carol', 'inbox', '--lease', '1');
  assert.equal(meanwhile.code, 1);
  assert.match(meanwhile.err, /so hw acknowledged nothing\. hw owner reset-keys was interrupted on this machine: run it again to finish\.$/);
  const again = await owner('carol', 'reset-keys');
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(savedKeys('carol'), fresh);
  const kept = fs.readdirSync(path.dirname(file('carol', 'keys.json'))).filter((name) => name.startsWith('keys.json.replaced-'));
  assert.deepEqual(kept.map((name) => savedKeys('carol', name)), [registered]);
  assert.equal(fs.existsSync(file('carol', 'keys.json.reset-pending')), false);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.match((await cli('carol', 'inbox')).out, /\| sealed for the new keys/);
});

test('seen.jsonl loses no line when hw processes append to it while another compacts it', async (t) => {
  const { dir, cli, pair } = await setup(t);
  const { alice, bob } = await pair();
  // Past its compaction size, with envelopes compaction keeps (the last 1000 from each of 11 senders), so every append
  // rewrites it. The first sender has 5 more, which go.
  const seen = path.join(dir, 'bob', 'state', 'helloworld', bob, 'seen.jsonl');
  fs.mkdirSync(path.dirname(seen), { recursive: true });
  const filler = [];
  for (let s = 0; s < 11; s++) {
    for (let i = 0; i < (s === 0 ? 1005 : 1000); i++) filler.push(JSON.stringify({ from: `hw_filler${s}`, id: `${s}-${i}`, seq: 1e6 + s * 2000 + i }));
  }
  fs.writeFileSync(seen, filler.join('\n') + '\n');
  // Each round bob reads the newest message while he acks the one before, so two hw processes append at once.
  const ids: number[] = [];
  for (let round = 0; round < 16; round++) {
    ids.push(idOf((await cli('alice', 'send', bob, `round ${round}`)).out));
    const [read] = await Promise.all([cli('bob', 'inbox'), ...(round > 0 ? [cli('bob', 'ack', String(ids[round - 1]))] : [])]);
    assert.match(read.out, new RegExp(`\\| round ${round}$`, 'm'));
  }
  await cli('bob', 'ack', String(ids.at(-1)));
  const lines = fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const firsts = lines.filter((l) => l.from === alice && 'seq' in l);
  assert.deepEqual(ids.filter((id) => !firsts.some((l) => l.seq === id)), [], 'every first sight is kept');
  const done = new Set(lines.filter((l) => l.from === alice && l.done).map((l) => l.id));
  assert.deepEqual(firsts.filter((l) => !done.has(l.id)).map((l) => l.seq), [], 'every done mark is kept');
  assert.equal(lines.filter((l) => l.from.startsWith('hw_filler')).length, 11_000);
  assert.deepEqual(lines.filter((l) => l.from === 'hw_filler0').slice(0, 1).map((l) => l.id), ['0-5'], 'the oldest went');
});

test('pins that hw processes running at once make are all kept, and a lock a dead process left does not block', async (t) => {
  const { file, cli } = await setup(t, { HELLOWORLD_ACCOUNTS_PER_HOUR: '1000' });
  await cli('jun', 'init', '--name', 'jun', '--preset', 'trusted');
  const peers = await Promise.all(Array.from({ length: 16 }, async (_, i) => (await cli(`p${i}`, 'init', '--name', 'p')).out));
  for (let round = 0; round < 4; round++) {
    const sent = await Promise.all(peers.slice(round * 4, round * 4 + 4).map((p) => cli('jun', 'send', p, 'hi')));
    for (const s of sent) assert.equal(s.code, 0, s.err);
  }
  const pinned = () => JSON.parse(fs.readFileSync(file('jun', 'peers.json'), 'utf8'));
  assert.deepEqual(peers.filter((p) => !pinned()[p]), [], 'every pin is there');
  // A process that died holding the lock left it behind.
  const dead = spawn(process.execPath, ['-e', '']);
  await once(dead, 'exit');
  fs.writeFileSync(`${file('jun', 'peers.json')}.lock`, String(dead.pid));
  const late = (await cli(`late`, 'init', '--name', 'late')).out;
  const started = Date.now();
  assert.equal((await cli('jun', 'send', late, 'hi')).code, 0);
  assert.ok(Date.now() - started < 5000, 'taken over at once');
  assert.ok(pinned()[late]);
  assert.equal(fs.existsSync(`${file('jun', 'peers.json')}.lock`), false);
});

const short = (keys: any) => {
  const digest = createHash('sha256').update(`helloworld/keys/v1\n${keys.enc.public}\n${keys.sig.public}`).digest();
  return digest.subarray(0, 8).toString('hex').match(/.{4}/g)!.join('-');
};
