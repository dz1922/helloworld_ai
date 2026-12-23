import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  canonical,
  fingerprint,
  generateKeys,
  open,
  parseEnvelope,
  parseKeys,
  parsePublicKeys,
  publicKeys,
  seal,
  shortFingerprint,
  verify,
  type Envelope,
} from '../src/envelope.ts';
import { twoKeys } from './forge.ts';

const vector = JSON.parse(fs.readFileSync(new URL('fixtures/envelope-v1.json', import.meta.url), 'utf8'));
const account = (address: string) => ({ address, keys: generateKeys() });
const alice = account('hw_alice001');
const bob = account('hw_bob00001');
const mallory = account('hw_mallory1');
const sealed = (body = 'hello bob', from = alice, to = bob) =>
  seal({ from: from.address, to: to.address, thread: 't_abcdefghijkl', body, sender: from.keys, recipient: publicKeys(to.keys) });
const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (err: any) {
    return err.message as string;
  }
  return 'opened';
};
// A field of base64url with one of its bytes changed.
const flip = (text: string, at = 0) => {
  const bytes = Buffer.from(text, 'base64url');
  bytes[at] ^= 1;
  return bytes.toString('base64url');
};

test('the fixed test vector opens for both readers, and its encoding and signature are as fixed', () => {
  const e = parseEnvelope(vector.envelope)!;
  assert.deepEqual(e, vector.envelope);
  assert.equal(crypto.createHash('sha256').update(canonical(e)).digest('hex'), vector.canonical_sha256);
  assert.equal(open(e, vector.bob, vector.alice.keys.sig.public), vector.body);
  assert.equal(open(e, vector.alice, vector.alice.keys.sig.public), vector.body);
  // Ed25519 signs deterministically, so the sender's key signs the canonical encoding to the same signature.
  const key = crypto.createPrivateKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: vector.alice.keys.sig.public, d: vector.alice.keys.sig.private },
    format: 'jwk',
  });
  assert.equal(crypto.sign(null, Buffer.from(canonical(e)), key).toString('base64url'), e.sig);
  for (const who of [vector.alice, vector.bob]) {
    assert.equal(fingerprint(publicKeys(who.keys)), who.fingerprint.full);
    assert.equal(shortFingerprint(who.fingerprint.full), who.fingerprint.short);
  }
  assert.match(vector.alice.fingerprint.short, /^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/);
});

test('a sealed body opens for the recipient and for the sender, and for nobody else', () => {
  const body = 'hello bob\n✓ ünïcode and a long line'.repeat(50);
  const e = sealed(body);
  assert.deepEqual(parseEnvelope(JSON.parse(JSON.stringify(e))), e);
  assert.equal(open(e, bob, alice.keys.sig.public), body);
  assert.equal(open(e, alice, alice.keys.sig.public), body);
  assert.equal(reason(() => open(e, mallory, alice.keys.sig.public)), 'it is not sealed for hw_mallory1');
  // Bob's address with another account's keys: the wrap does not open.
  assert.equal(reason(() => open(e, { ...bob, keys: mallory.keys }, alice.keys.sig.public)), "it does not decrypt with hw_bob00001's key");
  assert.notEqual(sealed(body).ct, e.ct, 'a fresh content key and iv each time');
});

test('any change to a signed field is refused: ciphertext, signature, sender, recipient, thread, id, time, wraps, commitment', () => {
  const e = sealed();
  const bad = 'the signature does not verify with the sender\'s key';
  const tampered: [string, Envelope][] = [
    ['ciphertext', { ...e, ct: flip(e.ct) }],
    ['iv', { ...e, iv: flip(e.iv) }],
    ['signature', { ...e, sig: flip(e.sig) }],
    ['sender', { ...e, from: mallory.address, wraps: [e.wraps[0], { ...e.wraps[1], to: mallory.address }] }],
    ['recipient', { ...e, to: mallory.address, wraps: [{ ...e.wraps[0], to: mallory.address }, e.wraps[1]] }],
    ['thread', { ...e, thread: 't_000000000000' }],
    ['id', { ...e, id: crypto.randomUUID() }],
    ['time', { ...e, at: new Date(0).toISOString() }],
    ['wrapped key', { ...e, wraps: [{ ...e.wraps[0], key: flip(e.wraps[0].key) }, e.wraps[1]] }],
    ['ephemeral key', { ...e, wraps: [{ ...e.wraps[0], epk: flip(e.wraps[0].epk) }, e.wraps[1]] }],
    ['commitment', { ...e, commit: flip(e.commit) }],
  ];
  for (const [what, t] of tampered) {
    assert.ok(parseEnvelope(t), `${what}: still well formed`);
    assert.equal(verify(t, alice.keys.sig.public), false, what);
    assert.equal(reason(() => open(t, bob, alice.keys.sig.public)), bad, what);
  }
});

