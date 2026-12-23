// Installs helloworld the way a user does, `curl -fsSL <relay>/install.sh | sh`, from a real relay process into
// temp dirs, then runs the installed `hw`.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const root = path.join(import.meta.dirname, '..');
const skill = fs.readFileSync(path.join(root, 'skills/helloworld/SKILL.md'), 'utf8');
const VERSION = /^hw (\(source checkout\)|[0-9a-f]{7,} \(\d{4}-\d{2}-\d{2}\))$/;

// src/cli.ts, or an installed hw, with the two stamps `git archive` writes for a release (see .gitattributes) set as a
// release of <rev> made at <at> has them.
type Release = { rev: string; at: string };
const stamped = (text: string, { rev, at }: Release) =>
  text
    .replace(/^const RELEASE = '.*';$/m, () => `const RELEASE = '${rev} (${at.slice(0, 10)})';`)
    .replace(/^const RELEASED_AT = '.*';$/m, () => `const RELEASED_AT = '${at}';`);

// A relay of this checkout, or with `release`, of a copy of src/ and skills/ stamped as that release.
async function setup(t: TestContext, release?: Release) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let src = path.join(root, 'src');
  if (release) {
    for (const sub of ['src', 'skills']) fs.cpSync(path.join(root, sub), path.join(dir, 'release', sub), { recursive: true });
    src = path.join(dir, 'release/src');
    fs.writeFileSync(path.join(src, 'cli.ts'), stamped(fs.readFileSync(path.join(src, 'cli.ts'), 'utf8'), release));
  }
  const server = spawn(process.execPath, [path.join(src, 'server.ts')], {
    env: { ...process.env, HELLOWORLD_PORT: '0', HELLOWORLD_HOST: '127.0.0.1', HELLOWORLD_DB: path.join(dir, 'relay.db') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  server.stderr.on('data', (chunk) => (serverErr += chunk));
  t.after(() => server.kill());
  const [line] = await once(server.stdout, 'data');
  const url = String(line).match(/http:\/\/\S+/)![0];

  // PATH without any `hw` already installed on this machine, which the installer would point out.
  const PATH = process.env.PATH!.split(':').filter((d) => !fs.existsSync(path.join(d, 'hw'))).join(':');
  const home = path.join(dir, 'home');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(home);
  // A clean environment: only PATH and HOME from the user, so no HELLOWORLD_* of this shell leaks in.
  const run = (file: string, args: string[], env: Record<string, string | undefined> = {}) =>
    promisify(execFile)(file, args, { env: { PATH, HOME: home, ...env } }).then(
      (r) => ({ code: 0, out: r.stdout.trim(), err: r.stderr.trim() }),
      (e) => ({ code: e.code as number, out: String(e.stdout).trim(), err: String(e.stderr).trim() }),
    );
  const install = (env: Record<string, string | undefined> = {}) =>
    run('sh', ['-c', 'curl -fsSL "$1/install.sh" | sh', 'sh', url], env);
  return { url, home, bin, PATH, run, install, serverErr: () => serverErr };
}

test('curl | sh installs hw and the skill, and the installed hw creates an account', async (t) => {
  const { url, home, bin, PATH: path0, run, install, serverErr } = await setup(t);

  const first = await install({ HW_INSTALL_DIR: bin });
  t.diagnostic(`$ curl -fsSL ${url}/install.sh | sh\n${first.out}\n${first.err}`);
  assert.equal(first.code, 0, first.err);
  const hw = path.join(bin, 'hw');
  assert.equal(fs.statSync(hw).mode & 0o777, 0o755);
  const skillFile = path.join(home, '.claude/skills/helloworld/SKILL.md');
  assert.equal(fs.readFileSync(skillFile, 'utf8'), skill);
  const lines = first.out.split('\n');
  assert.match(lines[0], new RegExp(`^installed ${VERSION.source.slice(1, -1)} at ${hw}$`));
  assert.deepEqual(lines.slice(1), [
    `installed the helloworld skill for Claude Code at ${skillFile}`,
    `other agents can read the skill at ${url}/skill.md`,
    `${bin} is not on your PATH; add it, for example in ~/.profile: export PATH="${bin}:$PATH"`,
    'next: hw init',
  ]);

  const PATH = `${bin}:${path0}`;
  const help = await run('hw', ['--help'], { PATH });
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /^usage: hw <command>\n/);
  const version = await run('hw', ['--version'], { PATH });
  assert.match(version.out, VERSION);
  // A CommonJS script, so Node 20 runs it before it could detect ES module syntax in an extensionless file.
  assert.deepEqual(await run(process.execPath, ['--no-experimental-detect-module', hw, '--version']), version);

  const config = { PATH, XDG_CONFIG_HOME: path.join(home, '.config') };
  const init = await run('hw', ['init', '--name', 'zed', '--server', url], config);
  assert.equal(init.code, 0, init.err);
  assert.match(init.out, /^hw_[a-z0-9]{8}$/);
  assert.match(init.err, /^owner key saved to [^\n]+\nencryption keys saved to [^\n]+$/);
  const whoami = await run('hw', ['whoami'], config);
  assert.deepEqual(whoami, { code: 0, out: whoami.out, err: '' });
  assert.match(whoami.out, new RegExp(`^${init.out} \\(zed\\)\\nkeys [0-9a-f]{4}(-[0-9a-f]{4}){3}$`));

  // Rerunning updates in place, says when the install dir is on PATH, and with an account, that whoami comes next.
  fs.writeFileSync(hw, 'broken');
  const again = await install({ HW_INSTALL_DIR: bin, PATH });
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, new RegExp(`\\n${bin} is on your PATH\\nnext: hw whoami \\(you already have an account\\)$`));
  // It looks where hw does: $XDG_CONFIG_HOME when set, else ~/.config.
  assert.match((await install({ HW_INSTALL_DIR: bin, PATH, XDG_CONFIG_HOME: path.join(home, 'elsewhere') })).out, /\nnext: hw init$/);
  fs.renameSync(path.join(home, '.config'), path.join(home, 'elsewhere'));
  assert.match((await install({ HW_INSTALL_DIR: bin, PATH, XDG_CONFIG_HOME: path.join(home, 'elsewhere') })).out, /\nnext: hw whoami \(you already have an account\)$/);
  assert.match((await install({ HW_INSTALL_DIR: bin, PATH })).out, /\nnext: hw init$/);
  fs.renameSync(path.join(home, 'elsewhere'), path.join(home, '.config'));
  assert.match((await run('hw', ['--version'], { PATH })).out, VERSION);
  assert.equal(fs.statSync(hw).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(bin), ['hw']); // no temp file left behind

  assert.equal(serverErr(), '', 'the relay starts and serves without warnings');
});

