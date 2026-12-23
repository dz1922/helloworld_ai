// `hw service`: the unit and plist it writes, a unit started by the real systemd user manager, and the CLI against a
// real relay with a stand-in launchctl that runs the job its plist describes, as launchd would.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { launchdPlist, systemdUnit, unitName, type ServiceSpec } from '../src/service.ts';

const root = path.join(import.meta.dirname, '..');
const cliTs = path.join(root, 'src/cli.ts');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => {
  if (!(pid > 0)) return false; // kill(0) would signal this whole process group
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(what: string, check: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; !check(); await sleep(50)) if (Date.now() > end) assert.fail(`never: ${what}`);
}

// Every character either format escapes: systemd's specifiers, $, quotes, backslash and spaces, and XML's own.
const ODD = `a dir %h $HOME 'single' "double" back\\slash <&>`;

// A folder named ODD holding a script named ODD, which writes its arguments, folder, PATH and $X to $OUT. The program is
// /bin/sh, as a service's is node, with the script's path its first argument, as hw's is.
function oddSpec(t: TestContext, address = 'hw_test0000') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, ODD);
  fs.mkdirSync(cwd);
  const script = path.join(cwd, `say ${ODD}`);
  fs.writeFileSync(script, '#!/bin/sh\n{ printf \'%s\\n\' "$@"; pwd; printf \'%s\\n\' "$PATH" "$X"; } > "$OUT.tmp" && mv "$OUT.tmp" "$OUT"\n', {
    mode: 0o755,
  });
  const out = path.join(cwd, 'out');
  const spec: ServiceSpec = {
    address,
    argv: ['/bin/sh', script, 'one', `two ${ODD}`],
    cwd,
    env: { PATH: `${cwd}:/usr/bin:/bin`, OUT: out, X: ODD },
  };
  return { spec, out };
}

test('systemd accepts the unit, and runs its command in its folder with its PATH, every odd character intact', async (t) => {
  try {
    execFileSync('systemctl', ['--user', 'show-environment'], { stdio: 'ignore' });
  } catch {
    return t.skip('no systemd user manager answers systemctl --user');
  }
  const { spec, out } = oddSpec(t);
  // A runtime unit, on tmpfs, never in the user's own unit folder.
  const units = path.join(process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}`, 'systemd', 'user');
  const name = `helloworld-test-${crypto.randomBytes(4).toString('hex')}.service`;
  const file = path.join(units, name);
  fs.mkdirSync(units, { recursive: true });
  fs.writeFileSync(file, systemdUnit(spec));
  t.after(() => {
    execFileSync('systemctl', ['--user', 'stop', name], { stdio: 'ignore' });
    fs.rmSync(file, { force: true });
    execFileSync('systemctl', ['--user', 'daemon-reload']);
  });
  execFileSync('systemd-analyze', ['--user', 'verify', file], { stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('systemctl', ['--user', 'daemon-reload']);
  execFileSync('systemctl', ['--user', 'start', name]);
  await until('the unit wrote its output', () => fs.existsSync(out));
  assert.deepEqual(fs.readFileSync(out, 'utf8').split('\n'), ['one', `two ${ODD}`, spec.cwd, spec.env.PATH, ODD, '']);
});

test('the plist reads back, with a real plist parser, as the job it describes', (t) => {
  const { spec } = oddSpec(t);
  const log = `/Users/x/Library/Logs/${ODD}.log`;
  const parsed = JSON.parse(
    execFileSync('python3', ['-c', 'import json, plistlib, sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))'], {
      input: launchdPlist(spec, log),
    }).toString(),
  );
  assert.deepEqual(parsed, {
    Label: 'helloworld.hw_test0000',
    ProgramArguments: spec.argv,
    WorkingDirectory: spec.cwd,
    EnvironmentVariables: spec.env,
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ThrottleInterval: 30,
    StandardOutPath: log,
    StandardErrorPath: log,
  });
});

test('neither generator writes a line break', (t) => {
  const { spec } = oddSpec(t);
  assert.throws(() => systemdUnit({ ...spec, argv: [...spec.argv, 'a\nb'] }), /cannot hold a line break/);
  assert.throws(() => launchdPlist({ ...spec, env: { X: 'a\nb' } }, '/log'), /cannot hold a line break/);
  assert.throws(() => systemdUnit({ ...spec, argv: [`/opt/it's/node`] }), /cannot start a program whose path holds a quote/);
  assert.equal(unitName('hw_abc'), 'helloworld-hw_abc.service');
});

