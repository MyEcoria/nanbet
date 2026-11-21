import ReconnectingWebSocket from 'reconnecting-websocket';
import { Op } from 'sequelize';
import type { Server as SocketIOServer } from 'socket.io';
import WS from 'ws';
import { SportsMatch } from '../models/SportsMatch.model';
import type { SportsOutcome } from '../types/sports.types';
import { logger } from '../utils/logger';
import { probabilityToOdds } from '../utils/odds';

const CLOB_WS_URL =
  process.env.POLYMARKET_CLOB_WS_URL || 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const DB_WRITE_THROTTLE_MS = 2000;
export const MAX_SPREAD_FOR_MIDPOINT = 0.1;

interface TokenRoute {
  matchId: string;
  outcome: SportsOutcome;
}

export interface MatchOdds {
  home: number;
  draw: number | null;
  away: number;
}

export interface MatchOddsSnapshot {
  odds: MatchOdds;
  updatedAt: number;
  isConnected: boolean;
  hasWideSpread: boolean;
}

export type BidAskResult =
  | { status: 'valid'; midpoint: number }
  | { status: 'wide_spread'; spread: number }
  | { status: 'invalid' };

/**
 * Pure helper evaluating bid/ask midpoint and detecting wide spreads
 * (e.g., during goals, red cards, or thin books) so callers can suspend betting.
 */
export function evaluateBidAskSpread(bestBidRaw?: string, bestAskRaw?: string): BidAskResult {
  const bid = Number.parseFloat(bestBidRaw ?? '');
  const ask = Number.parseFloat(bestAskRaw ?? '');
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid < 0 || ask <= 0 || ask < bid) {
    return { status: 'invalid' };
  }

  const spread = ask - bid;
  if (spread <= MAX_SPREAD_FOR_MIDPOINT) {
    return { status: 'valid', midpoint: (bid + ask) / 2 };
  }
  return { status: 'wide_spread', spread };
}

class SportsOddsService {
  private io: SocketIOServer | null = null;
  private ws: ReconnectingWebSocket | null = null;
  private connected = false;
  private tokenRoutes: Map<string, TokenRoute> = new Map();
  private currentOdds: Map<string, MatchOdds> = new Map();
  private lastOddsUpdateAt: Map<string, number> = new Map();
  private wideSpreadOutcomes: Map<string, Set<SportsOutcome>> = new Map();
  private lastTradePrice: Map<string, number> = new Map();
  private lastDbWrite: Map<string, number> = new Map();
  private pendingFlushTimers: Map<string, NodeJS.Timeout> = new Map();

  public start(io: SocketIOServer): void {
    this.io = io;
    this.connect();
  }

