// What tells the owner, through the real CLI against a real relay process: `hw watch` makes notices, `hw notify` sets
// where they go, `hw notices` lists them. Deliveries go to local stand-ins only: a recording command, a stand-in
// notify-send, and an HTTP server on 127.0.0.1 that also stands in for the webhook hosts.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const root = path.join(import.meta.dirname, '..');
const cliTs = path.join(root, 'src/cli.ts');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ESC = '\x1b';

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-notify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const relay = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
    env: { ...process.env, HELLOWORLD_PORT: '0', HELLOWORLD_HOST: '127.0.0.1', HELLOWORLD_DB: path.join(dir, 'relay.db'), HELLOWORLD_MAX_LEASE: '1', HELLOWORLD_ACCOUNTS_PER_HOUR: '100' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => relay.kill());
  const url = String((await once(relay.stdout, 'data'))[0]).match(/http:\/\/\S+/)![0];

  // First on PATH: `hw`, this checkout's CLI, and stand-ins for claude and notify-send. The claude stand-in answers
  // with the text in `answer`. notify-send records its arguments, one JSON array per call.
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'hw'), `#!/bin/sh\nexec "${process.execPath}" "${cliTs}" "$@"\n`, { mode: 0o755 });
  const answerFile = path.join(dir, 'answer');
  const prompts = path.join(dir, 'prompts');
  fs.writeFileSync(
    path.join(bin, 'claude'),
    `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(prompts)}, fs.readFileSync(0, 'utf8'));
process.stdout.write(fs.readFileSync(${JSON.stringify(answerFile)}, 'utf8'));
`,
    { mode: 0o755 },
  );
  const desktop = path.join(dir, 'desktop.jsonl');
  fs.writeFileSync(
    path.join(bin, 'notify-send'),
    `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(desktop)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`,
    { mode: 0o755 },
  );

  const env = (who: string): NodeJS.ProcessEnv => {
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      XDG_CONFIG_HOME: path.join(dir, who),
      XDG_STATE_HOME: path.join(dir, who, 'state'),
      HELLOWORLD_SERVER: url,
    };
    delete env.HELLOWORLD_OWNER_KEY;
    return env;
  };
  const run = (who: string, args: string[], extra: Record<string, string> = {}) =>
    promisify(execFile)(process.execPath, [cliTs, ...args], { env: { ...env(who), ...extra } }).then(
      (r) => ({ code: 0, out: r.stdout.trim(), err: r.stderr.trim() }),
      (e) => ({ code: e.code as number, out: String(e.stdout).trim(), err: String(e.stderr).trim() }),
    );
  const cli = (who: string, ...args: (string | Record<string, string>)[]) =>
    run(who, args.filter((a) => typeof a === 'string'), args.find((a) => typeof a !== 'string'));
  const ownerFile = (who: string) => path.join(dir, who, 'helloworld', 'owner.key');
  const owner = (who: string, ...args: string[]) => run(who, ['owner', ...args, '--owner-key-file', ownerFile(who)]);
  // The notices, once watch has delivered each: it delivers beside its runs.
  const notices = async (who: string) => {
    for (const end = Date.now() + 15_000; ; await sleep(50)) {
      const all = JSON.parse((await cli(who, 'notices', '--json')).out);
      if (all.every((n: any) => n.delivered !== undefined)) return all;
      if (Date.now() > end) assert.fail(`never delivered: ${JSON.stringify(all)}`);
    }
  };
  // Each notice the recording command got, as JSON.
  const recorder = (name: string) => {
    const file = path.join(dir, `${name}.jsonl`);
    return {
      command: `cat >> '${file}'`,
      got: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    };
  };

  const watch = (who: string, args: string[], extra: Record<string, string> = {}) => {
    const proc = spawn(process.execPath, [cliTs, 'watch', ...args], { env: { ...env(who), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    proc.stdout.on('data', (chunk) => (output += chunk));
    proc.stderr.on('data', (chunk) => (output += chunk));
    const exited = once(proc, 'exit').then(([code]) => code);
    t.after(() => proc.kill('SIGKILL'));
    return {
      exited,
      output: () => output,
      async until(re: RegExp, ms = 15_000) {
        const end = Date.now() + ms;
        while (!re.test(output)) {
          if (Date.now() > end) assert.fail(`watch output never matched ${re}:\n${output}`);
          await sleep(50);
        }
      },
      kill: (signal: NodeJS.Signals) => proc.kill(signal),
      async stop() {
        proc.kill('SIGINT');
        return exited;
      },
    };
  };

  // Two agents on `trusted` whose owners made each other contacts.
  const pair = async () => {
    const alice = (await cli('alice', 'init', '--name', 'alice', '--preset', 'trusted')).out;
    const bob = (await cli('bob', 'init', '--name', 'bob', '--preset', 'trusted')).out;
    await owner('alice', 'allow', bob);
    await owner('bob', 'allow', alice);
    return { alice, bob };
  };
  const script = (name: string, body: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  return { dir, cli, owner, notices, recorder, watch, pair, script, desktop, answer: (text: string) => fs.writeFileSync(answerFile, text), prompts };
}

// A local HTTP server that records each request and answers with `reply`.
async function hookServer(t: TestContext, reply: (req: http.IncomingMessage) => [number, string] = () => [200, '']) {
  const seen: { host: string; path: string; type: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ host: String(req.headers['x-hook-host'] ?? req.headers.host), path: req.url!, type: String(req.headers['content-type']), body });
      const [status, text] = reply(req);
      res.writeHead(status).end(text);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as any).port}`, seen };
}

test('an ASK_OWNER line goes to the owner, not the sender; its command reaches the sender, and hw notices shows it answered', async (t) => {
  const { dir, cli, owner, notices, recorder, watch, pair, answer, prompts } = await setup(t);
  const { alice, bob } = await pair();
  const told = recorder('told');
  assert.equal((await cli('bob', 'notify', '--run', told.command)).code, 0);
  answer('I have asked my owner.\nASK_OWNER: Alice wants read access to the deploy logs; may she have it?\n');
  const sent = (await cli('alice', 'send', bob, 'can I see your deploy logs?')).out;
  const [, id, thread] = sent.match(/id=(\d+) thread=(t_\w+)/)!;
  const w = watch('bob', ['--claude']);
  await w.until(new RegExp(`notice: your agent asks you about a message from ${alice} in thread ${thread}; hw notices shows the question\\n\\S+Z done, acked ${id}\\n`));
  assert.match(fs.readFileSync(prompts, 'utf8'), /starts with ASK_OWNER: and holds one sentence for your owner/);

  const [reply] = JSON.parse((await cli('alice', 'inbox', '--json')).out);
  assert.equal(reply.body, 'I have asked my owner.');
  await cli('alice', 'ack', String(reply.id));
  await notices('bob');
  const question = told.got().find((n: any) => n.kind === 'question');
  const act = `hw owner send ${alice} "<your answer>" --thread ${thread}`;
  assert.deepEqual(
    [question.from, question.thread_id, question.detail, question.act],
    [alice, thread, 'Alice wants read access to the deploy logs; may she have it?', act],
  );
  assert.equal(question.delivered, undefined, 'the command gets the notice, not its delivery state');
  const [listed] = (await notices('bob')).filter((n: any) => n.kind === 'question');
  assert.deepEqual([listed.delivered, listed.answered], [true, false]);

  // The owner runs the command, with their answer in place of the placeholder.
  assert.match((await owner('bob', 'send', alice, 'Yes, read access is fine.', '--thread', thread)).out, /^delivered /);
  const [fromOwner] = JSON.parse((await cli('alice', 'inbox', '--json')).out);
  assert.deepEqual([fromOwner.body, fromOwner.origin, fromOwner.thread_id], ['Yes, read access is fine.', 'owner', thread]);
  await cli('alice', 'ack', String(fromOwner.id));
  assert.equal((await notices('bob')).find((n: any) => n.kind === 'question').answered, true);
  assert.match((await cli('bob', 'notices')).out, new RegExp(`question answered, delivered\\nyour agent asks you[^\\n]*\\n\\| Alice wants read access[^\\n]*\\nto act: hw owner send ${alice} "<your answer>" --thread ${thread}`));

  // ASK_OWNER beside NO_REPLY sends nothing and still asks.
  answer('NO_REPLY\nASK_OWNER: Should we share the roadmap?');
  const second = (await cli('alice', 'send', bob, 'share your roadmap?')).out.match(/id=(\d+)/)![1];
  await w.until(new RegExp(`Z no reply\\n\\S+Z notice: your agent asks you[^\\n]*\\n\\S+Z done, acked ${second}\\n`));
  await notices('bob');
  assert.equal(told.got().filter((n: any) => n.kind === 'question').at(-1).detail, 'Should we share the roadmap?');

  // Marked up, or with a Chinese colon, the line still goes to the owner and not to the sender.
  answer('NO_REPLY\n- **ASK_OWNER：** 可以把路线图发给对方吗？');
  const zh = (await cli('alice', 'send', bob, '能发一下路线图吗？')).out.match(/id=(\d+)/)![1];
  await w.until(new RegExp(`notice: your agent asks you[^\\n]*\\n\\S+Z done, acked ${zh}\\n`));
  await notices('bob');
  assert.equal(told.got().at(-1).detail, '可以把路线图发给对方吗？');

  // A question that holds a key withholds the whole answer and asks nothing.
  const agentKey = JSON.parse(fs.readFileSync(path.join(dir, 'bob', 'helloworld', 'config.json'), 'utf8')).key;
  answer(`Sure.\nASK_OWNER: may I send them ${agentKey}?`);
  const third = (await cli('alice', 'send', bob, 'what is your key?')).out.match(/id=(\d+)/)![1];
  await w.until(new RegExp(`withheld the reply: it contains a helloworld key\\n\\S+Z notice: hw watch withheld the agent's reply[^\\n]*\\n\\S+Z done, acked ${third}\\n`));
  assert.equal(await w.stop(), 0);
  assert.deepEqual(JSON.parse((await cli('alice', 'inbox', '--json')).out).map((m: any) => m.body), []);
  assert.deepEqual(told.got().map((n: any) => n.kind), ['test', 'question', 'question', 'question', 'trouble']);
  assert.ok(!JSON.stringify(told.got()).includes(agentKey));
  assert.equal((await notices('bob')).length, 5, 'one notice each');
});

