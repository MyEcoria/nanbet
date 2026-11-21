import 'dotenv/config';
import crypto from 'node:crypto';
import type {
  AccountHistoryEntry,
  AccountHistoryResponse,
  NanswapWalletRequest,
  NanswapWalletResponse,
  SignedHeaders,
} from '../types/wallet.types';
import { logger } from './logger';

const WALLET_RPC_TIMEOUT_MS = 30_000;

/**
 * Thrown when a withdrawal RPC call failed with an uncertain outcome
 * (timeout, network failure, HTTP 5xx, invalid JSON) where the block may
 * already have been broadcast on-chain. Must NOT trigger automatic refund.
 */
export class UncertainBroadcastError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UncertainBroadcastError';
  }
}

/**
 * Thrown when the RPC explicitly rejected the send before broadcast
 * (e.g., HTTP 4xx or RPC validation/balance error with no block hash).
 */
export class DefiniteSendFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DefiniteSendFailureError';
  }
}

function getEnvVar(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

export async function create_account(): Promise<string> {
  const body: NanswapWalletRequest = {
    action: 'account_create',
    wallet: getEnvVar('NANSWAP_NODES_WALLET_ID'),
  };

  const res = await fetch(`${getEnvVar('NANSWAP_NODES_WALLET_RPC')}ALL`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...getSignedHeaders(body, 'ALL'),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(WALLET_RPC_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`Failed to create account: RPC HTTP ${res.status}`);
  }

  const resData = (await res.json()) as NanswapWalletResponse;

  if (!resData.account) {
    throw new Error(`Failed to create account: ${resData.error || 'no account returned'}`);
  }

  return resData.account;
}

/**
 * Broadcasts a feeless transaction via the Nanswap Wallet RPC.
 * Throws DefiniteSendFailureError on explicit pre-broadcast rejection,
 * or UncertainBroadcastError on timeout / network / 5xx / malformed response.
 */
export async function sendFeeless(
  ticker: string,
  fromAccount: string,
  toAccount: string,
  rawAmount: string,
  idempotencyId?: string
): Promise<string> {
  logger.info(`Sending ${ticker}`, {
    from: fromAccount,
    to: toAccount,
    amount: rawAmount,
    idempotencyId,
  });

  const body: NanswapWalletRequest = {
    action: 'send',
    wallet: getEnvVar('NANSWAP_NODES_WALLET_ID'),
    source: fromAccount,
    destination: toAccount,
    amount: rawAmount,
    ticker: ticker,
    ...(idempotencyId ? { id: idempotencyId } : {}),
  };

  let res: Response;
  try {
    res = await fetch(`${getEnvVar('NANSWAP_NODES_WALLET_RPC')}ALL`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getSignedHeaders(body, 'ALL'),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(WALLET_RPC_TIMEOUT_MS),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error(`${ticker} send network/timeout error (uncertain state)`, {
      error: msg,
      idempotencyId,
    });
    throw new UncertainBroadcastError(`Network or timeout error during send: ${msg}`);
  }

  if (res.status >= 500) {
    const text = await res.text().catch(() => '');
    logger.error(`${ticker} send returned HTTP ${res.status} (uncertain state)`, {
      status: res.status,
      body: text.slice(0, 200),
      idempotencyId,
    });
    throw new UncertainBroadcastError(`Wallet RPC HTTP ${res.status}`);
  }

  let resData: NanswapWalletResponse;
  try {
    resData = (await res.json()) as NanswapWalletResponse;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error(`${ticker} send returned invalid JSON (uncertain state)`, {
      status: res.status,
      error: msg,
      idempotencyId,
    });
    throw new UncertainBroadcastError(`Wallet RPC invalid JSON response (HTTP ${res.status})`);
  }

  if (!res.ok) {
    const errMsg = resData.error || `Wallet RPC HTTP ${res.status}`;
    logger.error(`${ticker} send rejected (HTTP ${res.status})`, {
      error: errMsg,
      idempotencyId,
    });
    throw new DefiniteSendFailureError(errMsg);
  }

  if (resData.block) {
    logger.info(`${ticker} sent successfully`, { block: resData.block, idempotencyId });
    return resData.block;
  }

  const errMsg = resData.error || 'Unknown RPC error';
  logger.error(`${ticker} send failed`, { error: errMsg, idempotencyId });
  throw new DefiniteSendFailureError(errMsg);
}

export async function getAccountBalance(
  address: string,
  ticker: string
): Promise<NanswapWalletResponse> {
  const body: NanswapWalletRequest = {
    action: 'account_balance',
    account: address,
  };

  const res = await fetch(getEnvVar('NANSWAP_NODES_WALLET_RPC') + ticker, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...getSignedHeaders(body, ticker),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(WALLET_RPC_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`getAccountBalance failed for ${ticker}: HTTP ${res.status}`);
  }

  const resData = (await res.json()) as NanswapWalletResponse;
  return resData;
}

export async function getAccountHistory(
  address: string,
  ticker: string,
  count = 20
): Promise<AccountHistoryEntry[]> {
  const body: NanswapWalletRequest = {
    action: 'account_history',
    account: address,
    count: String(count),
  };

  const res = await fetch(getEnvVar('NANSWAP_NODES_WALLET_RPC') + ticker, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...getSignedHeaders(body, ticker),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(WALLET_RPC_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`getAccountHistory failed for ${ticker}: HTTP ${res.status}`);
  }

  const resData = (await res.json()) as AccountHistoryResponse;
  if (!Array.isArray(resData.history)) {
    return [];
  }
  return resData.history;
}

function getSignedHeaders(message: NanswapWalletRequest, ticker = 'ALL'): SignedHeaders {
  const messageToSign = {
    ticker,
    params: message,
    ts: Date.now().toString(),
  };

  const signature = crypto
    .createHmac('sha256', getEnvVar('NANSWAP_NODES_WALLET_SECRET_KEY'))
    .update(JSON.stringify(messageToSign))
    .digest('hex');

  const headers: SignedHeaders = {
    'nodes-api-key': getEnvVar('NANSWAP_NODES_WALLET_API_KEY'),
    signature: signature,
    ts: messageToSign.ts,
  };

  return headers;
}
