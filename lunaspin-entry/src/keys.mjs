// LunaSpin private entry: the values the contract computes, in plain JavaScript (browser and Node),
// and the sealed prize address.
//
// Fingerprints match src/entry.compact's pure circuits exactly: Compact's persistentHash over
// [Bytes<32>, …] is SHA-256 of the parts one after another, each domain tag being pad(32, tag)
// (its UTF-8 bytes, then zeros). The simulator tests check each function against the compiled
// contract.
//
// The sealed address: a winner's browser locks their postal address so only the host can open it.
// ECDH on P-256 with a fresh key for each sealing, HKDF-SHA-256, then AES-256-GCM, all through the
// Web Crypto API (no libraries). LunaSpin stores and passes on the sealed text and can't read it.

import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { p256 } from '@noble/curves/nist.js';
import { gcm } from '@noble/ciphers/aes.js';

// Web Crypto exists only on https pages and localhost. On a plain-http page (a Local WordPress),
// the fingerprints fall back to @noble/hashes' SHA-256 and the sealed address to @noble/curves
// (P-256), @noble/hashes (HKDF) and @noble/ciphers (AES-GCM): the same algorithms and the same
// format, so either side can open what the other sealed (test/keys.test.mjs checks both ways).
const subtle = globalThis.crypto?.subtle;
const enc = new TextEncoder();

/** pad(32, s): s's UTF-8 bytes, then zeros (as Compact's pad). */
export function pad32(s) {
  const b = enc.encode(s);
  if (b.length > 32) throw new Error(`domain tag longer than 32 bytes: ${s}`);
  const out = new Uint8Array(32);
  out.set(b);
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function bytes32(b, what) {
  if (!(b instanceof Uint8Array) || b.length !== 32) throw new Error(`${what} must be 32 bytes`);
  return b;
}

async function sha256(...parts) {
  const data = concat(...parts);
  return subtle ? new Uint8Array(await subtle.digest('SHA-256', data)) : nobleSha256(data);
}

/** A fresh 32-byte secret (a pass, a ticket, the issuer). */
export function randomSecret() {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

export const issuerCommitmentOf = async (secret) => sha256(pad32('lunaspin:issuer:v1'), bytes32(secret, 'issuer secret'));
export const passLeafOf = async (secret) => sha256(pad32('lunaspin:pass:v1'), bytes32(secret, 'pass secret'));
export const nullifierOf = async (secret, giveaway) =>
  sha256(pad32('lunaspin:nullifier:v1'), bytes32(secret, 'pass secret'), bytes32(giveaway, 'giveaway id'));
export const ticketOf = async (secret) => sha256(pad32('lunaspin:ticket:v1'), bytes32(secret, 'ticket secret'));

/**
 * A giveaway's 32-byte id on the contract, from its LunaSpin code (off-chain only):
 * SHA-256(pad32("lunaspin:giveaway:v1") ‖ u32be(length) ‖ UTF-8 code).
 */
export async function giveawayIdOf(code) {
  const b = enc.encode(String(code));
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, b.length, false);
  return sha256(pad32('lunaspin:giveaway:v1'), len, b);
}

export const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export function fromHex(h) {
  if (!/^(?:[0-9a-f]{2})*$/i.test(h)) throw new Error('not hex');
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
}

// ---------------------------------------------------------------- the sealed prize address
//
// ECDH on P-256 with a fresh key per sealing, HKDF-SHA-256 (salt, info "lunaspin:address:v1"),
// AES-256-GCM with `context` as additional data. Two implementations of exactly that: Web Crypto,
// and the @noble libraries where a page has no Web Crypto.

const b64u = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const EC = { name: 'ECDH', namedCurve: 'P-256' };
const INFO = enc.encode('lunaspin:address:v1');

const web = {
  async generate() {
    const kp = await subtle.generateKey(EC, true, ['deriveBits']);
    const pub = await subtle.exportKey('jwk', kp.publicKey);
    const priv = await subtle.exportKey('jwk', kp.privateKey);
    return { publicJwk: { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y }, privateJwk: { kty: 'EC', crv: 'P-256', x: priv.x, y: priv.y, d: priv.d } };
  },
  /** The 32-byte ECDH shared secret (the x coordinate) between a private and a public JWK. */
  async shared(privateJwk, publicJwk) {
    const priv = await subtle.importKey('jwk', { ...privateJwk, ext: true }, EC, false, ['deriveBits']);
    const pub = await subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: publicJwk.x, y: publicJwk.y, ext: true }, EC, false, []);
    return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256));
  },
  async hkdf(shared, salt) {
    const k = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: INFO }, k, 256));
  },
  async encrypt(key, iv, aad, plain) {
    const k = await subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
    return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, k, plain));
  },
  async decrypt(key, iv, aad, sealed) {
    const k = await subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, k, sealed));
  },
};