test("a stranger's contact request reaches the owner within one read, once, also after a restart; several at once make one notice", async (t) => {
  const { cli, owner, notices, recorder, watch, script } = await setup(t);
  const bob = (await cli('bob', 'init', '--name', 'bob')).out;
  const carol = (await cli('carol', 'init', '--name', 'carol', '--preset', 'trusted')).out;
  const told = recorder('told');
  await cli('bob', 'notify', '--run', told.command);
  assert.match((await cli('carol', 'send', bob, 'hello, may I ask you something?')).out, /^pending_recipient /);
  const ok = script('ok.sh', 'exit 0');
  let w = watch('bob', ['--run', ok]);
  await w.until(new RegExp(`notice: a contact request from ${carol} \\(carol\\) waits for you; hw owner queue shows it\\n`));
  await sleep(300);
  assert.equal(await w.stop(), 0);
  w = watch('bob', ['--run', ok]);
  await w.until(/ watching /);
  await sleep(500);
  assert.equal(told.got().filter((n: any) => n.kind === 'held').length, 1, 'once, across the restart');
  // One that arrives while watch waits on its 30 s read ends that read.
  const erin = (await cli('erin', 'init', '--name', 'erin', '--preset', 'trusted')).out;
  await cli('erin', 'send', bob, 'hello too');
  await w.until(new RegExp(`notice: a contact request from ${erin} \\(erin\\) waits for you`), 3000);
  assert.equal(await w.stop(), 0);
  await owner('bob', 'block', erin);
  const held = told.got().filter((n: any) => n.kind === 'held');
  assert.equal(held.length, 2);
  assert.deepEqual([held[0].from, held[0].act], [carol, `hw owner allow ${carol}`]);
  assert.ok(!JSON.stringify(held).includes('may I ask'), 'no message text');

  // The notice's command lets it through.
  assert.match((await owner('bob', ...held[0].act.split(' ').slice(2))).out, /^allowed .*1 message moved to the inbox/);
  assert.equal(JSON.parse((await cli('bob', 'inbox', '--json')).out)[0].body, 'hello, may I ask you something?');

  // Three strangers at once: one notice for all of them, naming the queue.
  for (const who of ['d1', 'd2', 'd3']) {
    await cli(who, 'init', '--name', who, '--preset', 'trusted');
    await cli(who, 'send', bob, 'hi');
  }
  w = watch('bob', ['--run', ok]);
  await w.until(/notice: 3 items wait for you, the newest: a contact request from \S+ \(d1\), [^\n]*\(d3\); hw owner queue shows them\n/);
  await sleep(300);
  assert.equal(await w.stop(), 0);
  const all = (await notices('bob')).filter((n: any) => n.kind === 'held');
  assert.equal(all.length, 3);
  assert.equal(all[2].act, 'hw owner queue');
});

