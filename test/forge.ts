// A sender who breaks the envelope rules on purpose, built from the spec (docs/specs/encryption.md) rather than from
// src/envelope.ts: each reader's wrap may hold its own content key, the ciphertext is under one of them, and the
// commitment is to whichever key the sender picks. The signature is valid, so only the commitment check can tell.
import crypto from 'node:crypto';
import { canonical, type Envelope, type Keys, type PublicKeys } from '../src/envelope.ts';

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const raw = (text: string) => Buffer.from(text, 'base64url');

function gcm(key: Uint8Array, nonce: Uint8Array, aad: Buffer, plain: Uint8Array) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function wrap(reader: string, readerEnc: string, contentKey: Buffer, aad: Buffer) {
  const ephemeral = crypto.generateKeyPairSync('x25519');
  const epk = ephemeral.publicKey.export({ format: 'jwk' }).x!;
  const shared = crypto.diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: readerEnc }, format: 'jwk' }),
  });
  const okm = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([raw(epk), raw(readerEnc)]), 'helloworld/wrap/v1', 44));
  return { to: reader, epk, key: b64(gcm(okm.subarray(0, 32), okm.subarray(32), aad, contentKey)) };
}

// An envelope from `from` to `to` whose wraps hold two different content keys: the recipient's and the sender's.
// `body` is encrypted under `under`'s key, and the commitment names `committed`'s key.
export function twoKeys(m: {
  from: string;
  to: string;
  thread: string;
  body: string;
  sender: Keys;
  recipient: PublicKeys;
  under: 'recipient' | 'sender';
  committed: 'recipient' | 'sender';
}): Envelope {
  const head = { from: m.from, to: m.to, thread: m.thread, id: crypto.randomUUID(), at: new Date().toISOString() };
  const aad = Buffer.from(['helloworld/envelope/v1', `from ${head.from}`, `to ${head.to}`, `thread ${head.thread}`, `id ${head.id}`, `at ${head.at}`].join('\n'));
  const key = { recipient: crypto.randomBytes(32), sender: crypto.randomBytes(32) };
  const iv = crypto.randomBytes(12);
  const unsigned = {
    v: 1 as const,
    ...head,
    wraps: [wrap(m.to, m.recipient.enc, key.recipient, aad), wrap(m.from, m.sender.enc.public, key.sender, aad)],
    commit: b64(crypto.createHash('sha256').update('helloworld/commit/v1\n').update(key[m.committed]).digest()),
    iv: b64(iv),
    ct: b64(gcm(key[m.under], iv, aad, Buffer.from(m.body, 'utf8'))),
  };
  const signing = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', x: m.sender.sig.public, d: m.sender.sig.private }, format: 'jwk' });
  return { ...unsigned, sig: b64(crypto.sign(null, Buffer.from(canonical(unsigned)), signing)) };
}