const pointOf = (jwk) => {
  const out = new Uint8Array(65);
  out[0] = 4;
  out.set(unb64u(jwk.x), 1);
  out.set(unb64u(jwk.y), 33);
  return out;
};

const noble = {
  async generate() {
    const d = p256.utils.randomSecretKey();
    const pub = p256.getPublicKey(d, false); // 0x04 || x || y
    const x = b64u(pub.slice(1, 33));
    const y = b64u(pub.slice(33, 65));
    return { publicJwk: { kty: 'EC', crv: 'P-256', x, y }, privateJwk: { kty: 'EC', crv: 'P-256', x, y, d: b64u(d) } };
  },
  async shared(privateJwk, publicJwk) {
    if (publicJwk.kty !== 'EC' || publicJwk.crv !== 'P-256') throw new Error('not a P-256 key');
    const point = pointOf(publicJwk);
    if (!p256.utils.isValidPublicKey(point, false)) throw new Error('not a valid P-256 public key');
    return p256.getSharedSecret(unb64u(privateJwk.d), point, true).slice(1, 33);
  },
  async hkdf(shared, salt) {
    return hkdf(nobleSha256, shared, salt, INFO, 32);
  },
  async encrypt(key, iv, aad, plain) {
    return gcm(key, iv, aad).encrypt(plain);
  },
  async decrypt(key, iv, aad, sealed) {
    return gcm(key, iv, aad).decrypt(sealed);
  },
};

const lib = () => (subtle ? web : noble);

/** The host's prize key pair, made in the host's browser. The private half never leaves it (keep a backup). */
export const generateHostKeys = () => lib().generate();

async function sealWith(c, hostPublicJwk, text, context) {
  const eph = await c.generate();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await c.hkdf(await c.shared(eph.privateJwk, hostPublicJwk), salt);
  const ct = await c.encrypt(key, iv, enc.encode(context), enc.encode(text));
  return JSON.stringify({ v: 1, epk: eph.publicJwk, salt: b64u(salt), iv: b64u(iv), ct: b64u(ct) });
}

async function openWith(c, hostPrivateJwk, sealed, context) {
  const s = JSON.parse(sealed);
  if (s.v !== 1) throw new Error('unknown sealed address version');
  const key = await c.hkdf(await c.shared(hostPrivateJwk, s.epk), unb64u(s.salt));
  return new TextDecoder().decode(await c.decrypt(key, unb64u(s.iv), enc.encode(context), unb64u(s.ct)));
}

/**
 * Lock `text` (the winner's address, as they typed it) so only the holder of the host's private key
 * can read it. `context` (for example the giveaway code and the winning entry) is bound in, so a
 * sealed address can't be moved to another giveaway or entry. Returns a short JSON string.
 */
export const sealForHost = (hostPublicJwk, text, context = '') => sealWith(lib(), hostPublicJwk, text, context);

/** The host opens a sealed address with their private key. Throws if it was changed or sealed for another context. */
export const openAsHost = (hostPrivateJwk, sealed, context = '') => openWith(lib(), hostPrivateJwk, sealed, context);

/**
 * The fingerprint a winner records on chain with their claim: SHA-256(pad32("lunaspin:sealed:v1")
 * || the sealed JSON's UTF-8). The host checks the sealed address they received against it.
 */
export const sealedFingerprintOf = (sealed) => sha256(pad32('lunaspin:sealed:v1'), enc.encode(sealed));

/** For the tests: both implementations, so each can be checked against the other. */
export const _sealing = {
  web: { generate: () => web.generate(), seal: (k, t, c = '') => sealWith(web, k, t, c), open: (k, s, c = '') => openWith(web, k, s, c) },
  noble: { generate: () => noble.generate(), seal: (k, t, c = '') => sealWith(noble, k, t, c), open: (k, s, c = '') => openWith(noble, k, s, c) },
};