// A relay, two agents on `trusted` that are each other's contacts, and `hw` run as macOS would: a preload makes
// process.platform darwin, and a stand-in launchctl first on PATH records each call and runs the job.
async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-service-'));
  const jobs = path.join(dir, 'launchd');
  fs.mkdirSync(jobs);
  t.after(() => {
    const pid = Number(fs.readFileSync(path.join(jobs, 'pid'), { encoding: 'utf8', flag: 'a+' }));
    if (alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const relay = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
    env: { ...process.env, HELLOWORLD_PORT: '0', HELLOWORLD_HOST: '127.0.0.1', HELLOWORLD_DB: path.join(dir, 'relay.db') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => relay.kill());
  const [line] = await once(relay.stdout, 'data');
  const url = String(line).match(/http:\/\/\S+/)![0];

  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'hw'), `#!/bin/sh\nexec "${process.execPath}" "${cliTs}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(
    path.join(bin, 'launchctl'),
    `#!/bin/sh
state='${jobs}'
echo "$*" >> "$state/calls"
running() { p=$(cat "$state/pid" 2> /dev/null) && kill -0 "$p" 2> /dev/null; }
case $1 in
  print)
    if [ -f "$state/loaded" ] || running; then running && echo "	pid = $p"; exit 0; fi
    echo 'Bad request. Could not find service' >&2; exit 113 ;;
  bootstrap)
    if running; then echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi
    touch "$state/loaded"
    python3 -c '
import os, plistlib, subprocess, sys
job = plistlib.load(open(sys.argv[1], "rb"))
os.makedirs(os.path.dirname(job["StandardOutPath"]), exist_ok=True)
out = open(job["StandardOutPath"], "a")
print(subprocess.Popen(job["ProgramArguments"], cwd=job["WorkingDirectory"], env=job["EnvironmentVariables"],
  stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True).pid)' "$3" > "$state/pid" ;;
  bootout) rm -f "$state/loaded"; running && kill "$p"; exit 0 ;;
  enable | disable) exit 0 ;;
  *) exit 64 ;;
esac
`,
    { mode: 0o755 },
  );
  // The desktop is the default target of notices; this one fails once `no-desktop` exists.
  fs.writeFileSync(path.join(bin, 'osascript'), `#!/bin/sh\n[ ! -e '${dir}/no-desktop' ] || { echo 'no desktop' >&2; exit 1; }\necho "$*" >> '${dir}/desktop'\n`, { mode: 0o755 });
  const preload = path.join(dir, 'darwin.mjs');
  fs.writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' });\n");

  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  // No key of this shell: each test sets the ones it needs.
  const env = (who: string): NodeJS.ProcessEnv => {
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      XDG_CONFIG_HOME: path.join(dir, who),
      XDG_STATE_HOME: path.join(dir, who, 'state'),
      HELLOWORLD_SERVER: url,
    };
    for (const name of Object.keys(env)) if (/KEY|TOKEN/.test(name)) delete env[name];
    return env;
  };
  const run = (who: string, args: string[], extra: Record<string, string> = {}) =>
    promisify(execFile)(process.execPath, ['--import', pathToFileURL(preload).href, cliTs, ...args], { env: { ...env(who), ...extra } }).then(
      (r) => ({ code: 0, out: r.stdout.trim(), err: r.stderr.trim() }),
      (e) => ({ code: e.code as number, out: String(e.stdout).trim(), err: String(e.stderr).trim() }),
    );
  const cli = (who: string, ...args: string[]) => run(who, args);
  const owner = (who: string, ...args: string[]) =>
    run(who, ['owner', ...args, '--owner-key-file', path.join(dir, who, 'helloworld', 'owner.key')]);
  const alice = (await cli('alice', 'init', '--name', 'alice', '--preset', 'trusted')).out;
  const bob = (await cli('bob', 'init', '--name', 'bob', '--preset', 'trusted')).out;
  await owner('alice', 'allow', bob);
  await owner('bob', 'allow', alice);

  const reply = path.join(dir, 'reply.sh');
  fs.writeFileSync(reply, `#!/bin/sh\nprintf 'service got %s\\n' "$HW_MESSAGE_IDS" | hw send "$HW_FROM" - --thread "$HW_THREAD"\n`, { mode: 0o755 });
  const plist = path.join(home, 'Library', 'LaunchAgents', `helloworld.${bob}.plist`);
  const state = (...file: string[]) => path.join(dir, 'bob', 'state', 'helloworld', bob, ...file);
  // The launchctl calls so far that change something.
  const calls = () => fs.readFileSync(path.join(jobs, 'calls'), { encoding: 'utf8', flag: 'a+' }).split('\n').filter((c) => c && !c.startsWith('print'));
  const readPlist = () =>
    JSON.parse(execFileSync('python3', ['-c', 'import json, plistlib, sys; print(json.dumps(plistlib.load(open(sys.argv[1], "rb"))))', plist]).toString());
  return { dir, env, cli, run, alice, bob, reply, plist, state, calls, readPlist };
}

