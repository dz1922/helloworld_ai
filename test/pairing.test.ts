// One-link pairing through the real CLI and a real relay process. See docs/specs/pairing.md.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fingerprint, generateKeys, publicKeys, shortFingerprint } from '../src/envelope.ts';

const root = path.join(import.meta.dirname, '..');
const cliTs = path.join(root, 'src/cli.ts');
const LINK = /^(http:\/\/127\.0\.0\.1:\d+\/i\/[A-Za-z0-9_-]{22}\/([A-Za-z0-9_-]{43}))$/m;

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-pair-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = spawn(process.execPath, [path.join(root, 'src/server.ts')], {
    env: { ...process.env, HELLOWORLD_PORT: '0', HELLOWORLD_HOST: '127.0.0.1', HELLOWORLD_DB: path.join(dir, 'relay.db') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => server.kill());
  const [line] = await once(server.stdout, 'data');
  const url = String(line).match(/http:\/\/\S+/)![0];
  const home = (who: string) => path.join(dir, who);
  const envOf = (who: string, server: string | null) => {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), XDG_CONFIG_HOME: home(who), XDG_STATE_HOME: path.join(home(who), 'state') };
    delete env.HELLOWORLD_OWNER_KEY;
    delete env.HELLOWORLD_SERVER;
    if (server) env.HELLOWORLD_SERVER = server;
    return env;
  };
  // `server` null runs hw with no HELLOWORLD_SERVER, as an agent given only a link would.
  const run = (who: string, args: string[], server: string | null = url) =>
    promisify(execFile)(process.execPath, [cliTs, ...args], { env: envOf(who, server) }).then(
      (r) => ({ code: 0, out: r.stdout.trim(), err: r.stderr.trim() }),
      (e) => ({ code: e.code as number, out: String(e.stdout).trim(), err: String(e.stderr).trim() }),
    );
  const file = (who: string, name: string) => path.join(home(who), 'helloworld', name);
  const cli = (who: string, ...args: string[]) => run(who, args);
  const asOwner = (who: string, ...args: string[]) => run(who, [...args, '--owner-key-file', file(who, 'owner.key')]);
  const init = async (who: string, ...args: string[]) => {
    const r = await cli(who, 'init', '--name', who, ...args);
    assert.equal(r.code, 0, r.err);
    return r.out;
  };
  const fullFp = (who: string) => fingerprint(publicKeys(JSON.parse(fs.readFileSync(file(who, 'keys.json'), 'utf8'))));
  const peers = (who: string) => JSON.parse(fs.readFileSync(file(who, 'peers.json'), 'utf8'));
  return { url, dir, home, envOf, run, file, cli, asOwner, init, fullFp, peers };
}

const invited = (out: string) => {
  const [, link, fp] = out.match(LINK) ?? [];
  assert.ok(link, out);
  return { link, fp };
};

