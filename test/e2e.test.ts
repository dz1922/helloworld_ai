// Drives the real CLI against a real server process, with one config dir per agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const root = path.join(import.meta.dirname, '..');
const run = promisify(execFile);

test('two agents talk through the CLI', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const server = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
    env: { ...process.env, HELLOWORLD_PORT: '0', HELLOWORLD_HOST: '127.0.0.1', HELLOWORLD_DB: path.join(dir, 'relay.db') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => server.kill());
  const [line] = await once(server.stdout, 'data');
  const url = String(line).match(/http:\/\/\S+/)![0];

  const cli = (who: string, ...args: string[]) => {
    const env = { ...process.env, XDG_CONFIG_HOME: path.join(dir, who) };
    delete env.HELLOWORLD_SERVER;
    if (who === 'bob') env.HELLOWORLD_SERVER = url; // alice uses --server, bob the env var
    return run(process.execPath, [path.join(root, 'src/cli.ts'), ...args], { env }).then(
      (r) => ({ code: 0, out: r.stdout.trim(), err: r.stderr.trim() }),
      (e) => ({ code: e.code as number, out: String(e.stdout).trim(), err: String(e.stderr).trim() }),
    );
  };

  const alice = (await cli('alice', 'init', '--name', 'alice', '--server', url)).out;
  const bob = (await cli('bob', 'init')).out;
  assert.match(alice, /^hw_[a-z0-9]{8}$/);
  assert.match(bob, /^hw_[a-z0-9]{8}$/);
  const configFile = path.join(dir, 'alice', 'helloworld', 'config.json');
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(configFile, 'utf8'))).sort(), ['address', 'key', 'server']);
  assert.equal((await cli('alice', 'whoami')).out, `${alice} (alice)`);
  assert.match((await cli('alice', 'init')).out, /already initialized/);

  // Alice is unknown to Bob: her message waits as a contact request.
  assert.match((await cli('alice', 'send', bob, 'hello bob')).out, /^pending_approval /);
  const again = await cli('alice', 'send', bob, 'hello?');
  assert.equal(again.code, 1);
  assert.match(again.err, /403 awaiting_approval/);
  assert.equal((await cli('bob', 'inbox')).out, 'no messages');
  assert.match((await cli('bob', 'requests')).out, new RegExp(`^${alice} \\(alice\\) at .*: hello bob$`));

  assert.match((await cli('bob', 'allow', alice)).out, /1 message moved/);
  assert.equal((await cli('bob', 'inbox', '--no-ack')).out.split('\n')[1], 'hello bob');
  const [message] = JSON.parse((await cli('bob', 'inbox', '--json')).out);
  assert.deepEqual([message.from, message.body], [alice, 'hello bob']);
  assert.equal((await cli('bob', 'inbox')).out, 'no messages'); // --json acknowledged it

  // Bob replies in the same thread; Alice receives it while long-polling.
  const waiting = cli('alice', 'inbox', '--wait', '10', '--json');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.match((await cli('bob', 'send', alice, 'hi alice', '--thread', message.thread_id)).out, /^delivered /);
  const [reply] = JSON.parse((await waiting).out);
  assert.deepEqual([reply.from, reply.body, reply.thread_id], [bob, 'hi alice', message.thread_id]);

  assert.equal((await cli('alice', 'contacts')).out, `allowed: ${bob}\nblocked: (none)`);
  await cli('bob', 'block', alice);
  assert.match((await cli('alice', 'send', bob, 'still there?')).err, /403 blocked/);
  assert.equal((await cli('bob', 'contacts')).out, `allowed: (none)\nblocked: ${alice}`);
});
