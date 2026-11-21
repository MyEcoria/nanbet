import { Op } from 'sequelize';
import type { Server as SocketIOServer } from 'socket.io';
import { sequelize } from '../config/database';
import wallets from '../config/wallets';
import { SportsBet } from '../models/SportsBet.model';
import { SportsMatch } from '../models/SportsMatch.model';
import { User } from '../models/User.model';
import type { SportsMatchSummary, SportsOutcome } from '../types/sports.types';
import {
  addBalance,
  compareDecimal,
  formatBalanceUpdate,
  getBalanceField,
  isSupportedCurrency,
  multiplyDown,
  subtractBalance,
  toBig,
} from '../utils/balance';
import { logger } from '../utils/logger';
import { polymarketOddsService } from './sports-odds.service';

const MIN_BETTABLE_ODDS = 1.1;
const MIN_LIQUIDITY_USD = Number.parseFloat(process.env.SPORTS_MIN_LIQUIDITY_USD || '500');
// Maximum cumulative exposure across all users on a single match (as a multiple of wallet.maxBet)
const MATCH_EXPOSURE_MULTIPLIER = Number.parseFloat(
  process.env.SPORTS_MATCH_EXPOSURE_MULTIPLIER || '5'
);
// Maximum age of market sync / CLOB odds update before rejecting bets (ms)
const MAX_ODDS_STALE_MS = Number.parseInt(process.env.SPORTS_MAX_ODDS_STALE_MS || '180000', 10);

class SportsService {
  private io: SocketIOServer | null = null;
  private betAttempts: Map<string, number[]> = new Map();

  public setIO(io: SocketIOServer): void {
    this.io = io;
  }

  public async listMatches(): Promise<SportsMatchSummary[]> {
    const matches = await SportsMatch.findAll({
      where: {
        [Op.or]: [
          {
            liquidity: {
              [Op.ne]: null,
              [Op.gte]: MIN_LIQUIDITY_USD,
            },
          },
          { status: { [Op.in]: ['finished', 'cancelled'] } },
        ],
      },
      order: [['startTime', 'ASC']],
    });

    return matches.map((match) => {
      const liveSnapshot = polymarketOddsService.getMatchOddsSnapshot(match.id);
      const useLive = liveSnapshot && liveSnapshot.updatedAt > 0;

      return {
        id: match.id,
        sport: match.sport,
        homeTeam: match.homeTeam,
        awayTeam: match.awayTeam,
        homeFlag: match.homeFlag,
        awayFlag: match.awayFlag,
        startTime: match.startTime.toISOString(),
        status: match.status,
        homeOdds: useLive ? liveSnapshot.odds.home : Number.parseFloat(String(match.homeOdds)),
        drawOdds:
          match.drawOdds === null
            ? null
            : useLive
              ? liveSnapshot.odds.draw
              : Number.parseFloat(String(match.drawOdds)),
        awayOdds: useLive ? liveSnapshot.odds.away : Number.parseFloat(String(match.awayOdds)),
        winningOutcome: match.winningOutcome,
      };
    });
  }