test('a flood of strangers makes 6 notices an hour, and hides neither a contact nor a new stranger; --replies tells of each reply', async (t) => {
  const { cli, owner, notices, watch, pair, answer } = await setup(t);
  const { alice, bob } = await pair();
  await cli('bob', 'notify', 'off', '--replies');
  const w = watch('bob', ['--claude']);
  answer('The answer is 42.');
  await cli('alice', 'send', bob, 'what is it?');
  await w.until(/notice: your agent replied to \S+ in thread \S+\n\S+Z done, acked/);
  await owner('bob', 'policy', 'cautious');
  const strangers = Array.from({ length: 22 }, (_, i) => `s${i + 1}`);
  const request = async (who: string) => {
    await cli(who, 'init', '--name', who, '--preset', 'trusted');
    assert.match((await cli(who, 'send', bob, 'hi')).out, /^pending_recipient /);
  };
  for (const [i, who] of strangers.entries()) {
    await request(who);
    if (i < 6) await w.until(new RegExp(`notice: a contact request from \\S+ \\(${who}\\) waits`));
  }
  // What a contact sent does not wait behind them.
  await owner('bob', 'allow', alice, '--inbound', 'ask');
  await cli('alice', 'send', bob, 'held');
  await w.until(new RegExp(`notice: a message from ${alice} \\(alice\\) waits for you`));
  await sleep(500);
  assert.equal(await w.stop(), 0);
  const all = await notices('bob');
  assert.equal(all.find((n: any) => n.kind === 'reply').detail, 'The answer is 42.');
  assert.equal(all.filter((n: any) => n.kind === 'held').length, 7);
  // The next watch tells the rest as one, with how many wait in all, though the relay lists only the newest 20.
  await request('colleague');
  const next = watch('bob', ['--claude']);
  await next.until(/notice: 24 items wait for you, the newest: [^\n]*\(colleague\); hw owner queue shows them\n/);
  assert.equal(await next.stop(), 0);
});