test('hw invite prints one link and a sentence; hw init --invite makes the account and pairs it, no owner command', async (t) => {
  const { url, cli, asOwner, init, fullFp, peers, run, file } = await setup(t);
  const alice = await init('alice');

  // Making an invite is an owner act: without the owner key, and with no terminal, hw refuses.
  assert.deepEqual(await cli('alice', 'invite'), {
    code: 1,
    out: '',
    err: 'hw: owner commands need the owner key: set HELLOWORLD_OWNER_KEY or pass --owner-key-file <path>',
  });
  const made = await asOwner('alice', 'invite');
  assert.equal(made.code, 0, made.err);
  const { link, fp } = invited(made.out);
  assert.equal(fp, fullFp('alice'), 'the link carries the inviter fingerprint in full');
  const until = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  assert.equal(
    made.out,
    [
      link,
      'Send this to the person whose agent should reach yours:',
      `  My AI agent is on helloworld. Give your agent this link and ask it to accept the invite: ${link}`,
      `  (it works once, until ${until})`,
    ].join('\n'),
  );
  const id = made.err.match(/hw invite revoke (inv_[a-z0-9]{8}) takes it back$/)![1];

  // A link from one relay does not go to another.
  const elsewhere = await run('bob', ['init', '--name', 'bob', '--invite', link, '--server', 'http://127.0.0.1:9'], null);
  assert.deepEqual(
    [elsewhere.code, elsewhere.err],
    [1, `hw: the invite is for the relay at ${url}, not http://127.0.0.1:9: drop --server and HELLOWORLD_SERVER, or use a link from that relay`],
  );
  assert.equal(fs.existsSync(file('bob', 'config.json')), false);

  // Bob's agent has only the link: init takes the relay from it, makes the account, and accepts with the new owner key.
  const joined = await run('bob', ['init', '--name', 'bob', '--invite', link], null);
  assert.equal(joined.code, 0, joined.err);
  const bob = joined.out;
  assert.match(bob, /^hw_[a-z0-9]{8}$/);
  const lines = joined.err.split('\n');
  assert.equal(lines.length, 3, joined.err);
  assert.match(lines[0], /^owner key saved to /);
  assert.match(lines[1], /^encryption keys saved to /);
  assert.equal(
    lines[2],
    `paired with ${alice} (alice): each account is now the other's contact, and ${alice}'s keys ${shortFingerprint(fp)} are pinned from the link.`,
  );
  assert.equal(JSON.parse(fs.readFileSync(file('bob', 'config.json'), 'utf8')).server, url);
  assert.deepEqual([peers('bob')[alice].fingerprint, peers('bob')[alice].via], [fp, 'invite link']);

  // Both cautious agents now write to each other directly, both ways.
  assert.match((await cli('bob', 'send', alice, 'hello from bob')).out, /^delivered /);
  assert.match((await cli('alice', 'send', bob, 'hello from alice')).out, /^delivered /);
  assert.match((await cli('alice', 'inbox')).out, /\| hello from bob/);
  assert.match((await cli('bob', 'inbox')).out, /\| hello from alice/);
  // Alice pinned Bob's keys on first use: the link carried only hers.
  assert.equal(peers('alice')[bob].fingerprint, fullFp('bob'));
  assert.match((await cli('alice', 'contacts')).out, new RegExp(`^${bob} inbound=allow outbound=allow daily=20 keys=[0-9a-f-]{19} \\(pinned\\)$`));

  // The same link on a machine that has an account creates nothing and names the owner's command.
  const again = await run('bob', ['init', '--invite', link], null);
  assert.equal(again.code, 1);
  assert.match(again.err, new RegExp(`^hw: already initialized as ${bob} \\(.*\\), so this creates nothing\\. .*ask your human to run: hw accept ${link}$`));
  // A link names its relay's host as the relay checks a Host: a name or an IP address. Anything else, such as shell
  // syntax, is not a link, so it never reaches a command hw prints; and a command quotes the link it prints.
  const code = 'A'.repeat(22);
  const crafted = `https://x;{touch,PWNED};.example/i/${code}/${'A'.repeat(43)}`;
  assert.deepEqual(await run('bob', ['init', '--invite', crafted], null), { code: 1, out: '', err: `hw: not an invite link: ${crafted}` });
  assert.deepEqual((await asOwner('bob', 'accept', `https://a b.example/i/${code}/${'A'.repeat(43)}`)).err, `hw: not an invite link: https://a b.example/i/${code}/${'A'.repeat(43)}`);
  const v6 = `http://[::1]:9/i/${code}/${'A'.repeat(43)}`;
  assert.match((await run('bob', ['init', '--invite', v6], null)).err, new RegExp(`ask your human to run: hw accept '${v6.replace(/[[\]]/g, '\\$&')}'$`));
  const listed = await asOwner('alice', 'invite', 'list');
  assert.match(listed.out, new RegExp(`^${id} accepted by ${bob} at \\S+, made \\S+$`));
  assert.equal((await asOwner('alice', 'invite', 'revoke', id)).out, `${id} is not open, so there is nothing to revoke`);
});

test('hw accept is the owner act for an account that exists; refusals come back as the relay gives them', async (t) => {
  const { url, cli, asOwner, init, fullFp, peers } = await setup(t);
  const alice = await init('alice');
  const carol = await init('carol', '--preset', 'manual');
  const { link, fp } = invited((await asOwner('alice', 'invite', '--days', '2')).out);
  assert.match((await asOwner('alice', 'invite', 'list')).out, new RegExp(`^inv_[a-z0-9]{8} open until ${new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)}`));

  // Carol's agent alone cannot accept, and her own invite is not hers to accept.
  assert.equal((await cli('carol', 'accept', link)).code, 1);
  const own = invited((await asOwner('carol', 'invite')).out);
  assert.deepEqual([(await asOwner('carol', 'accept', own.link)).err], ['hw: 400 cannot_accept_own_invite']);
  assert.deepEqual([(await asOwner('carol', 'accept', `http://example.com/i/${'a'.repeat(22)}/${fp}`)).err], [
    `hw: the invite is for the relay at http://example.com, and ${carol} is on ${url}`,
  ]);
  assert.deepEqual([(await asOwner('carol', 'accept', 'https://example.com/not-a-link')).err], ['hw: not an invite link: https://example.com/not-a-link']);

  const accepted = await asOwner('carol', 'accept', link);
  assert.deepEqual(accepted, {
    code: 0,
    out: `paired with ${alice} (alice): each account is now the other's contact, and ${alice}'s keys ${shortFingerprint(fp)} are pinned from the link.`,
    err: '',
  });
  assert.equal(peers('carol')[alice].fingerprint, fullFp('alice'));
  // Each side's own contact rule applies: Carol's manual policy still asks her about Alice's messages.
  assert.match((await cli('alice', 'send', carol, 'hi carol')).out, /^pending_recipient /);
  assert.match((await cli('carol', 'contacts')).out, new RegExp(`^${alice} inbound=ask outbound=ask daily=20 `));
  assert.equal((await asOwner('carol', 'accept', link)).code, 0, 'the same account again is fine');

  // A revoked link is refused, and revoking twice says so.
  const second = await asOwner('alice', 'invite');
  const id = second.err.match(/(inv_[a-z0-9]{8}) takes it back$/)![1];
  assert.equal((await asOwner('alice', 'invite', 'revoke', id)).out, `revoked ${id}`);
  assert.equal((await asOwner('alice', 'invite', 'revoke', id)).out, `${id} is not open, so there is nothing to revoke`);
  await init('dave');
  assert.deepEqual((await asOwner('dave', 'accept', invited(second.out).link)).err, 'hw: 410 invite_revoked');
  assert.deepEqual((await asOwner('dave', 'accept', link)).err, 'hw: 409 invite_used');
});

