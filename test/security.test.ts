import { describe, expect, it } from 'bun:test';
import type { Response } from 'express';
import { getAllowedHostnames, getAllowedOrigins } from '../src/config/cors';
import { constantTimeCompare } from '../src/middlewares/admin.middleware';
import { extractBearerToken } from '../src/middlewares/auth.middleware';
import { determineStrictResolution } from '../src/services/polymarket-sync.service';
import { evaluateBidAskSpread } from '../src/services/sports-odds.service';
import {
  _resetSSEStateForTests,
  addClient,
  isClientConnected,
  sendAuthenticatedEvent,
} from '../src/services/sse.service';
import {
  canonicalizeNanoAddress,
  generateAuthToken,
  hashAuthToken,
} from '../src/utils/auth-token';
import {
  addBalance,
  compareDecimal,
  getBalanceField,
  isSupportedCurrency,
  multiplyDown,
  subtractBalance,
} from '../src/utils/balance';
import {
  extractAddressBody,
  parsePagination,
  validateAndNormalizeAmount,
  validateCryptoAddress,
} from '../src/utils/currency';
import {
  calculateCrashPoint,
  calculateMultiplier,
  calculateTimeToMultiplier,
  verifyCrashPoint,
  verifyHash,
} from '../src/utils/provably-fair';
import { Converter } from '../src/utils/unit_converts';

describe('CRIT-02 & MED-04: Auth tokens and Nano address canonicalization', () => {
  it('generates unique 256-bit hex tokens via CSPRNG', () => {
    const t1 = generateAuthToken();
    const t2 = generateAuthToken();
    expect(t1).toMatch(/^[0-9a-f]{64}$/);
    expect(t2).toMatch(/^[0-9a-f]{64}$/);
    expect(t1).not.toBe(t2);
  });

  it('hashes tokens deterministically with SHA-256 and never equals plaintext', () => {
    const token = generateAuthToken();
    const hash = hashAuthToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(token);
    expect(hashAuthToken(token)).toBe(hash);
  });

  it('canonicalizes xrb_ and nano_ addresses for the same keypair to identical nano_ address', () => {
    const nanoAddr = 'nano_13nbbqp5bxaxzw7n5ctqxr9q54dfj7q56u9yjmhhtb3reu6cfzyjkyho4a4n';
    const xrbAddr = nanoAddr.replace('nano_', 'xrb_');
    expect(canonicalizeNanoAddress(nanoAddr)).toBe(nanoAddr);
    expect(canonicalizeNanoAddress(xrbAddr)).toBe(nanoAddr);
  });

  it('rejects invalid Nano addresses during canonicalization', () => {
    expect(() =>
      canonicalizeNanoAddress('nano_13nbbqp5bxaxzw7n5ctqxr9q54dfj7q56u9yjmhhtb3reu6cfzyjkyho4a4a')
    ).toThrow();
  });
});

describe('HIGH-01: Provably Fair exponential curve alignment', () => {
  it('aligns calculateMultiplier with calculateTimeToMultiplier across multipliers', () => {
    for (const target of [1.0, 1.5, 2.0, 3.5, 5.0, 10.0]) {
      const elapsedMs = calculateTimeToMultiplier(target);
      const reached = calculateMultiplier(elapsedMs);
      expect(Math.abs(reached - target)).toBeLessThanOrEqual(0.01);
    }
  });

  it('handles non-positive or non-finite inputs safely', () => {
    expect(calculateMultiplier(0)).toBe(1.0);
    expect(calculateMultiplier(-500)).toBe(1.0);
    expect(calculateMultiplier(Number.NaN)).toBe(1.0);
    expect(calculateTimeToMultiplier(1.0)).toBe(0);
    expect(calculateTimeToMultiplier(0.5)).toBe(0);
  });

  it('verifies crash points consistently with optional clientSeed', () => {
    const seed = 'a'.repeat(64);
    const cp = calculateCrashPoint(seed, 0.01, 'public-salt');
    expect(cp).toBeGreaterThanOrEqual(1.0);
    expect(cp).toBeLessThanOrEqual(10.0);
    expect(verifyCrashPoint(seed, cp, 0.01, 'public-salt')).toBe(true);
    expect(verifyHash(seed, hashAuthToken(seed))).toBe(true);
  });
});

