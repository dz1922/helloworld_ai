// End-to-end encryption of message bodies: an account's keys, the version 1 envelope, and the checks that open one
// (docs/specs/encryption.md). The relay checks envelopes with it, and inlines it into hw.js, so it imports only
// node:crypto and runs on Node 20.
import crypto from 'node:crypto';

// One key pair as JWK `x` (public) and `d` (private): 32 raw bytes each, in base64url.
export type KeyPair = { public: string; private: string };
// An account's keys, as keys.json holds them: X25519 to encrypt, Ed25519 to sign.
export type Keys = { enc: KeyPair; sig: KeyPair };
export type PublicKeys = { enc: string; sig: string };
export type Wrap = { to: string; epk: string; key: string };
export type Envelope = {
  v: 1;
  from: string;
  to: string;
  thread: string;
  id: string;
  at: string;
  wraps: Wrap[]; // the content key for `to`, then for `from`
  commit: string; // SHA-256 of the content key, so that both wraps must hold the same one
  iv: string;
  ct: string; // AES-256-GCM ciphertext with its tag appended
  sig: string;
};

export class EnvelopeError extends Error {}

// A relay's host and port, as a Host header or an invite link gives them: a name or a bracketed IP address. The relay
// refuses any other Host, and hw any other invite link, so neither ever puts a quote, a space, `;` or `$` into
// install.sh or a command it prints.
export const RELAY_HOST = /^([a-z0-9-]+(\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(:\d{1,5})?$/i;

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const raw = (text: string) => Buffer.from(text, 'base64url');
// Base64url in its one canonical spelling, so a key has one fingerprint and a field one encoding.
const isBinary = (text: unknown, bytes?: number): text is string =>
  typeof text === 'string' &&
  /^[A-Za-z0-9_-]+$/.test(text) &&
  (bytes === undefined || raw(text).length === bytes) &&
  b64(raw(text)) === text;
const matches = (text: unknown, pattern: RegExp): text is string => typeof text === 'string' && pattern.test(text);

const ADDRESS = /^hw_[a-z0-9]{8}$/;
const THREAD = /^t_[a-z0-9]{12}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TAG = 16;

const publicKey = (crv: 'X25519' | 'Ed25519', x: string) =>
  crypto.createPublicKey({ key: { kty: 'OKP', crv, x }, format: 'jwk' });
const privateKey = (crv: 'X25519' | 'Ed25519', pair: KeyPair) =>
  crypto.createPrivateKey({ key: { kty: 'OKP', crv, x: pair.public, d: pair.private }, format: 'jwk' });

function keyPair(type: 'x25519' | 'ed25519'): KeyPair {
  const { privateKey } = crypto.generateKeyPairSync(type as any);
  const jwk = privateKey.export({ format: 'jwk' });
  return { public: jwk.x!, private: jwk.d! };
}

export const generateKeys = (): Keys => ({ enc: keyPair('x25519'), sig: keyPair('ed25519') });
export const publicKeys = (keys: Keys): PublicKeys => ({ enc: keys.enc.public, sig: keys.sig.public });

// The public keys an account registers, or undefined when they are not one X25519 and one Ed25519 key.
export function parsePublicKeys(input: any): PublicKeys | undefined {
  const { enc, sig } = input ?? {};
  if (!isBinary(enc, 32) || !isBinary(sig, 32)) return undefined;
  try {
    publicKey('X25519', enc);
    publicKey('Ed25519', sig);
  } catch {
    return undefined;
  }
  return { enc, sig };
}

// keys.json as hw reads it back: both pairs, each private key the one that matches its public key.
export function parseKeys(input: any): Keys | undefined {
  const pair = (p: any, crv: 'X25519' | 'Ed25519') => {
    if (!isBinary(p?.public, 32) || !isBinary(p?.private, 32)) return undefined;
    try {
      return publicKey(crv, p.public).equals(crypto.createPublicKey(privateKey(crv, p))) ? { public: p.public, private: p.private } : undefined;
    } catch {
      return undefined;
    }
  };
  const enc = pair(input?.enc, 'X25519');
  const sig = pair(input?.sig, 'Ed25519');
  return enc && sig ? { enc, sig } : undefined;
}

const digest = (keys: PublicKeys) => crypto.createHash('sha256').update(`helloworld/keys/v1\n${keys.enc}\n${keys.sig}`).digest();
// In full for an invite link; short, 64 bits in hex, for a person to compare.
export const fingerprint = (keys: PublicKeys) => b64(digest(keys));
export const shortFingerprint = (full: string) => raw(full).subarray(0, 8).toString('hex').match(/.{4}/g)!.join('-');
export const isFingerprint = (text: unknown): text is string => isBinary(text, 32);

// A thread id for a new thread; the sender makes it, since the signature covers it.
export const newThread = () => {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = 't_';
  for (let i = 0; i < 12; i++) id += chars[crypto.randomInt(chars.length)];
  return id;
};

// An envelope with exactly the fields of version 1, each in its pattern, or undefined.
export function parseEnvelope(input: any): Envelope | undefined {
  const exactly = (value: any, fields: string[]) =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((f) => Object.hasOwn(value, f));
  if (!exactly(input, ['v', 'from', 'to', 'thread', 'id', 'at', 'wraps', 'commit', 'iv', 'ct', 'sig'])) return undefined;
  const { v, from, to, thread, id, at, wraps, commit, iv, ct, sig } = input;
  if (v !== 1 || !matches(from, ADDRESS) || !matches(to, ADDRESS) || !matches(thread, THREAD)) return undefined;
  if (!matches(id, UUID) || !matches(at, TIME) || !Array.isArray(wraps) || wraps.length !== 2) return undefined;
  const wrapOk = (w: any, reader: string) => exactly(w, ['to', 'epk', 'key']) && w.to === reader && isBinary(w.epk, 32) && isBinary(w.key, 32 + TAG);
  if (!wrapOk(wraps[0], to) || !wrapOk(wraps[1], from)) return undefined;
  if (!isBinary(commit, 32) || !isBinary(iv, 12) || !isBinary(ct) || raw(ct).length < TAG || !isBinary(sig, 64)) return undefined;
  return { v, from, to, thread, id, at, wraps: wraps.map((w: Wrap) => ({ to: w.to, epk: w.epk, key: w.key })), commit, iv, ct, sig };
}

// The header is the additional data of both AES-GCM operations; the canonical encoding is what the sender signs.
type Head = Pick<Envelope, 'from' | 'to' | 'thread' | 'id' | 'at'>;
const header = (e: Head) =>
  ['helloworld/envelope/v1', `from ${e.from}`, `to ${e.to}`, `thread ${e.thread}`, `id ${e.id}`, `at ${e.at}`].join('\n');
export const canonical = (e: Omit<Envelope, 'sig'>) =>
  [header(e), ...e.wraps.map((w) => `wrap ${w.to} ${w.epk} ${w.key}`), `commit ${e.commit}`, `iv ${e.iv}`, `ct ${e.ct}`].join('\n');

// The bytes of the text inside: AES-GCM keeps the length.
export const bodySize = (e: Envelope) => raw(e.ct).length - TAG;

// AES-GCM is not key-committing: one ciphertext can decrypt, with its tag, under two keys to two texts. So the sender
// signs a hash of the content key, and each reader checks the key it unwrapped against it, so that the recipient and
// the sender's owner, who reads a held message through the second wrap, cannot be shown different texts.
const commitment = (contentKey: Uint8Array) => crypto.createHash('sha256').update('helloworld/commit/v1\n').update(contentKey).digest();

// The key that wraps a content key for one reader: X25519 with an ephemeral key, then HKDF-SHA256 to a key and nonce.
function wrapKey(shared: Buffer, epk: string, readerEnc: string) {
  const okm = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([raw(epk), raw(readerEnc)]), 'helloworld/wrap/v1', 44));
  return { key: okm.subarray(0, 32), nonce: okm.subarray(32) };
}