  public async placeBet(
    userId: string,
    matchId: string,
    outcome: SportsOutcome,
    amount: number,
    currency: string
  ): Promise<{
    success: boolean;
    betId?: string;
    odds?: number;
    potentialPayout?: number;
    error?: string;
    code?: string;
  }> {
    if (!this.checkRateLimit(userId)) {
      return { success: false, error: 'Too many bet attempts. Please wait.', code: 'RATE_LIMIT' };
    }

    if (!isSupportedCurrency(currency)) {
      return { success: false, error: 'Invalid currency', code: 'INVALID_CURRENCY' };
    }

    if (typeof matchId !== 'string' || matchId.trim() === '') {
      return { success: false, error: 'Invalid match ID', code: 'MATCH_NOT_FOUND' };
    }

    const wallet = wallets[currency];

    if (!Number.isFinite(amount) || amount <= 0) {
      return { success: false, error: 'Invalid bet amount', code: 'INVALID_AMOUNT' };
    }

    const amountStr = toBig(amount).toFixed(wallet.decimalsToShow);

    if (compareDecimal(amountStr, wallet.maxBet) > 0) {
      return { success: false, error: `Maximum bet is ${wallet.maxBet}`, code: 'BET_TOO_HIGH' };
    }

    // Require live CLOB feed connection so odds are not stale/disconnected
    const requireClob = process.env.SPORTS_REQUIRE_CLOB !== 'false';
    if (requireClob && !polymarketOddsService.isConnected()) {
      return {
        success: false,
        error: 'Live odds feed is temporarily unavailable. Please try again shortly.',
        code: 'ODDS_UNAVAILABLE',
      };
    }

    const balanceField = getBalanceField(currency);

    try {
      const result = await sequelize.transaction(async (t) => {
        const match = await SportsMatch.findByPk(matchId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!match) {
          throw new Error('MATCH_NOT_FOUND');
        }

        // Strict pre-match cutoff: disable betting as soon as kickoff is reached (prevents past-posting)
        const now = Date.now();
        if (match.status !== 'scheduled' || now >= new Date(match.startTime).getTime()) {
          throw new Error('BETTING_CLOSED');
        }

        // Strictly require synced liquidity >= MIN_LIQUIDITY_USD (NULL and 0 are rejected)
        if (
          match.liquidity === null ||
          Number.parseFloat(String(match.liquidity)) < MIN_LIQUIDITY_USD
        ) {
          throw new Error('BETTING_CLOSED');
        }

        if (outcome === 'draw' && match.drawOdds === null) {
          throw new Error('INVALID_OUTCOME');
        }

        // Validate real-time odds freshness and spread from CLOB service
        const liveSnapshot = polymarketOddsService.getMatchOddsSnapshot(matchId);
        if (liveSnapshot?.hasWideSpread) {
          throw new Error('ODDS_SUSPENDED');
        }

        const lastSyncMs = match.lastSyncedAt ? new Date(match.lastSyncedAt).getTime() : 0;
        const latestUpdateMs = Math.max(liveSnapshot?.updatedAt ?? 0, lastSyncMs);
        if (now - latestUpdateMs > MAX_ODDS_STALE_MS) {
          throw new Error('ODDS_STALE');
        }

        const useLiveOdds =
          liveSnapshot !== null &&
          liveSnapshot.updatedAt > 0 &&
          liveSnapshot.updatedAt >= lastSyncMs;

        const rawOdds = useLiveOdds
          ? outcome === 'home'
            ? liveSnapshot.odds.home
            : outcome === 'draw'
              ? liveSnapshot.odds.draw
              : liveSnapshot.odds.away
          : outcome === 'home'
            ? Number.parseFloat(String(match.homeOdds))
            : outcome === 'draw'
              ? Number.parseFloat(String(match.drawOdds))
              : Number.parseFloat(String(match.awayOdds));

        if (rawOdds === null || !Number.isFinite(rawOdds) || rawOdds < MIN_BETTABLE_ODDS) {
          throw new Error('ODDS_TOO_LOW');
        }

        // Cumulative exposure check: prevent circumventing wallet.maxBet via repeated bets on the same match
        const existingMatchBets = await SportsBet.findAll({
          where: { matchId, currency, status: 'pending' },
          attributes: ['userId', 'amount'],
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        let userMatchExposure = toBig(0);
        let totalMatchExposure = toBig(0);
        for (const existing of existingMatchBets) {
          const betAmt = toBig(existing.amount);
          totalMatchExposure = totalMatchExposure.plus(betAmt);
          if (existing.userId === userId) {
            userMatchExposure = userMatchExposure.plus(betAmt);
          }
        }

        if (userMatchExposure.plus(amountStr).gt(wallet.maxBet)) {
          throw new Error('EXPOSURE_LIMIT_EXCEEDED');
        }

        const maxMatchExposure = toBig(wallet.maxBet).times(MATCH_EXPOSURE_MULTIPLIER);
        if (totalMatchExposure.plus(amountStr).gt(maxMatchExposure)) {
          throw new Error('MATCH_EXPOSURE_LIMIT_EXCEEDED');
        }

        const user = await User.findByPk(userId, { transaction: t, lock: t.LOCK.UPDATE });
        if (!user) {
          throw new Error('USER_NOT_FOUND');
        }

        const currentBalance = String(user[balanceField] ?? '0');

        if (compareDecimal(currentBalance, amountStr) < 0) {
          throw new Error('INSUFFICIENT_BALANCE');
        }

        const potentialPayoutStr = multiplyDown(amountStr, rawOdds, 10);
        const newBalance = subtractBalance(currentBalance, amountStr);

        await user.update({ [balanceField]: newBalance }, { transaction: t });

        const bet = await SportsBet.create(
          {
            userId,
            matchId,
            outcome,
            currency,
            amount: amountStr,
            odds: rawOdds,
            potentialPayout: potentialPayoutStr,
          },
          { transaction: t }
        );

        await user.reload({ transaction: t });
        return { bet, user };
      });

      logger.info('[Sports] Bet placed', {
        userId,
        matchId,
        outcome,
        amount: amountStr,
        currency,
        betId: result.bet.id,
      });

      this.io?.to(`user:${userId}`).emit('balance:update', formatBalanceUpdate(result.user));

      return {
        success: true,
        betId: result.bet.id,
        odds: Number(result.bet.odds),
        potentialPayout: Number(toBig(result.bet.potentialPayout).toFixed(10)),
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('[Sports] Error placing bet', {
        error,
        userId,
        matchId,
        outcome,
        amount: amountStr,
      });

      const knownErrors: Record<string, { error: string; code: string }> = {
        MATCH_NOT_FOUND: { error: 'Match not found', code: 'MATCH_NOT_FOUND' },
        BETTING_CLOSED: { error: 'Betting is closed for this match', code: 'BETTING_CLOSED' },
        USER_NOT_FOUND: { error: 'User not found', code: 'USER_NOT_FOUND' },
        INSUFFICIENT_BALANCE: { error: 'Insufficient balance', code: 'INSUFFICIENT_BALANCE' },
        INVALID_OUTCOME: { error: 'Invalid outcome for this match', code: 'INVALID_OUTCOME' },
        ODDS_SUSPENDED: {
          error: 'Betting temporarily suspended due to market volatility',
          code: 'ODDS_SUSPENDED',
        },
        ODDS_STALE: {
          error: 'Odds are temporarily stale. Please try again shortly.',
          code: 'ODDS_STALE',
        },
        EXPOSURE_LIMIT_EXCEEDED: {
          error: `Maximum total stake per match is ${wallet.maxBet} ${currency}`,
          code: 'EXPOSURE_LIMIT_EXCEEDED',
        },
        MATCH_EXPOSURE_LIMIT_EXCEEDED: {
          error: 'Match betting limit reached for this currency',
          code: 'MATCH_EXPOSURE_LIMIT_EXCEEDED',
        },
        ODDS_TOO_LOW: {
          error: `Odds too low to bet (minimum ${MIN_BETTABLE_ODDS.toFixed(2)})`,
          code: 'ODDS_TOO_LOW',
        },
      };

      const known = knownErrors[errorMessage];
      if (known) {
        return { success: false, ...known };
      }

      return { success: false, error: 'Failed to place bet', code: 'INTERNAL_ERROR' };
    }
  }

  /**
   * Atomically marks a match as `finished` and settles all pending bets
   * in a single SQL transaction (prevents match-marked-finished with unsettled bets).
   */
  public async settleMatch(matchId: string, winningOutcome: SportsOutcome): Promise<void> {
    const settled = await sequelize.transaction(async (t) => {
      const match = await SportsMatch.findByPk(matchId, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!match) {
        throw new Error(`Match not found: ${matchId}`);
      }

      if (match.status === 'finished' || match.status === 'cancelled') {
        logger.warn('[Sports] Match already finalized, skipping settleMatch', {
          matchId,
          status: match.status,
        });
        return [];
      }

      const now = new Date();
      await match.update(
        {
          status: 'finished',
          winningOutcome,
          resolvedAt: now,
        },
        { transaction: t }
      );

      const bets = await SportsBet.findAll({
        where: { matchId, status: 'pending' },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      const results: { userId: string; bet: SportsBet; payout: number }[] = [];

      for (const bet of bets) {
        const user = await User.findByPk(bet.userId, { transaction: t, lock: t.LOCK.UPDATE });
        if (!user) continue;

        const won = bet.outcome === winningOutcome;
        const payoutStr = won ? toBig(bet.potentialPayout).toFixed(10) : '0';

        if (won) {
          const balanceField = getBalanceField(bet.currency);
          const currentBalance = String(user[balanceField] ?? '0');
          const newBalance = addBalance(currentBalance, payoutStr);
          await user.update({ [balanceField]: newBalance }, { transaction: t });
        }

        await bet.update({ status: won ? 'won' : 'lost', settledAt: now }, { transaction: t });

        results.push({ userId: bet.userId, bet, payout: Number(payoutStr) });
      }

      return results;
    });

    for (const { userId, bet, payout } of settled) {
      const user = await User.findByPk(userId);
      if (user && this.io) {
        this.io.to(`user:${userId}`).emit('balance:update', formatBalanceUpdate(user));

        this.io.to(`user:${userId}`).emit('sports:bet:settled', {
          betId: bet.id,
          matchId,
          outcome: bet.outcome,
          status: bet.status as 'won' | 'lost',
          amount: Number(toBig(bet.amount).toFixed(10)),
          currency: bet.currency,
          payout,
        });
      }
    }

    logger.info('[Sports] Match settled atomically', {
      matchId,
      winningOutcome,
      betsSettled: settled.length,
    });
  }

  /**
   * Atomically marks a match as `cancelled` and refunds every pending bet's
   * stake in full inside a single SQL transaction.
   */
  public async voidMatch(matchId: string): Promise<void> {
    const voided = await sequelize.transaction(async (t) => {
      const match = await SportsMatch.findByPk(matchId, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!match) {
        throw new Error(`Match not found: ${matchId}`);
      }

      if (match.status === 'finished' || match.status === 'cancelled') {
        logger.warn('[Sports] Match already finalized, skipping voidMatch', {
          matchId,
          status: match.status,
        });
        return [];
      }

      const now = new Date();
      await match.update(
        {
          status: 'cancelled',
          resolvedAt: now,
        },
        { transaction: t }
      );

      const bets = await SportsBet.findAll({
        where: { matchId, status: 'pending' },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      const results: { userId: string; bet: SportsBet }[] = [];

      for (const bet of bets) {
        const user = await User.findByPk(bet.userId, { transaction: t, lock: t.LOCK.UPDATE });
        if (!user) continue;

        const balanceField = getBalanceField(bet.currency);
        const currentBalance = String(user[balanceField] ?? '0');
        const refundStr = toBig(bet.amount).toFixed(10);
        const newBalance = addBalance(currentBalance, refundStr);
        await user.update({ [balanceField]: newBalance }, { transaction: t });

        await bet.update({ status: 'void', settledAt: now }, { transaction: t });

        results.push({ userId: bet.userId, bet });
      }

      return results;
    });

    for (const { userId, bet } of voided) {
      const user = await User.findByPk(userId);
      if (user && this.io) {
        this.io.to(`user:${userId}`).emit('balance:update', formatBalanceUpdate(user));

        const refundAmount = Number(toBig(bet.amount).toFixed(10));
        this.io.to(`user:${userId}`).emit('sports:bet:settled', {
          betId: bet.id,
          matchId,
          outcome: bet.outcome,
          status: 'void',
          amount: refundAmount,
          currency: bet.currency,
          payout: refundAmount,
        });
      }
    }

    logger.info('[Sports] Match voided and bets refunded atomically', {
      matchId,
      betsVoided: voided.length,
    });
  }

  private checkRateLimit(userId: string): boolean {
    const now = Date.now();
    const windowMs = 60000;
    const maxAttempts = 10;

    const attempts = this.betAttempts.get(userId) || [];
    const recentAttempts = attempts.filter((timestamp) => now - timestamp < windowMs);

    if (recentAttempts.length >= maxAttempts) {
      return false;
    }

    recentAttempts.push(now);
    this.betAttempts.set(userId, recentAttempts);
    return true;
  }

  public cleanupRateLimits(): void {
    const now = Date.now();
    const windowMs = 60000;

    for (const [userId, attempts] of this.betAttempts.entries()) {
      const recentAttempts = attempts.filter((timestamp) => now - timestamp < windowMs);
      if (recentAttempts.length === 0) {
        this.betAttempts.delete(userId);
      } else {
        this.betAttempts.set(userId, recentAttempts);
      }
    }
  }
}

export const sportsService = new SportsService();