describe('HIGH-02: SSE one-time auth cache & duplicate connection protection', () => {
  function createMockResponse() {
    const headers: Record<string, string> = {};
    const written: string[] = [];
    const listeners: Record<string, Array<() => void>> = {};
    const res = {
      setHeader(k: string, v: string) {
        headers[k.toLowerCase()] = v;
      },
      write(chunk: string) {
        written.push(chunk);
        return true;
      },
      end() {},
      on(event: string, cb: () => void) {
        listeners[event] = listeners[event] || [];
        listeners[event].push(cb);
      },
      triggerClose() {
        for (const cb of listeners.close || []) cb();
      },
    };
    return { res: res as unknown as Response, headers, written, triggerClose: res.triggerClose };
  }

  it('does not set Access-Control-Allow-Origin: *, rejects duplicates, and delivers cached auth only once', () => {
    _resetSSEStateForTests();
    const sessionId = 'test-session-1';

    // Auth arrives before SSE connects -> cached once
    const liveDelivered = sendAuthenticatedEvent(sessionId, 'nano_test', 'secret-token-123');
    expect(liveDelivered).toBe(false);

    // First client connects -> receives token once and does NOT get ACAO: *
    const first = createMockResponse();
    const r1 = addClient(sessionId, first.res);
    expect(r1.ok).toBe(true);
    expect(first.headers['access-control-allow-origin']).toBeUndefined();
    expect(first.written.some((w) => w.includes('secret-token-123'))).toBe(true);

    // Second concurrent client on same sessionId is rejected with 409
    const duplicate = createMockResponse();
    const r2 = addClient(sessionId, duplicate.res);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.status).toBe(409);
    }

    // First disconnects, third reconnects -> cached token was already deleted (one-time)
    first.triggerClose();
    expect(isClientConnected(sessionId)).toBe(false);

    const third = createMockResponse();
    const r3 = addClient(sessionId, third.res);
    expect(r3.ok).toBe(true);
    expect(third.written.some((w) => w.includes('secret-token-123'))).toBe(false);
    expect(third.written.some((w) => w.includes('"type":"connected"'))).toBe(true);

    _resetSSEStateForTests();
  });
});

describe('HIGH-03: CORS validation and Bearer-only auth extraction', () => {
  it('rejects wildcard ORIGIN in production', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevOrigin = process.env.ORIGIN;
    try {
      process.env.NODE_ENV = 'production';
      process.env.ORIGIN = '*';
      expect(() => getAllowedOrigins()).toThrow();

      process.env.ORIGIN = 'https://nanbet.io, https://www.nanbet.io/';
      expect(getAllowedOrigins()).toEqual(['https://nanbet.io', 'https://www.nanbet.io']);
      expect(getAllowedHostnames()).toEqual(['nanbet.io', 'www.nanbet.io']);
    } finally {
      process.env.NODE_ENV = prevEnv;
      process.env.ORIGIN = prevOrigin;
    }
  });

  it('requires explicit Bearer prefix in Authorization header', () => {
    expect(extractBearerToken('Bearer abc123')).toBe('abc123');
    expect(extractBearerToken('abc123')).toBeNull();
    expect(extractBearerToken('Basic abc123')).toBeNull();
    expect(extractBearerToken('Bearer   ')).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();
  });
});

describe('HIGH-04: Big.js financial arithmetic and megaToRaw integer rounding', () => {
  it('avoids IEEE-754 floating-point drift on balances', () => {
    expect(addBalance('0.1', '0.2')).toBe('0.3000000000');
    expect(subtractBalance('0.3', '0.1')).toBe('0.2000000000');
    expect(multiplyDown('1.23456789', '1.99', 10)).toBe('2.4567901011');
    expect(compareDecimal('0.3000000000', '0.3')).toBe(0);
    expect(() => subtractBalance('1', '1.0000000001')).toThrow('Insufficient balance');
  });

  it('always outputs integer raw strings in megaToRaw (including excess NANUSD decimals)', () => {
    const nanUsdConverter = new Converter('NANUSD');
    const raw = nanUsdConverter.megaToRaw('0.1234567');
    expect(raw).toBe('123456');
    expect(raw.includes('.')).toBe(false);
  });
});