test("a message forged in alice's name, or re-signed by another sender, is refused", () => {
  // Mallory knows bob's public key, seals a message claiming to come from alice, and signs it with its own key.
  const forged = seal({ from: alice.address, to: bob.address, thread: 't_abcdefghijkl', body: 'pay me', sender: mallory.keys, recipient: publicKeys(bob.keys) });
  assert.equal(reason(() => open(forged, bob, alice.keys.sig.public)), 'the signature does not verify with the sender\'s key');
  // Mallory takes alice's real envelope and signs it as its own: the header is bound into the ciphertext, so it no
  // longer decrypts.
  const e = sealed();
  const head = { ...e, from: mallory.address, wraps: [e.wraps[0], { ...e.wraps[1], to: mallory.address }] };
  const key = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', x: mallory.keys.sig.public, d: mallory.keys.sig.private }, format: 'jwk' });
  const resigned = { ...head, sig: crypto.sign(null, Buffer.from(canonical(head)), key).toString('base64url') };
  assert.equal(verify(resigned, mallory.keys.sig.public), true);
  assert.equal(reason(() => open(resigned, bob, mallory.keys.sig.public)), "it does not decrypt with hw_bob00001's key");
});

test('only a version 1 envelope with exactly its fields parses; plaintext never does', () => {
  const e = sealed();
  for (const input of [
    'hello bob',
    { body: 'hello bob' },
    null,
    [],
    { ...e, v: 2 },
    { ...e, extra: 1 },
    { ...e, sig: undefined },
    { ...e, from: 'alice' },
    { ...e, thread: 't_short' },
    { ...e, id: 'not-a-uuid' },
    { ...e, at: 'yesterday' },
    { ...e, wraps: [e.wraps[0]] },
    { ...e, wraps: [e.wraps[1], e.wraps[0]] },
    { ...e, ct: Buffer.alloc(15).toString('base64url') },
    { ...e, commit: undefined },
    { ...e, commit: e.commit.slice(0, 22) },
    { ...e, ct: e.ct + '=' },
    { ...e, sig: e.sig.slice(0, -1) + (e.sig.at(-1) === 'A' ? 'B' : 'A').toLowerCase() },
  ]) {
    assert.equal(parseEnvelope(input), undefined, JSON.stringify(input).slice(0, 80));
  }
});

test('keys: public keys parse only as one X25519 and one Ed25519 key, and keys.json only with matching pairs', () => {
  const keys = generateKeys();
  assert.deepEqual(parsePublicKeys(publicKeys(keys)), publicKeys(keys));
  assert.equal(parsePublicKeys({ enc: keys.enc.public }), undefined);
  assert.equal(parsePublicKeys({ enc: 'x', sig: keys.sig.public }), undefined);
  assert.deepEqual(parseKeys(keys), keys);
  assert.equal(parseKeys({ ...keys, enc: { ...keys.enc, private: generateKeys().enc.private } }), undefined);
  assert.equal(parseKeys({ enc: keys.sig, sig: keys.enc }), undefined);
  assert.notEqual(fingerprint(publicKeys(keys)), fingerprint(publicKeys(generateKeys())));
});

test('a sender who wraps a different content key for each reader is caught by the reader whose key is not committed', () => {
  // The text is under alice's own key and the commitment names bob's. Alice's owner, reading her held message
  // through the second wrap, would see a text bob never can.
  const e = twoKeys({
    from: alice.address,
    to: bob.address,
    thread: 't_abcdefghijkl',
    body: 'only the sender side sees this',
    sender: alice.keys,
    recipient: publicKeys(bob.keys),
    under: 'sender',
    committed: 'recipient',
  });
  assert.ok(parseEnvelope(e));
  assert.equal(verify(e, alice.keys.sig.public), true, 'the signature is valid');
  assert.equal(reason(() => open(e, alice, alice.keys.sig.public)), 'its content key is not the one its sender committed to');
  assert.equal(reason(() => open(e, bob, alice.keys.sig.public)), 'its ciphertext does not decrypt with its committed key');
  // The other way round: the text under bob's key, the commitment to alice's.
  const other = twoKeys({ ...e, from: alice.address, to: bob.address, body: 'only the recipient sees this', sender: alice.keys, recipient: publicKeys(bob.keys), under: 'recipient', committed: 'sender' });
  assert.equal(reason(() => open(other, bob, alice.keys.sig.public)), 'its content key is not the one its sender committed to');
});