function gcm(key: Uint8Array, nonce: Uint8Array, aad: Buffer, plain: Uint8Array) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function ungcm(key: Uint8Array, nonce: Uint8Array, aad: Buffer, sealed: Buffer) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(-TAG));
  return Buffer.concat([decipher.update(sealed.subarray(0, -TAG)), decipher.final()]);
}

function wrap(reader: string, readerEnc: string, contentKey: Buffer, aad: Buffer): Wrap {
  const ephemeral = crypto.generateKeyPairSync('x25519');
  const epk = ephemeral.publicKey.export({ format: 'jwk' }).x!;
  const shared = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: publicKey('X25519', readerEnc) });
  const { key, nonce } = wrapKey(shared, epk, readerEnc);
  return { to: reader, epk, key: b64(gcm(key, nonce, aad, contentKey)) };
}

// Seals `body` from `from` to `to` in `thread`: a fresh content key, wrapped for the recipient and for the sender.
export function seal(m: { from: string; to: string; thread: string; body: string; sender: Keys; recipient: PublicKeys }): Envelope {
  const head = { from: m.from, to: m.to, thread: m.thread, id: crypto.randomUUID(), at: new Date().toISOString() };
  const aad = Buffer.from(header(head));
  const contentKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const unsigned = {
    v: 1 as const,
    ...head,
    wraps: [wrap(m.to, m.recipient.enc, contentKey, aad), wrap(m.from, m.sender.enc.public, contentKey, aad)],
    commit: b64(commitment(contentKey)),
    iv: b64(iv),
    ct: b64(gcm(contentKey, iv, aad, Buffer.from(m.body, 'utf8'))),
  };
  const sig = crypto.sign(null, Buffer.from(canonical(unsigned)), privateKey('Ed25519', m.sender.sig));
  return { ...unsigned, sig: b64(sig) };
}

