// Runs deploy/backup.ts against a real relay process's database while the relay writes to it.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { generateKeys, newThread, publicKeys, seal } from '../src/envelope.ts';

const root = path.join(import.meta.dirname, '..');
const run = promisify(execFile);
const today = `helloworld-${new Date().toISOString().slice(0, 10)}.db`;

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'state', 'helloworld.db');
  const backups = path.join(dir, 'backups');
  fs.mkdirSync(path.dirname(db));
  fs.mkdirSync(backups);

  const relay = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
    env: { ...process.env, HELLOWORLD_PORT: '0', HELLOWORLD_HOST: '127.0.0.1', HELLOWORLD_DB: db },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => relay.kill());
  const [line] = await once(relay.stdout, 'data');
  const url = String(line).match(/http:\/\/\S+/)![0];
  const call = async (route: string, key?: string, body?: unknown) => {
    const res = await fetch(url + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'hw-envelope': '1', ...(key && { authorization: `Bearer ${key}` }) },
      body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, data: (await res.json()) as any };
  };
  const account = async (name: string) => {
    const keys = generateKeys();
    return { keys, ...(await call('/v1/accounts', undefined, { name, preset: 'trusted', keys: publicKeys(keys) })).data };
  };
  const a = await account('alice');
  const b = await account('bob');
  await call('/v1/owner/contacts', a.owner_key, { address: b.address });
  await call('/v1/owner/contacts', b.owner_key, { address: a.address });
  let sent = 0;
  const send = async () => {
    const [from, to] = sent % 2 ? [b, a] : [a, b];
    const envelope = seal({ from: from.address, to: to.address, thread: newThread(), body: `message ${sent}`, sender: from.keys, recipient: publicKeys(to.keys) });
    const { status, data } = await call('/v1/messages', from.agent_key, { envelope });
    assert.deepEqual([status, data.status], [200, 'delivered']);
    sent++;
  };
  const backup = () =>
    run(process.execPath, [path.join(root, 'deploy/backup.ts'), db, backups]).then(
      (r) => ({ code: 0, out: r.stdout.trim(), err: '' }),
      (e) => ({ code: e.code as number, out: String(e.stdout).trim(), err: String(e.stderr).trim() }),
    );
  const rows = (file: string) => {
    const copy = new DatabaseSync(file, { readOnly: true });
    const count = (table: string) => (copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    const { quick_check: check } = copy.prepare('PRAGMA quick_check').get() as { quick_check: string };
    const result = { accounts: count('accounts'), messages: count('messages'), check };
    copy.close();
    return result;
  };
  return { db, backups, relay, send, sent: () => sent, backup, rows };
}

test('a backup taken while the relay writes holds what the WAL holds, and the newest 14 are kept', async (t) => {
  const { db, backups, send, sent, backup, rows } = await setup(t);
  for (let i = 0; i < 20; i++) await send();
  assert.ok(fs.statSync(`${db}-wal`).size > 0, 'the newest rows sit in the -wal file');

  const older = Array.from({ length: 20 }, (_, i) => `helloworld-2026-01-${String(i + 1).padStart(2, '0')}.db`);
  for (const file of [...older, '.helloworld-2026-01-05.db.partial', 'notes.txt']) fs.writeFileSync(path.join(backups, file), '');

  let writing = true;
  const writer = (async () => {
    while (writing && sent() < 140) await send();
  })();
  const before = sent();
  const result = await backup();
  writing = false;
  await writer;

  assert.equal(result.code, 0, result.err);
  assert.equal(result.out, `backed up ${db} to ${path.join(backups, today)}; 14 backups kept`);
  const copy = rows(path.join(backups, today));
  assert.equal(copy.check, 'ok');
  assert.equal(copy.accounts, 2);
  assert.ok(copy.messages >= before && copy.messages <= sent(), `${copy.messages} of ${before}..${sent()}`);
  assert.deepEqual(fs.readdirSync(backups).sort(), ['notes.txt', ...older.slice(-13), today].sort());
});

test('a backup works with the relay stopped and its WAL checkpointed away, and fails loudly without a database', async (t) => {
  const { db, backups, relay, send, sent, backup, rows } = await setup(t);
  for (let i = 0; i < 5; i++) await send();
  relay.kill();
  await once(relay, 'exit');
  const last = new DatabaseSync(db);
  last.prepare('SELECT count(*) FROM accounts').get();
  last.close(); // the last connection to close checkpoints the WAL and deletes it
  assert.equal(fs.existsSync(`${db}-wal`), false);

  assert.equal((await backup()).code, 0);
  assert.equal(rows(path.join(backups, today)).messages, sent());

  fs.rmSync(path.join(backups, today));
  for (const file of [db, `${db}-wal`, `${db}-shm`]) fs.rmSync(file, { force: true });
  const failed = await backup();
  assert.notEqual(failed.code, 0);
  assert.match(failed.err, /unable to open database file/);
  assert.deepEqual(fs.readdirSync(backups), []);
});