describe('HIGH-06: Input validation (NaN, Infinity, prototype keys, Nano checksums, pagination)', () => {
  it('blocks NaN, Infinity, negative numbers, and prototype keys', () => {
    expect(validateAndNormalizeAmount(Number.NaN, 'XNO').valid).toBe(false);
    expect(validateAndNormalizeAmount(Number.POSITIVE_INFINITY, 'XNO').valid).toBe(false);
    expect(validateAndNormalizeAmount(-1, 'XNO').valid).toBe(false);
    expect(validateAndNormalizeAmount(1, 'toString').valid).toBe(false);
    expect(validateAndNormalizeAmount(1, '__proto__').valid).toBe(false);
    expect(validateAndNormalizeAmount(1, 'constructor').valid).toBe(false);
    expect(isSupportedCurrency('toString')).toBe(false);
    expect(() => getBalanceField('constructor')).toThrow();
  });

  it('validates cryptographic Blake2b-40 checksum across Nano forks including 67-char NANBTC', () => {
    const validXno = 'nano_13nbbqp5bxaxzw7n5ctqxr9q54dfj7q56u9yjmhhtb3reu6cfzyjkyho4a4n';
    const validNanBtc = 'nanbtc_13nbbqp5bxaxzw7n5ctqxr9q54dfj7q56u9yjmhhtb3reu6cfzyjkyho4a4n';
    const invalidChecksum = 'nanbtc_13nbbqp5bxaxzw7n5ctqxr9q54dfj7q56u9yjmhhtb3reu6cfzyjkyho4a4a';

    expect(validNanBtc.length).toBe(67);
    expect(validateCryptoAddress(validXno, 'XNO')).toBe(true);
    expect(validateCryptoAddress(validNanBtc, 'NANBTC')).toBe(true);
    expect(validateCryptoAddress(invalidChecksum, 'NANBTC')).toBe(false);
    expect(validateCryptoAddress(validXno, 'NANBTC')).toBe(false);
    expect(extractAddressBody(validXno)).toBe(extractAddressBody(validNanBtc));
  });

  it('clamps pagination bounds against NaN, negative, and huge values', () => {
    expect(parsePagination('10000000', '-50')).toEqual({ limit: 100, offset: 0 });
    expect(parsePagination('abc', 'def')).toEqual({ limit: 20, offset: 0 });
    expect(parsePagination('0', '15')).toEqual({ limit: 1, offset: 15 });
  });
});

describe('CRIT-05: Sports odds spread check & strict market resolution', () => {
  it('flags wide spreads instead of silently hiding them', () => {
    expect(evaluateBidAskSpread('0.48', '0.52')).toEqual({ status: 'valid', midpoint: 0.5 });
    const wide = evaluateBidAskSpread('0.20', '0.80');
    expect(wide.status).toBe('wide_spread');
    expect(evaluateBidAskSpread('abc', '0.50')).toEqual({ status: 'invalid' });
  });

  it('voids cancelled 50/50 or 33/33/33 markets instead of paying home', () => {
    expect(
      determineStrictResolution([
        { key: 'home', price: 0.5 },
        { key: 'away', price: 0.5 },
      ]).kind
    ).toBe('void');

    expect(
      determineStrictResolution([
        { key: 'home', price: 0.34 },
        { key: 'draw', price: 0.33 },
        { key: 'away', price: 0.33 },
      ]).kind
    ).toBe('void');

    expect(
      determineStrictResolution([
        { key: 'home', price: 0.99 },
        { key: 'away', price: 0.01 },
      ])
    ).toEqual({ kind: 'winner', winner: 'home', winningPrice: 0.99 });
  });
});

describe('MED-01: Constant-time admin key verification', () => {
  it('matches identical secrets and rejects different lengths/values', () => {
    expect(constantTimeCompare('super-secret-admin-key', 'super-secret-admin-key')).toBe(true);
    expect(constantTimeCompare('super-secret-admin-key', 'super-secret-admin-keX')).toBe(false);
    expect(constantTimeCompare('short', 'super-secret-admin-key')).toBe(false);
  });
});