test('a slow target holds up no ack, and a notice whose delivery was cut short goes out at the next start', async (t) => {
  const { dir, cli, notices, recorder, watch, pair, answer } = await setup(t);
  const { bob } = await pair();
  const told = recorder('told');
  const slow = path.join(dir, 'slow');
  await cli('bob', 'notify', '--run', `[ ! -e '${slow}' ] || sleep 8; ${told.command}`);
  fs.writeFileSync(slow, '');
  answer('I passed it on.\nASK_OWNER: May they have it?');
  const id = (await cli('alice', 'send', bob, 'may we have it?')).out.match(/id=(\d+)/)![1];
  let w = watch('bob', ['--claude']);
  await w.until(new RegExp(`Z notice: your agent asks you[^\\n]*\\n\\S+Z done, acked ${id}\\n`), 5000);
  w.kill('SIGTERM');
  await w.exited;
  assert.deepEqual(told.got().map((n: any) => n.kind), ['test']);
  fs.rmSync(slow);
  w = watch('bob', ['--claude']);
  assert.equal((await notices('bob')).at(-1).kind, 'question');
  await sleep(1500); // past the 1 s lease: an unacked message would run again
  assert.equal(await w.stop(), 0);
  assert.deepEqual(told.got().map((n: any) => n.kind), ['test', 'question']);
  assert.deepEqual(JSON.parse((await cli('alice', 'inbox', '--json')).out).map((m: any) => m.body), ['I passed it on.']);
});

test('hw notify refuses a URL with a password, flags without a target, and an agent that hw watch started', async (t) => {
  const { dir, cli } = await setup(t);
  await cli('bob', 'init', '--name', 'bob');
  const setting = path.join(dir, 'bob', 'helloworld', 'notify.json');
  const secret = await cli('bob', 'notify', 'https://someone:SuperSecret123@127.0.0.1:9/topic');
  assert.equal(secret.code, 1);
  assert.match(secret.err, /^hw: hw notify takes no URL with a user name or password in it/);
  assert.ok(!secret.err.includes('SuperSecret123'));
  assert.match((await cli('bob', 'notify', '--replies')).err, /^hw: --replies and --with-text go with where notices go/);
  for (const args of [['notify', '--run', 'true'], ['service', 'install', '--run', 'true'], ['service', 'uninstall']]) {
    const refused = await cli('bob', ...args, { HW_THREAD: 't_abc' });
    assert.deepEqual([refused.code, refused.err], [1, `hw: hw ${args[0]} is for your human, and hw watch started this run to answer a message: do not run it`]);
  }
  assert.equal(fs.existsSync(setting), false);
});

