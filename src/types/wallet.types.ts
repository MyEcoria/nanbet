import type { Converter } from '../utils/unit_converts';

export interface WalletConfig {
  mainAccountHot: string;
  RPC: string;
  WS: string[];
  converter: Converter;
  name: string;
  decimalsToShow: number;
  prefix: string;
  logo: string;
  explorer: string;
  maxBet: number;
}

export type WalletsConfig = Record<string, WalletConfig>;

export type CryptoTicker = 'XNO' | 'XRO' | 'BAN' | 'XDG' | 'ANA' | 'NANUSD' | 'NANBTC';

export interface NanswapWalletRequest {
  action: string;
  wallet?: string;
  account?: string;
  source?: string;
  destination?: string;
  amount?: string;
  ticker?: string;
  id?: string;
  count?: string;
}

export interface NanswapWalletResponse {
  account?: string;
  block?: string;
  error?: string;
  balance?: string;
  pending?: string;
  receivable?: string;
}

export interface AccountHistoryEntry {
  type: 'send' | 'receive' | string;
  account: string;
  amount: string;
  hash: string;
  local_timestamp?: string;
  height?: string;
}

export interface AccountHistoryResponse {
  account?: string;
  history?: AccountHistoryEntry[] | '';
  error?: string;
}

export interface SignedHeaders {
  'nodes-api-key': string;
  signature: string;
  ts: string;
}