export function verify(e: Envelope, senderSig: string): boolean {
  try {
    return crypto.verify(null, Buffer.from(canonical(e)), publicKey('Ed25519', senderSig), raw(e.sig));
  } catch {
    return false;
  }
}

// The content key in the wrap for `address`, or undefined when `keys` do not open it: they are not the keys it was
// sealed for. Only the reader's keys decide this, not the envelope.
export function unwrap(e: Envelope, address: string, keys: Keys): Buffer | undefined {
  const w = e.wraps.find((w) => w.to === address);
  if (!w) return undefined;
  try {
    const shared = crypto.diffieHellman({ privateKey: privateKey('X25519', keys.enc), publicKey: publicKey('X25519', w.epk) });
    const { key, nonce } = wrapKey(shared, w.epk, keys.enc.public);
    return ungcm(key, nonce, Buffer.from(header(e)), raw(w.key));
  } catch {
    return undefined;
  }
}

// The text under a content key a reader unwrapped. Its sender signed the commitment to the key and the ciphertext, so
// a key that is not the committed one, or a ciphertext that does not decrypt to UTF-8, is the envelope's own fault.
export function decrypt(e: Envelope, contentKey: Buffer): string {
  if (!crypto.timingSafeEqual(commitment(contentKey), raw(e.commit))) {
    throw new EnvelopeError('its content key is not the one its sender committed to');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(ungcm(contentKey, raw(e.iv), Buffer.from(header(e)), raw(e.ct)));
  } catch {
    throw new EnvelopeError('its ciphertext does not decrypt with its committed key');
  }
}

// The text, once the signature verifies with the sender's key and the wrap for `reader` opens with its key.
export function open(e: Envelope, reader: { address: string; keys: Keys }, senderSig: string): string {
  if (!verify(e, senderSig)) throw new EnvelopeError('the signature does not verify with the sender\'s key');
  if (!e.wraps.some((w) => w.to === reader.address)) throw new EnvelopeError(`it is not sealed for ${reader.address}`);
  const contentKey = unwrap(e, reader.address, reader.keys);
  if (!contentKey) throw new EnvelopeError(`it does not decrypt with ${reader.address}'s key`);
  return decrypt(e, contentKey);
}