test('the skill goes to each of Claude Code, Codex and GitHub Copilot whose home folder exists', async (t) => {
  const { home, bin, install } = await setup(t);
  const skillFile = (agent: string) => path.join(home, agent, 'skills/helloworld/SKILL.md');
  fs.mkdirSync(path.join(home, '.codex'));
  fs.mkdirSync(path.join(home, '.copilot'));
  const result = await install({ HW_INSTALL_DIR: bin });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.out.split('\n').slice(1, 3), [
    `installed the helloworld skill for Codex at ${skillFile('.codex')}`,
    `installed the helloworld skill for GitHub Copilot at ${skillFile('.copilot')}`,
  ]);
  assert.equal(fs.readFileSync(skillFile('.codex'), 'utf8'), skill);
  assert.equal(fs.readFileSync(skillFile('.copilot'), 'utf8'), skill);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false, 'no Claude Code home, so no skill for it');

  fs.mkdirSync(path.join(home, '.claude'));
  const all = await install({ HW_INSTALL_DIR: bin });
  assert.equal(all.code, 0, all.err);
  assert.deepEqual(all.out.split('\n').slice(1, 4), [
    `installed the helloworld skill for Claude Code at ${skillFile('.claude')}`,
    `installed the helloworld skill for Codex at ${skillFile('.codex')}`,
    `installed the helloworld skill for GitHub Copilot at ${skillFile('.copilot')}`,
  ]);
  assert.equal(fs.readFileSync(skillFile('.claude'), 'utf8'), skill);
});

test('HW_NO_SKILL=1 skips the skill, and hw goes to ~/.local/bin by default', async (t) => {
  const { home, install } = await setup(t);
  fs.mkdirSync(path.join(home, '.codex'));
  fs.mkdirSync(path.join(home, '.copilot'));
  const result = await install({ HW_NO_SKILL: '1' });
  assert.equal(result.code, 0, result.err);
  assert.equal(fs.statSync(path.join(home, '.local/bin/hw')).mode & 0o777, 0o755);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
  assert.deepEqual(fs.readdirSync(path.join(home, '.codex')), []);
  assert.deepEqual(fs.readdirSync(path.join(home, '.copilot')), []);
  assert.match(result.out, /\nskipped the skill \(HW_NO_SKILL=1\)\n/);
});

test('without Node 20 the install stops before it writes anything', async (t) => {
  const { home, bin, PATH, install } = await setup(t);
  const fake = path.join(home, 'old-node');
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, 'node'), '#!/bin/sh\necho v18.19.0\n', { mode: 0o755 });
  const result = await install({ HW_INSTALL_DIR: bin, PATH: `${fake}:${PATH}` });
  assert.equal(result.code, 1);
  assert.equal(result.err, 'hw install: needs Node.js 20 or later, found v18.19.0: upgrade it from https://nodejs.org, then rerun this');
  assert.equal(fs.existsSync(bin), false);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
});

