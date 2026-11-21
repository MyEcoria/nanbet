import crypto from 'node:crypto';
import { tools } from 'nanocurrency-web';

/**
 * Generates a cryptographically secure 256-bit opaque authentication token.
 */
export function generateAuthToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Hashes an authentication token with SHA-256 before storing or querying in DB.
 */
export function hashAuthToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Canonicalizes a Nano address (normalizing xrb_ and nano_ prefixes to nano_)
 * by deriving the public key and re-encoding it as a canonical nano_ address.
 * Throws if the address is invalid.
 */
export function canonicalizeNanoAddress(address: string): string {
  if (typeof address !== 'string' || !tools.validateAddress(address)) {
    throw new Error('Invalid Nano address');
  }
  const publicKey = tools.addressToPublicKey(address);
  return tools.publicKeyToAddress(publicKey);
}
