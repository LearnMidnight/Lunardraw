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

// Web Crypto exists only on https pages and localhost. On a plain-http test site (a Local
// WordPress), the fingerprints fall back to @noble/hashes' SHA-256 (the same hash). The sealed
// address needs Web Crypto and says so.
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

/** Web Crypto, or a clear error: the sealed address can't be made on a plain-http page. */
function webCrypto() {
  if (!subtle) throw new Error('The sealed address needs Web Crypto: open this page over https (or on localhost).');
  return subtle;
}

const b64u = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const EC = { name: 'ECDH', namedCurve: 'P-256' };
const INFO = enc.encode('lunaspin:address:v1');

/** The host's prize key pair, made in the host's browser. The private half never leaves it (keep a backup). */
export async function generateHostKeys() {
  const kp = await webCrypto().generateKey(EC, true, ['deriveBits']);
  return { publicJwk: await webCrypto().exportKey('jwk', kp.publicKey), privateJwk: await webCrypto().exportKey('jwk', kp.privateKey) };
}

async function aesKey(privateKey, publicKey, salt) {
  const shared = await webCrypto().deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  const hk = await webCrypto().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return webCrypto().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: INFO }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/**
 * Lock `text` (the winner's address, as they typed it) so only the holder of the host's private key
 * can read it. `context` (for example the giveaway code and the winning ticket) is bound in, so a
 * sealed address can't be moved to another giveaway or ticket. Returns a short JSON string.
 */
export async function sealForHost(hostPublicJwk, text, context = '') {
  const hostKey = await webCrypto().importKey('jwk', hostPublicJwk, EC, false, []);
  const eph = await webCrypto().generateKey(EC, true, ['deriveBits']);
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(eph.privateKey, hostKey, salt);
  const ct = new Uint8Array(await webCrypto().encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(context) }, key, enc.encode(text)));
  const epk = await webCrypto().exportKey('jwk', eph.publicKey);
  return JSON.stringify({ v: 1, epk: { kty: epk.kty, crv: epk.crv, x: epk.x, y: epk.y }, salt: b64u(salt), iv: b64u(iv), ct: b64u(ct) });
}

/** The host opens a sealed address with their private key. Throws if it was changed or sealed for another context. */
export async function openAsHost(hostPrivateJwk, sealed, context = '') {
  const s = JSON.parse(sealed);
  if (s.v !== 1) throw new Error('unknown sealed address version');
  const priv = await webCrypto().importKey('jwk', hostPrivateJwk, EC, false, ['deriveBits']);
  const epk = await webCrypto().importKey('jwk', { ...s.epk, ext: true }, EC, false, []);
  const key = await aesKey(priv, epk, unb64u(s.salt));
  const pt = await webCrypto().decrypt({ name: 'AES-GCM', iv: unb64u(s.iv), additionalData: enc.encode(context) }, key, unb64u(s.ct));
  return new TextDecoder().decode(pt);
}
