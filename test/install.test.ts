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

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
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
  assert.match(init.err, /^owner key saved to /);
  assert.deepEqual(await run('hw', ['whoami'], config), { code: 0, out: `${init.out} (zed)`, err: '' });

  // Rerunning updates in place, and says when the install dir is on PATH.
  fs.writeFileSync(hw, 'broken');
  const again = await install({ HW_INSTALL_DIR: bin, PATH });
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, new RegExp(`\\n${bin} is on your PATH\\nnext: hw init$`));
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
