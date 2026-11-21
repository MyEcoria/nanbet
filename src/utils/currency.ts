import Big from 'big.js';
import { tools } from 'nanocurrency-web';
import wallets from '../config/wallets';
import { isSupportedCurrency } from './balance';

export function validateAndNormalizeAmount(
  amount: unknown,
  currency: unknown
): {
  valid: boolean;
  normalizedAmount?: number;
  normalizedString?: string;
  error?: string;
} {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    return { valid: false, error: 'Invalid amount format' };
  }

  if (amount <= 0) {
    return { valid: false, error: 'Amount must be greater than 0' };
  }

  if (!isSupportedCurrency(currency)) {
    return { valid: false, error: 'Invalid currency' };
  }

  const wallet = wallets[currency];
  const decimals = wallet.decimalsToShow;

  let normalizedBig: Big;
  try {
    normalizedBig = new Big(String(amount)).round(decimals, Big.roundDown);
  } catch {
    return { valid: false, error: 'Invalid amount format' };
  }

  if (normalizedBig.lte(0)) {
    return { valid: false, error: 'Amount too small for currency precision' };
  }

  const normalizedString = normalizedBig.toFixed(decimals);
  const normalizedAmount = Number(normalizedString);

  if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
    return { valid: false, error: 'Invalid amount' };
  }

  return {
    valid: true,
    normalizedAmount,
    normalizedString,
  };
}

export function getCurrencyDecimals(currency: string): number {
  if (!isSupportedCurrency(currency)) {
    return 2;
  }
  return wallets[currency].decimalsToShow;
}

/**
 * Validates that a crypto address matches the expected currency prefix,
 * format, and cryptographic Blake2b-40 checksum.
 */
export function validateCryptoAddress(address: unknown, currency: unknown): boolean {
  if (typeof address !== 'string' || !isSupportedCurrency(currency)) {
    return false;
  }

  const walletConfig = wallets[currency];
  const prefix = walletConfig.prefix;
  const addressRegex = new RegExp(`^${prefix}_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$`);

  if (!addressRegex.test(address)) {
    return false;
  }

  // All Nano-fork addresses share the exact same 60-char body (public key + Blake2b-40 checksum).
  // Normalize the prefix to nano_ and verify the cryptographic checksum via nanocurrency-web.
  const asNanoAddress = `nano_${address.slice(prefix.length + 1)}`;
  return tools.validateAddress(asNanoAddress);
}

/**
 * Extracts the 60-character account body from any Nano-fork address (prefix_<60chars>).
 */
export function extractAddressBody(address: string): string {
  const idx = address.indexOf('_');
  return idx === -1 ? address : address.slice(idx + 1);
}

/**
 * Safely parses and clamps pagination parameters.
 */
export function parsePagination(
  rawLimit: unknown,
  rawOffset: unknown,
  defaults: { defaultLimit?: number; maxLimit?: number } = {}
): { limit: number; offset: number } {
  const defaultLimit = defaults.defaultLimit ?? 20;
  const maxLimit = defaults.maxLimit ?? 100;

  const parsedLimit =
    rawLimit !== undefined && rawLimit !== ''
      ? Number.parseInt(String(rawLimit), 10)
      : defaultLimit;
  const parsedOffset =
    rawOffset !== undefined && rawOffset !== '' ? Number.parseInt(String(rawOffset), 10) : 0;

  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(1, parsedLimit), maxLimit)
    : defaultLimit;
  const offset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;

  return { limit, offset };
}