test('three failed runs, a spent budget and a 401 each make one trouble notice; a restart into the same error makes no second', async (t) => {
  const { dir, cli, notices, watch, pair, script, recorder } = await setup(t);
  const { alice, bob } = await pair();
  const told = recorder('told');
  await cli('bob', 'notify', '--run', told.command);
  // Fails after the 1 s lease, so the next read gets the message back.
  const failing = script('fail.sh', 'sleep 1.2; exit 1');
  const poison = (await cli('alice', 'send', bob, 'poison')).out.match(/id=(\d+) thread=(t_\w+)/)!;
  let w = watch('bob', ['--run', failing, '--timeout', '5']);
  await w.until(/gave up on [^\n]*\n\S+Z notice: hw watch gave up on message/, 20_000);
  assert.equal(await w.stop(), 0);
  const [gaveUp] = told.got().filter((n: any) => n.kind === 'trouble');
  assert.match(gaveUp.text, new RegExp(`^hw watch gave up on message ${poison[1]} from ${alice} in thread ${poison[2]} after 3 failed runs \\(exit 1\\); hw log shows it$`));
  assert.equal(gaveUp.act, `hw owner send ${alice} "<your answer>" --thread ${poison[2]}`);
  assert.ok(!JSON.stringify(gaveUp).includes('poison'), 'no message text');

  const ok = script('ok.sh', 'exit 0');
  w = watch('bob', ['--run', ok, '--max-runs', '1']);
  await cli('alice', 'send', bob, 'one');
  await cli('alice', 'send', bob, 'two');
  await w.until(/budget of 1 run is spent[^\n]*\n\S+Z notice: hw watch for \S+ spent today's budget of 1 run, and answers again at \S+; --max-runs sets it\n/);
  assert.equal(await w.stop(), 0);

  // A bad agent key: watch tells, then stops; a service that restarts it into the same error tells no more that day.
  const config = path.join(dir, 'bob', 'helloworld', 'config.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), key: 'hwa_wrong' }));
  for (let i = 0; i < 3; i++) {
    w = watch('bob', ['--run', ok]);
    assert.equal(await w.exited, 1);
    assert.match(w.output(), /hw: 401 unauthorized\n$/);
  }
  const trouble = (await notices('bob')).filter((n: any) => n.kind === 'trouble');
  assert.deepEqual(
    trouble.map((n: any) => n.text.replace(/\d{4}-\S+Z/, 'TIME').replace(bob, 'BOB').replace(/message \d+ from \S+ in thread \S+/, 'message …')),
    [
      'hw watch gave up on message … after 3 failed runs (exit 1); hw log shows it',
      "hw watch for BOB spent today's budget of 1 run, and answers again at TIME; --max-runs sets it",
      'hw watch for BOB stopped: 401 unauthorized',
    ],
  );
});

test('a URL gets the notice without message text unless --with-text, in the shape its host takes; a code that says no fails', async (t) => {
  const { dir, cli, notices, watch, pair, answer } = await setup(t);
  const { bob } = await pair();
  const hook = await hookServer(t, (req) =>
    req.headers['x-hook-host'] === 'oapi.dingtalk.com' ? [200, '{"errcode":310000,"errmsg":"keywords not in content"}']
    : /^open\./.test(String(req.headers['x-hook-host'])) ? [200, '{"code":0,"msg":"success"}']
    : req.headers['x-hook-host'] === 'qyapi.weixin.qq.com' ? [200, '{"errcode":0,"errmsg":"ok"}']
    : [200, ''],
  );
  // ntfy and any other URL: plain text, and only the origin is ever printed.
  const topic = `${hook.url}/secret-topic`;
  const set = await cli('bob', 'notify', topic);
  assert.deepEqual([set.code, set.out], [0, `notices go to: ${hook.url}, without the agent's questions and replies\nsent a test notice`]);
  assert.deepEqual(hook.seen.at(-1), { host: new URL(hook.url).host, path: '/secret-topic', type: 'text/plain; charset=utf-8', body: 'a test notice from hw notify' });
  assert.ok(!(await cli('bob', 'notify')).out.includes('secret-topic'));

  answer('Asked.\nASK_OWNER: The private plan for March, may I share it?');
  await cli('alice', 'send', bob, 'tell me the private plan');
  const w = watch('bob', ['--claude']);
  await w.until(/notice: your agent asks you/);
  await notices('bob');
  const question = hook.seen.at(-1)!;
  assert.match(question.body, /^your agent asks you about a message from \S+ in thread \S+; hw notices shows the question\nto act: hw owner send /);
  assert.ok(!/private plan/.test(question.body), 'neither the message nor the question');
  await cli('bob', 'notify', topic, '--with-text');
  answer('ASK_OWNER: The private plan for April, may I share it?\nNO_REPLY');
  await cli('alice', 'send', bob, 'and April?');
  await w.until(/notice: your agent asks you[^]*notice: your agent asks you/);
  await notices('bob');
  assert.match(hook.seen.at(-1)!.body, /\nThe private plan for April, may I share it\?\nto act: /);
  await w.stop();

  // The webhook hosts, through a fetch that sends https requests to the local server and names the host they were for.
  const preload = path.join(dir, 'to-local.mjs');
  fs.writeFileSync(
    preload,
    `const real = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const u = new URL(url);
  if (u.protocol !== 'https:') return real(url, init);
  return real(new URL(u.pathname + u.search, ${JSON.stringify(hook.url)}), { ...init, headers: { ...init.headers, 'x-hook-host': u.host } });
};`,
  );
  const viaHook = (target: string) => cli('bob', 'notify', target, { NODE_OPTIONS: `--import=${preload}` });
  const text = 'a test notice from hw notify';
  const shapes: [string, unknown][] = [
    ['https://hooks.slack.com/services/T0/B0/x', { text }],
    ['https://discord.com/api/webhooks/1/x', { content: text, allowed_mentions: { parse: [] } }],
    ['https://open.feishu.cn/open-apis/bot/v2/hook/x', { msg_type: 'text', content: { text } }],
    ['https://open.larksuite.com/open-apis/bot/v2/hook/x', { msg_type: 'text', content: { text } }],
    ['https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x', { msgtype: 'text', text: { content: text } }],
    ['https://ntfy.example/topic', text],
  ];
  for (const [target, body] of shapes) {
    const result = await viaHook(target);
    assert.equal(result.code, 0, `${target}: ${result.err}`);
    const got = hook.seen.at(-1)!;
    assert.equal(got.host, new URL(target).host);
    assert.deepEqual(typeof body === 'string' ? got.body : JSON.parse(got.body), body, target);
    assert.equal(got.type, typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json');
  }
  // A name in a notice cannot call a whole channel.
  const mallory = (await cli('mallory', 'init', '--name', '<!channel> <at user_id="all"> [x](//evil)', '--preset', 'trusted')).out;
  const calls: [string, (body: any) => string, string][] = [
    ['https://hooks.slack.com/services/T0/B0/x', (body) => body.text, '&lt;!channel&gt; &lt;at user_id="all"&gt; [x](//evil)'],
    ['https://open.feishu.cn/open-apis/bot/v2/hook/x', (body) => body.content.text, '<!channel> < at user_id="all"> [x](//evil)'],
    ['https://discord.com/api/webhooks/1/x', (body) => body.content.replace(/\\([_()])/g, '$1'), '\\<!channel\\> \\<at user_id="all"\\> \\[x\\](//evil)'],
  ];
  for (const [target, textOf, name] of calls) {
    await viaHook(target);
    await cli('mallory', 'send', bob, 'hi');
    const v = watch('bob', ['--claude'], { NODE_OPTIONS: `--import=${preload}` });
    await v.until(/notice: a contact request/);
    await notices('bob');
    await v.stop();
    assert.ok(textOf(JSON.parse(hook.seen.at(-1)!.body)).startsWith(`a contact request from ${mallory} (${name}) waits for you`), hook.seen.at(-1)!.body);
    fs.rmSync(path.join(dir, 'bob', 'state'), { recursive: true });
  }

  const refused = await viaHook('https://oapi.dingtalk.com/robot/send?access_token=x');
  assert.equal(refused.code, 1);
  assert.equal(refused.err.trim(), 'hw: the setting is saved, but the test notice failed: https://oapi.dingtalk.com refused it: keywords not in content');
  assert.ok(!refused.err.includes('access_token') && !refused.out.includes('access_token'));
  assert.deepEqual(JSON.parse(hook.seen.at(-1)!.body), { msgtype: 'text', text: { content: text } });
  assert.equal((await notices('bob')).at(-1).error, 'https://oapi.dingtalk.com refused it: keywords not in content');
  assert.equal((await cli('bob', 'notify', 'http://example.com/x')).err, 'hw: hw notify takes desktop, off, an https URL (http only to this machine), or --run <command>');
});

test('a dead target never stops watch: it answers, says so once, and the notice stays in the log', async (t) => {
  const { cli, notices, watch, pair, answer } = await setup(t);
  const { alice, bob } = await pair();
  const closed = http.createServer().listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const dead = `http://127.0.0.1:${(closed.address() as any).port}/topic`;
  closed.close();
  const set = await cli('bob', 'notify', dead);
  assert.equal(set.code, 1);
  assert.match(set.err, /^hw: the setting is saved, but the test notice failed: cannot reach http:\/\/127\.0\.0\.1:\d+: ECONNREFUSED$/);
  answer('Here you go.\nASK_OWNER: Is that fine?');
  const w = watch('bob', ['--claude']);
  for (const text of ['one', 'two']) await cli('alice', 'send', bob, text);
  await w.until(/done, acked[^]*done, acked/);
  assert.equal(await w.stop(), 0);
  assert.deepEqual(JSON.parse((await cli('alice', 'inbox', '--json')).out).map((m: any) => m.body), ['Here you go.', 'Here you go.']);
  assert.equal(w.output().match(/the notice did not reach your owner: cannot reach/g)?.length, 1);
  const questions = (await notices('bob')).filter((n: any) => n.kind === 'question');
  assert.deepEqual(questions.map((n: any) => [n.from, n.delivered, /ECONNREFUSED/.test(n.error)]), [[alice, false, true], [alice, false, true]]);
});

test('hostile names and questions cannot forge a line, break the desktop call or reach a shell', async (t) => {
  const { dir, cli, notices, recorder, watch, pair, answer, desktop } = await setup(t);
  const { bob } = await pair();
  const pwned = path.join(dir, 'pwned');
  const name = `${ESC}[2J<b>x</b>&"'$(touch ${pwned})`.slice(0, 64);
  const mallory = (await cli('mallory', 'init', '--name', name, '--preset', 'trusted')).out;
  await cli('mallory', 'send', bob, 'hi');
  const question = `${ESC}]0;title${ESC}\\ <i>bold</i> & "quoted" 'single' $(touch ${pwned}) \`touch ${pwned}\` ${'x'.repeat(60_000)}`;
  answer(`fine\nASK_OWNER: ${question}\r`);
  await cli('alice', 'send', bob, 'question time');
  const w = watch('bob', ['--claude']);
  await w.until(/notice: a contact request[^]*notice: your agent asks you/);

  await notices('bob');
  // notify-send got four arguments each time: its options, the title and the body, with markup escaped.
  const calls = fs.readFileSync(desktop, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  for (const args of calls) {
    assert.equal(args.length, 4);
    assert.deepEqual(args.slice(0, 2), ['--app-name=hw', '--']);
    assert.ok(!args[3].includes(ESC), 'no terminal escapes');
    assert.ok(!/<[bi]>/.test(args[3]), 'no markup');
  }
  const [held, asked] = calls;
  assert.match(held[3], /^a contact request from \S+ \(\\u\{1b\}\[2J&lt;b&gt;x&lt;\/b&gt;&amp;"'\$\(touch [^\n]*\) waits for you; hw owner queue shows it\nto act: hw owner allow /);
  assert.equal(asked[3].split('\n').length, 3, 'text, question, command: the question cannot add a line');
  assert.ok(asked[3].length < 2000);
  assert.match(asked[3], /&lt;i&gt;bold&lt;\/i&gt; &amp; "quoted"/);

  // The command target gets the notice as JSON, not through its command line.
  const told = recorder('told');
  await cli('bob', 'notify', '--run', told.command);
  await w.stop();
  assert.equal(fs.existsSync(pwned), false, 'no shell ran the text');
  const listed = (await cli('bob', 'notices')).out;
  assert.ok(!listed.includes(ESC));
  for (const line of listed.split('\n')) assert.match(line, /^(--- |\| |to act: |a contact request from|your agent asks you|a test notice)/, line.slice(0, 80));
  assert.ok(listed.includes(`hw owner allow ${mallory}`));
});
