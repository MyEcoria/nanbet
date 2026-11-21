import Big from 'big.js';
import wallets from '../config/wallets';
import type { User } from '../models/User.model';
import type { BalanceUpdateData } from '../types/crash.types';
import type { CryptoTicker } from '../types/wallet.types';

// Use high internal precision and always round down on financial calculations
Big.DP = 20;
Big.RM = Big.roundDown;

export const BALANCE_DECIMALS = 10;

export type BalanceFieldName =
  | 'balanceXNO'
  | 'balanceBAN'
  | 'balanceXRO'
  | 'balanceANA'
  | 'balanceXDG'
  | 'balanceNANUSD'
  | 'balanceNANBTC';

const BALANCE_FIELD_MAP: Record<CryptoTicker, BalanceFieldName> = {
  XNO: 'balanceXNO',
  BAN: 'balanceBAN',
  XRO: 'balanceXRO',
  ANA: 'balanceANA',
  XDG: 'balanceXDG',
  NANUSD: 'balanceNANUSD',
  NANBTC: 'balanceNANBTC',
};

export function isSupportedCurrency(currency: unknown): currency is CryptoTicker {
  return (
    typeof currency === 'string' &&
    Object.hasOwn(wallets, currency) &&
    Object.hasOwn(BALANCE_FIELD_MAP, currency)
  );
}

export function getBalanceField(currency: string): BalanceFieldName {
  if (!isSupportedCurrency(currency)) {
    throw new Error(`Invalid currency: ${currency}`);
  }
  return BALANCE_FIELD_MAP[currency];
}

export function toBig(value: string | number | Big | null | undefined): Big {
  if (value === null || value === undefined || value === '') {
    return new Big(0);
  }
  if (value instanceof Big) {
    return value;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Numeric value must be finite');
  }
  return new Big(String(value));
}

/**
 * Adds a positive delta to a balance using exact Big.js arithmetic.
 * Returns a fixed decimal string suitable for DECIMAL(30, 10) storage.
 */
export function addBalance(
  current: string | number | Big | null | undefined,
  delta: string | number | Big,
  decimals = BALANCE_DECIMALS
): string {
  const result = toBig(current).plus(toBig(delta));
  if (result.lt(0)) {
    throw new Error('Balance cannot be negative');
  }
  return result.round(decimals, Big.roundDown).toFixed(decimals);
}

/**
 * Subtracts a delta from a balance using exact Big.js arithmetic.
 * Throws if the resulting balance would be negative.
 */
export function subtractBalance(
  current: string | number | Big | null | undefined,
  delta: string | number | Big,
  decimals = BALANCE_DECIMALS
): string {
  const result = toBig(current).minus(toBig(delta));
  if (result.lt(0)) {
    throw new Error('Insufficient balance');
  }
  return result.round(decimals, Big.roundDown).toFixed(decimals);
}

/**
 * Multiplies two decimal values and rounds DOWN to `decimals` places.
 */
export function multiplyDown(
  a: string | number | Big,
  b: string | number | Big,
  decimals = BALANCE_DECIMALS
): string {
  return toBig(a).times(toBig(b)).round(decimals, Big.roundDown).toFixed(decimals);
}

/**
 * Compares two decimal amounts: -1 if a < b, 0 if a === b, 1 if a > b.
 */
export function compareDecimal(
  a: string | number | Big | null | undefined,
  b: string | number | Big | null | undefined
): number {
  return toBig(a).cmp(toBig(b));
}

export function formatBalanceUpdate(user: User): BalanceUpdateData {
  return {
    balanceXNO: Number(toBig(user.balanceXNO).toFixed(BALANCE_DECIMALS)),
    balanceBAN: Number(toBig(user.balanceBAN).toFixed(BALANCE_DECIMALS)),
    balanceXRO: Number(toBig(user.balanceXRO).toFixed(BALANCE_DECIMALS)),
    balanceANA: Number(toBig(user.balanceANA).toFixed(BALANCE_DECIMALS)),
    balanceXDG: Number(toBig(user.balanceXDG).toFixed(BALANCE_DECIMALS)),
    balanceNANUSD: Number(toBig(user.balanceNANUSD).toFixed(BALANCE_DECIMALS)),
    balanceNANBTC: Number(toBig(user.balanceNANBTC).toFixed(BALANCE_DECIMALS)),
  };
}