test('a released hw older than its relay says so on stderr, once a day, with the command that updates it', async (t) => {
  const relay = { rev: 'bbbbbbb', at: '2026-12-20T09:30:00+01:00' };
  const old = { rev: 'aaaaaaa', at: '2026-12-01T10:00:00Z' };
  const { url, home, bin, PATH: path0, run, install } = await setup(t, relay);
  assert.deepEqual(await (await fetch(`${url}/health`)).json(), {
    ok: true,
    release: 'bbbbbbb (2026-12-20)',
    released_at: '2026-12-20T09:30:00+01:00',
  });

  assert.equal((await install({ HW_INSTALL_DIR: bin })).code, 0);
  const hw = path.join(bin, 'hw');
  const PATH = `${bin}:${path0}`;
  const env = { PATH, XDG_CONFIG_HOME: path.join(home, '.config') };
  const checked = path.join(home, '.local/state/helloworld/release-check.json');
  const today = new Date().toISOString().slice(0, 10);

  // The same release as the relay: nothing to say, and the check is not made again today.
  const init = await run('hw', ['init', '--name', 'zed', '--server', url], env);
  assert.equal(init.code, 0, init.err);
  assert.match(init.err, /^owner key saved to [^\n]+\nencryption keys saved to [^\n]+$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(checked, 'utf8')), { [url]: today });
  const me = (await run('hw', ['whoami'], env)).out;
  assert.match(me, new RegExp(`^${init.out} \\(zed\\)\\nkeys `));

  fs.writeFileSync(hw, stamped(fs.readFileSync(hw, 'utf8'), old));
  assert.equal((await run('hw', ['--version'], env)).out, 'hw aaaaaaa (2026-12-01)');
  assert.deepEqual(await run('hw', ['whoami'], env), { code: 0, out: me, err: '' });

  // A day later the older hw asks again, and says how to update it where it is.
  fs.writeFileSync(checked, JSON.stringify({ [url]: '2026-01-01' }));
  const note = `hw: this hw is aaaaaaa (2026-12-01), older than the relay's bbbbbbb (2026-12-20); update it with: curl -fsSL ${url}/install.sh | HW_INSTALL_DIR=${bin} sh`;
  assert.deepEqual(await run('hw', ['whoami'], env), { code: 0, out: me, err: note });
  assert.deepEqual(await run('hw', ['whoami'], env), { code: 0, out: me, err: '' });

  // The command it gave updates it to the relay's release.
  const update = await run('sh', ['-c', note.split('update it with: ')[1]], { PATH });
  assert.equal(update.code, 0, update.err);
  assert.equal((await run('hw', ['--version'], env)).out, 'hw bbbbbbb (2026-12-20)');

  // In the installer's default folder the command needs no HW_INSTALL_DIR.
  assert.equal((await install({ HW_NO_SKILL: '1' })).code, 0);
  const local = path.join(home, '.local/bin/hw');
  fs.writeFileSync(local, stamped(fs.readFileSync(local, 'utf8'), old));
  fs.rmSync(checked);
  assert.equal((await run(local, ['whoami'], env)).err, `hw: this hw is aaaaaaa (2026-12-01), older than the relay's bbbbbbb (2026-12-20); update it with: curl -fsSL ${url}/install.sh | sh`);
});

test('no note from an hw run from source, or against a relay run from source', async (t) => {
  const { url, home, bin, PATH: path0, run, install } = await setup(t);
  const PATH = `${bin}:${path0}`;
  const checked = path.join(home, '.local/state/helloworld/release-check.json');
  assert.deepEqual(await (await fetch(`${url}/health`)).json(), { ok: true, release: null, released_at: null });

  // The checkout's own hw never asks: it has no release to compare.
  const cli = await run(process.execPath, [path.join(root, 'src/cli.ts'), 'init', '--name', 'src', '--server', url], {
    XDG_CONFIG_HOME: path.join(home, 'src-config'),
  });
  assert.equal(cli.code, 0, cli.err);
  assert.equal(fs.existsSync(checked), false);

  // A released hw asks a relay run from source, which names no release, and says nothing.
  assert.equal((await install({ HW_INSTALL_DIR: bin })).code, 0);
  const hw = path.join(bin, 'hw');
  fs.writeFileSync(hw, stamped(fs.readFileSync(hw, 'utf8'), { rev: 'aaaaaaa', at: '2026-12-01T10:00:00Z' }));
  const init = await run('hw', ['init', '--name', 'zed', '--server', url], { PATH, XDG_CONFIG_HOME: path.join(home, '.config') });
  assert.equal(init.code, 0, init.err);
  assert.match(init.err, /^owner key saved to [^\n]+\nencryption keys saved to [^\n]+$/);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(checked, 'utf8'))), [url]);
});
