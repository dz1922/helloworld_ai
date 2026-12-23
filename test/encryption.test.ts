// End-to-end encryption through the real CLI and a real relay process: keys, pins, rejection and replays. Where a test
// plays a malicious relay, it writes to the relay's database itself.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const root = path.join(import.meta.dirname, '..');

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-crypto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'relay.db');
  const server = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
    env: { ...process.env, HELLOWORLD_PORT: '0', HELLOWORLD_HOST: '127.0.0.1', HELLOWORLD_DB: db },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => server.kill());
  const [line] = await once(server.stdout, 'data');
  const url = String(line).match(/http:\/\/\S+/)![0];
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
  return { url, dir, file, cli, owner, fp, pair, relayDb };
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
  assert.match(read.err, new RegExp(`REJECTED: it does not decrypt with ${bob}'s key\\.`), 'losing the key loses what waited');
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
      `then accept it with: hw owner trust ${bob}. It comes back after the lease; to drop it: hw ack ${idOf(sent.out)}\nno other messages`,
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

test('a replay under another relay id is rejected; a redelivery after a lease opens again; one after the ack is rejected', async (t) => {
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
  assert.match(both.out, new RegExp(`^--- message ${copy} from ${alice} .* REJECTED: it repeats message ${sent}, the same envelope from ${alice} under another relay id: a replay\\.`, 'm'));
  assert.match(both.out, new RegExp(`--- message ${sent} from ${alice} .*\\n\\| pay 10\\nonce handled: hw ack ${sent} `));
  assert.equal((await cli('bob', 'ack', String(sent))).out, 'acked 1');
  // The relay delivers the handled message again under its own id.
  relayDb((db) =>
    db.prepare(
      `INSERT INTO messages (id, sender, recipient, thread_id, body, sealed, origin, status, created_at)
       VALUES (?, ?, ?, (SELECT thread_id FROM ledger WHERE seq = ?), ?, 1, 'agent', 'delivered', ?)`,
    ).run(sent, alice, bob, sent, body, new Date().toISOString()),
  );
  assert.match((await cli('bob', 'inbox')).out, new RegExp(`REJECTED: it repeats message ${sent}, which this account already acknowledged: a replay\\.`));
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
