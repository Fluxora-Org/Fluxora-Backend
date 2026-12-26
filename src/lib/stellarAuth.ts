import { createPublicKey, verify } from 'node:crypto';
import {
  classifyStellarAddress,
  crc16XModem,
  decodeStellarBase32,
  STELLAR_STRKEY_ALPHABET,
  STELLAR_STRKEY_VERSION,
} from '../validation/stellarAddress.js';

/** Default and maximum challenge TTL in seconds (5 minutes). */
export const AUTH_CHALLENGE_TTL_SECONDS = 300;

/** ASN.1 SPKI DER prefix for a raw 32-byte Ed25519 public key (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface AuthChallengeParams {
  address: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  domain: string;
}

/**
 * Format a server-issued authentication challenge into deterministic canonical text.
 * Clients sign the UTF-8 bytes of this exact string with their Stellar Ed25519 keypair.
 */
export function formatAuthChallenge(params: AuthChallengeParams): string {
  return [
    'Fluxora Authentication Challenge',
    `Domain: ${params.domain}`,
    `Address: ${params.address}`,
    `Nonce: ${params.nonce}`,
    `Issued At: ${params.issuedAt}`,
    `Expires At: ${params.expiresAt}`,
  ].join('\n');
}

/**
 * Extract the 64-character hex nonce from a canonical challenge string.
 * Returns null if the challenge does not contain a well-formed Nonce line.
 */
export function parseNonceFromChallenge(challenge: string): string | null {
  if (typeof challenge !== 'string' || challenge.length === 0) {
    return null;
  }
  const match = challenge.match(/^Nonce:\s*([0-9a-f]{64})$/m);
  return match?.[1] ?? null;
}

/**
 * Decode a valid Stellar account public key (`G…`) into its raw 32-byte
 * Ed25519 public key. Returns null for any invalid or non-account address.
 */
export function decodeStellarEd25519PublicKey(address: string): Buffer | null {
  const classification = classifyStellarAddress(address);
  if (!classification.valid || classification.kind !== 'account') {
    return null;
  }
  const decoded = decodeStellarBase32(address);
  if (!decoded || decoded.length !== 35) {
    return null;
  }
  return Buffer.from(decoded.slice(1, 33));
}

/**
 * Encode a raw 32-byte Ed25519 public key into a Stellar StrKey account address (`G…`).
 */
export function encodeStellarPublicKey(rawPublicKey: Uint8Array): string {
  if (rawPublicKey.length !== 32) {
    throw new RangeError('Ed25519 public key must be exactly 32 bytes');
  }
  const payload = [STELLAR_STRKEY_VERSION.account, ...rawPublicKey];
  const checksum = crc16XModem(payload);
  const full = [...payload, checksum & 0xff, (checksum >> 8) & 0xff];

  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of full) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += STELLAR_STRKEY_ALPHABET[(value >> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += STELLAR_STRKEY_ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return output;
}

function decodeSignature(signature: string): Buffer | null {
  if (typeof signature !== 'string') return null;
  const trimmed = signature.trim();
  if (trimmed.length === 0) return null;

  // Accept 128-char hex or standard base64 representing a 64-byte Ed25519 signature.
  if (/^[0-9a-fA-F]{128}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    return null;
  }
  const buf = Buffer.from(trimmed, 'base64');
  if (buf.length !== 64) {
    return null;
  }
  return buf;
}

/**
 * Verify an Ed25519 signature over `message` against a Stellar account address (`G…`).
 * Equivalent to `@stellar/stellar-sdk` `Keypair.fromPublicKey(address).verify(data, sig)`.
 */
export function verifyStellarSignature(
  address: string,
  message: string | Buffer,
  signature: string,
): boolean {
  const rawPubKey = decodeStellarEd25519PublicKey(address);
  if (!rawPubKey) return false;

  const sigBuf = decodeSignature(signature);
  if (!sigBuf) return false;

  try {
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, rawPubKey]);
    const publicKey = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
    const messageBuf = Buffer.isBuffer(message) ? message : Buffer.from(message, 'utf8');
    return verify(null, messageBuf, publicKey, sigBuf);
  } catch {
    return false;
  }
}