  public stop(): void {
    this.connected = false;
    for (const timer of this.pendingFlushTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingFlushTimers.clear();
    this.ws?.close();
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public getMatchOddsSnapshot(matchId: string): MatchOddsSnapshot | null {
    const odds = this.currentOdds.get(matchId);
    if (!odds) {
      return null;
    }

    const wideSet = this.wideSpreadOutcomes.get(matchId);
    return {
      odds: { ...odds },
      updatedAt: this.lastOddsUpdateAt.get(matchId) ?? 0,
      isConnected: this.connected,
      hasWideSpread: Boolean(wideSet && wideSet.size > 0),
    };
  }

  private connect(): void {
    this.ws = new ReconnectingWebSocket(CLOB_WS_URL, [], {
      WebSocket: WS,
      connectionTimeout: 10000,
      maxRetries: Infinity,
      maxReconnectionDelay: 15000,
      minReconnectionDelay: 1000,
    });

    this.ws.binaryType = 'nodebuffer';

    this.ws.addEventListener('open', () => {
      this.connected = true;
      logger.info('[SportsOdds] CLOB WebSocket connected');
      this.syncSubscriptions().catch((error) => {
        logger.error('[SportsOdds] Error resubscribing after connect', { error });
      });
    });

    this.ws.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data.toString());
        const messages = Array.isArray(data) ? data : [data];
        for (const message of messages) {
          this.handleMessage(message);
        }
      } catch {
        // Heartbeat/non-JSON frames are expected and ignored.
      }
    });

    this.ws.addEventListener('error', (error) => {
      logger.error('[SportsOdds] CLOB WebSocket error', { error });
    });

    this.ws.addEventListener('close', (event) => {
      this.connected = false;
      logger.warn('[SportsOdds] CLOB WebSocket closed', { code: event.code });
    });
  }

  // biome-ignore lint/suspicious/noExplicitAny: shape varies by event_type, narrowed per-branch below
  private handleMessage(message: any): void {
    if (!message || typeof message !== 'object') return;

    if (message.event_type === 'book') {
      const result = this.bestFromBook(message.bids, message.asks);
      this.applyBidAskResult(message.asset_id, result);
    } else if (message.event_type === 'price_change' && Array.isArray(message.price_changes)) {
      for (const change of message.price_changes) {
        const result = evaluateBidAskSpread(change.best_bid, change.best_ask);
        this.applyBidAskResult(change.asset_id, result);
      }
    } else if (message.event_type === 'best_bid_ask') {
      const result = evaluateBidAskSpread(message.best_bid, message.best_ask);
      this.applyBidAskResult(message.asset_id, result);
    } else if (message.event_type === 'last_trade_price') {
      const price = Number.parseFloat(message.price);
      if (Number.isFinite(price) && price > 0 && price < 1) {
        this.lastTradePrice.set(message.asset_id, price);
        this.updateOdds(message.asset_id, price);
      }
    }
  }

  private applyBidAskResult(tokenId: string, result: BidAskResult): void {
    const route = this.tokenRoutes.get(tokenId);
    if (!route) return;

    if (result.status === 'wide_spread') {
      let set = this.wideSpreadOutcomes.get(route.matchId);
      if (!set) {
        set = new Set();
        this.wideSpreadOutcomes.set(route.matchId, set);
      }
      set.add(route.outcome);
      return;
    }

    if (result.status === 'valid') {
      const set = this.wideSpreadOutcomes.get(route.matchId);
      if (set) {
        set.delete(route.outcome);
        if (set.size === 0) {
          this.wideSpreadOutcomes.delete(route.matchId);
        }
      }
      this.updateOdds(tokenId, result.midpoint);
    }
  }

  private bestFromBook(
    bids: Array<{ price: string }>,
    asks: Array<{ price: string }>
  ): BidAskResult {
    if (!bids?.length || !asks?.length) return { status: 'invalid' };
    const bestBid = Math.max(...bids.map((b) => Number.parseFloat(b.price)));
    const bestAsk = Math.min(...asks.map((a) => Number.parseFloat(a.price)));
    return evaluateBidAskSpread(String(bestBid), String(bestAsk));
  }

  private updateOdds(tokenId: string, probability: number): void {
    const route = this.tokenRoutes.get(tokenId);
    if (!route) return;

    const odds = probabilityToOdds(probability);
    const current = this.currentOdds.get(route.matchId) ?? { home: 2, draw: null, away: 2 };
    current[route.outcome] = odds;
    this.currentOdds.set(route.matchId, current);
    this.lastOddsUpdateAt.set(route.matchId, Date.now());

    this.io?.emit('sports:odds', {
      matchId: route.matchId,
      homeOdds: current.home,
      drawOdds: current.draw,
      awayOdds: current.away,
    });

    this.persistThrottled(route.matchId);
  }

  /**
   * Throttled DB persistence WITH trailing flush so the latest odds update
   * in any 2-second window is never silently dropped.
   */
  private persistThrottled(matchId: string): void {
    const now = Date.now();
    const last = this.lastDbWrite.get(matchId) ?? 0;
    const elapsed = now - last;

    if (elapsed >= DB_WRITE_THROTTLE_MS) {
      const existingTimer = this.pendingFlushTimers.get(matchId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.pendingFlushTimers.delete(matchId);
      }
      this.flushOddsToDb(matchId);
      return;
    }

    // Schedule a single trailing flush for the end of the throttle window
    if (!this.pendingFlushTimers.has(matchId)) {
      const delay = DB_WRITE_THROTTLE_MS - elapsed;
      const timer = setTimeout(() => {
        this.pendingFlushTimers.delete(matchId);
        this.flushOddsToDb(matchId);
      }, delay);
      this.pendingFlushTimers.set(matchId, timer);
    }
  }

  private flushOddsToDb(matchId: string): void {
    const latest = this.currentOdds.get(matchId);
    if (!latest) return;

    this.lastDbWrite.set(matchId, Date.now());
    SportsMatch.update(
      { homeOdds: latest.home, drawOdds: latest.draw, awayOdds: latest.away },
      { where: { id: matchId } }
    ).catch((error) => {
      logger.error('[SportsOdds] Failed to persist odds', { error, matchId });
    });
  }

  public async syncSubscriptions(): Promise<void> {
    const matches = await SportsMatch.findAll({
      where: { status: { [Op.in]: ['scheduled', 'live'] } },
    });

    this.tokenRoutes.clear();
    const activeMatchIds = new Set<string>();
    const assetIds: string[] = [];

    for (const match of matches) {
      activeMatchIds.add(match.id);
      this.tokenRoutes.set(match.homeTokenId, { matchId: match.id, outcome: 'home' });
      this.tokenRoutes.set(match.awayTokenId, { matchId: match.id, outcome: 'away' });
      assetIds.push(match.homeTokenId, match.awayTokenId);

      if (match.drawTokenId) {
        this.tokenRoutes.set(match.drawTokenId, { matchId: match.id, outcome: 'draw' });
        assetIds.push(match.drawTokenId);
      }

      if (!this.currentOdds.has(match.id)) {
        this.currentOdds.set(match.id, {
          home: Number.parseFloat(String(match.homeOdds)),
          draw: match.drawOdds === null ? null : Number.parseFloat(String(match.drawOdds)),
          away: Number.parseFloat(String(match.awayOdds)),
        });
      }
    }

    // Prune stale entries for finished/cancelled matches
    for (const matchId of Array.from(this.currentOdds.keys())) {
      if (!activeMatchIds.has(matchId)) {
        this.currentOdds.delete(matchId);
        this.lastOddsUpdateAt.delete(matchId);
        this.wideSpreadOutcomes.delete(matchId);
        const timer = this.pendingFlushTimers.get(matchId);
        if (timer) {
          clearTimeout(timer);
          this.pendingFlushTimers.delete(matchId);
        }
      }
    }

    if (assetIds.length === 0 || !this.ws || this.ws.readyState !== this.ws.OPEN) {
      return;
    }

    this.ws.send(
      JSON.stringify({
        type: 'market',
        assets_ids: assetIds,
        initial_dump: true,
      })
    );

    logger.info('[SportsOdds] Subscribed to CLOB market channel', {
      matchCount: matches.length,
      tokenCount: assetIds.length,
    });
  }
}

export const polymarketOddsService = new SportsOddsService();