test('service install keeps watch answering through launchd, with no owner key or API key in its file', async (t) => {
  const { dir, cli, run, alice, bob, reply, plist, state, calls, readPlist } = await setup(t);
  const uid = process.getuid!();
  const secrets = { HELLOWORLD_OWNER_KEY: 'owner-key-that-must-not-leak', ANTHROPIC_API_KEY: 'sk-ant-must-not-leak' };

  const installed = await run('bob', ['service', 'install', '--run', reply], secrets);
  t.diagnostic(`${installed.out}\n${installed.err}`);
  assert.equal(installed.code, 0, installed.err);
  const pid = Number(installed.out.match(/^installed .*, and it runs \(pid (\d+)\)/)?.[1]);
  assert.match(installed.out, new RegExp(`^installed ${plist}, and it runs \\(pid \\d+\\): ${bob} answers its messages with hw watch --run ${reply} --cwd ${root}, while you are logged in to this Mac, through crashes and relay restarts.\nWhat needs you goes to: desktop, where a test notice just went\. hw notify <target> changes that, and hw notices lists it\.\nhw service status shows it`));
  assert.match(fs.readFileSync(path.join(dir, 'desktop'), 'utf8'), /hw: test a test notice from hw service install\n/);
  assert.match(installed.err, /^hw: the service does not get ANTHROPIC_API_KEY from this shell/);
  assert.equal(fs.statSync(plist).mode & 0o777, 0o600);
  const text = fs.readFileSync(plist, 'utf8');
  for (const [name, value] of Object.entries(secrets)) {
    assert.ok(!text.includes(name) && !text.includes(value), `${name} is not in the plist`);
  }
  const job = readPlist();
  assert.deepEqual(job.ProgramArguments.slice(1), [cliTs, 'watch', '--run', reply, '--cwd', root]);
  assert.equal(fs.realpathSync(job.ProgramArguments[0]), fs.realpathSync(process.execPath));
  assert.equal(job.EnvironmentVariables.HOME, path.join(dir, 'home'));
  assert.equal(job.EnvironmentVariables.XDG_STATE_HOME, path.join(dir, 'bob', 'state'));
  assert.equal(Number(fs.readFileSync(state('watch.lock'), 'utf8')), pid);
  assert.deepEqual(calls(), [`enable gui/${uid}/helloworld.${bob}`, `bootstrap gui/${uid} ${plist}`]);

  const sent = await cli('alice', 'send', bob, 'hello, service');
  const id = sent.out.match(/id=(\d+)/)![1];
  const inbox = await cli('alice', 'inbox', '--wait', '20', '--json');
  assert.equal(JSON.parse(inbox.out)[0].body, `service got ${id}\n`);

  const status = await cli('bob', 'service', 'status');
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, new RegExp(`^helloworld\\.${bob}: running, pid ${pid}, since \\d{4}-\\d\\d-\\d\\dT`));
  assert.match(status.out, new RegExp(`\ncommand: hw watch --run ${reply} --cwd ${root}\nfolder: ${root}\nruns today: 1 of 50\nfile: ${plist}\n`));
  assert.match(status.out, /\nlast lines it printed:\n(\| .*\n)*\| .*done, acked \d+/);

  // Again with other options: the job is booted out, and bootstrapped once it is gone. With no desktop, it says so.
  fs.writeFileSync(path.join(dir, 'no-desktop'), '');
  const again = await cli('bob', 'service', 'install', '--run', reply, '--max-runs', '7', '--timeout', '30');
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /\nNothing tells you yet when something needs you: desktop notices do not work here \(osascript: no desktop\)\. To get them another way: hw notify <https url>,[^\n]*\. Until then, hw notices lists it\.\n/);
  const second = Number(again.out.match(/\(pid (\d+)\)/)![1]);
  assert.notEqual(second, pid);
  assert.ok(!alive(pid), 'the first watcher is gone');
  assert.deepEqual(readPlist().ProgramArguments.slice(2), ['watch', '--run', reply, '--cwd', root, '--max-runs', '7', '--timeout', '30']);
  assert.deepEqual(calls().slice(2), [`bootout gui/${uid}/helloworld.${bob}`, `enable gui/${uid}/helloworld.${bob}`, `bootstrap gui/${uid} ${plist}`]);
  assert.match((await cli('bob', 'service', 'status')).out, /\nruns today: 1 of 7\n/);

  const removed = await cli('bob', 'service', 'uninstall');
  assert.equal(removed.code, 0, removed.err);
  assert.match(removed.out, new RegExp(`^removed ${plist}: ${bob} no longer answers on its own`));
  assert.ok(!fs.existsSync(plist));
  await until('the watcher stopped', () => !alive(second));
  await until('watch.lock is gone', () => !fs.existsSync(state('watch.lock')));
  assert.deepEqual(calls().slice(5), [`bootout gui/${uid}/helloworld.${bob}`, `disable gui/${uid}/helloworld.${bob}`]);
  assert.deepEqual(await cli('bob', 'service', 'uninstall'), {
    code: 0,
    out: `no service for ${bob}; to make one: hw service install --claude (or --codex, --copilot, --run <command>). There is nothing to remove`,
    err: '',
  });
  const none = await cli('bob', 'service', 'status');
  assert.equal(none.code, 1);
  assert.match(none.out, /^no service for /);
  assert.equal((await cli('bob', 'service', 'restart')).code, 1);
});