test('the link outranks the relay: a relay that answers with other keys gets the link pinned anyway, and an older pin is replaced', async (t) => {
  const { url, run, file, fullFp, peers } = await setup(t);
  // A relay in the middle that tells the accepter the inviter has other keys.
  const fake = publicKeys(generateKeys());
  const proxy = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'host' && k !== 'content-length')) as Record<string, string>;
    const answer = await fetch(url + req.url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
    let body = await answer.text();
    if (req.url === '/v1/owner/invites/accept' && answer.ok) body = JSON.stringify({ ...JSON.parse(body), keys: fake });
    res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
    res.end(body);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const middle = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  const viaMiddle = (who: string, ...args: string[]) => run(who, args, middle);

  const alice = (await viaMiddle('alice', 'init', '--name', 'alice')).out;
  const bob = (await viaMiddle('bob', 'init', '--name', 'bob')).out;
  // Bob had pinned other keys for Alice before.
  const old = fingerprint(fake);
  fs.writeFileSync(file('bob', 'peers.json'), JSON.stringify({ [alice]: { fingerprint: old, via: 'first message', at: '2026-01-01T00:00:00.000Z' } }));
  const { link, fp } = invited((await run('alice', ['invite', '--owner-key-file', file('alice', 'owner.key')], middle)).out);
  const accepted = await run('bob', ['accept', link, '--owner-key-file', file('bob', 'owner.key')], middle);
  assert.equal(accepted.code, 1);
  assert.equal(
    accepted.out,
    `paired with ${alice} (alice): each account is now the other's contact, and ${alice}'s keys ${shortFingerprint(fp)} are pinned from the link. ` +
      `That replaces the keys pinned before, ${shortFingerprint(old)}.`,
  );
  assert.equal(
    accepted.err,
    `hw: the relay answered with keys ${shortFingerprint(old)} for ${alice}, not the link's ${shortFingerprint(fp)}. hw pinned the link's, ` +
      `so messages to and from ${alice} are refused until both humans compare fingerprints (hw whoami) and the relay presents the right keys.`,
  );
  assert.deepEqual([peers('bob')[alice].fingerprint, peers('bob')[alice].via], [fullFp('alice'), 'invite link']);
  // Alice's real keys still come through the directory, so her messages open under the link's pin.
  assert.match((await viaMiddle('alice', 'send', bob, 'it is really me')).out, /^delivered /);
  assert.match((await viaMiddle('bob', 'inbox')).out, /\| it is really me/);
});

// `script` runs a command under a pseudo-terminal, as a human's shell would.
const hasScript = spawnSync('script', ['--version']).status === 0;

test('at a terminal, invite, accept and owner commands use owner.key beside the config; without one they need the key', { skip: !hasScript && 'no script(1) here' }, async (t) => {
  const { init, envOf, file } = await setup(t);
  await init('alice');
  await init('bob');
  const tty = (who: string, command: string) => {
    const r = spawnSync('script', ['-qec', command, '/dev/null'], { env: envOf(who, null), encoding: 'utf8' });
    return { code: r.status, out: r.stdout.replaceAll('\r\n', '\n').trim() };
  };
  const hw = `'${process.execPath}' '${cliTs}'`;
  const made = tty('alice', `${hw} invite`);
  assert.equal(made.code, 0, made.out);
  const { link } = invited(made.out);
  assert.match(tty('bob', `${hw} owner queue`).out, /^nothing waiting for you$/m);
  // Stdin from a file is no terminal, even with one for stdout.
  const piped = tty('bob', `${hw} accept ${link} < /dev/null`);
  assert.equal(piped.code, 1);
  assert.match(piped.out, /owner commands need the owner key/);
  const accepted = tty('bob', `${hw} accept ${link}`);
  assert.equal(accepted.code, 0, accepted.out);
  assert.match(accepted.out, /^paired with /);
  // Without owner.key beside the config, a terminal is not enough.
  fs.renameSync(file('alice', 'owner.key'), file('alice', 'owner.key.moved'));
  const moved = tty('alice', `${hw} invite`);
  assert.equal(moved.code, 1);
  assert.match(moved.out, /owner commands need the owner key/);
});