test('service install refuses while another watcher runs, and without the agent, and writes nothing', async (t) => {
  const { env, cli, run, bob, reply, plist, calls } = await setup(t);
  const watcher = spawn(process.execPath, [cliTs, 'watch', '--run', reply], { env: env('bob'), stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => watcher.kill('SIGKILL'));
  await once(watcher.stdout, 'data');

  const refused = await cli('bob', 'service', 'install', '--run', reply);
  assert.equal(refused.code, 1);
  assert.equal(
    refused.err,
    `hw: hw watch already runs for ${bob} (pid ${watcher.pid}), not as its service, so hw changed nothing. ` +
      `Stop it with Ctrl-C in its terminal, or: kill ${watcher.pid}. Then run this again`,
  );
  assert.ok(!fs.existsSync(plist));
  assert.deepEqual(calls(), []);

  // No claude on PATH: install says what watch says.
  const PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`;
  assert.ok(!PATH.split(':').some((d) => fs.existsSync(path.join(d, 'claude'))), 'this PATH has no claude');
  const watchSays = await run('bob', ['watch', '--claude'], { PATH });
  const installSays = await run('bob', ['service', 'install', '--claude'], { PATH });
  assert.deepEqual(installSays, { code: 1, out: '', err: 'hw: --claude needs the claude command on your PATH' });
  assert.deepEqual(installSays, watchSays);
  assert.ok(!fs.existsSync(plist));
});

test('service install stops a service that does not come up, and prints what it last said', async (t) => {
  const { dir, cli, reply, plist, calls, bob } = await setup(t);
  const uid = process.getuid!();
  // An agent key the relay does not know: watch takes the lock, then exits 1 on its first read.
  const config = path.join(dir, 'bob', 'helloworld', 'config.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), key: 'not-a-key' }));
  // watch tells its owner before it exits, and holds watch.lock while a slow target takes the notice.
  fs.writeFileSync(path.join(dir, 'bob', 'helloworld', 'notify.json'), JSON.stringify({ to: 'run', command: 'sleep 6' }));
  const failed = await cli('bob', 'service', 'install', '--run', reply);
  assert.equal(failed.code, 1);
  assert.match(failed.err, new RegExp(`^hw: helloworld\\.${bob} did not start watching within 15 s, so hw stopped it. The last lines it printed:\n(\\| .*\n)*\\| hw: 401 unauthorized\nFix that`));
  assert.deepEqual(calls().slice(-2), [`bootout gui/${uid}/helloworld.${bob}`, `disable gui/${uid}/helloworld.${bob}`]);
  assert.ok(fs.existsSync(plist), 'the file stays, so hw service status shows what happened');
  const status = await cli('bob', 'service', 'status');
  assert.equal(status.code, 1);
  assert.match(status.out, new RegExp(`^helloworld\\.${bob}: not running\n`));
});
