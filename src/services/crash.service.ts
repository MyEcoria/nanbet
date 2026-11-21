import { Op } from 'sequelize';
import type { Server as SocketIOServer } from 'socket.io';
import { sequelize } from '../config/database';
import wallets from '../config/wallets';
import { CrashBet } from '../models/CrashBet.model';
import { CrashGame } from '../models/CrashGame.model';
import { User } from '../models/User.model';
import type {
  ActiveBet,
  CrashGameConfig,
  GameCrashedData,
  GameHistoryItem,
  GameStartedData,
  GameStartingData,
  GameStateData,
  GameTickData,
} from '../types/crash.types';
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
import {
  calculateMultiplier,
  calculateTimeToMultiplier,
  generateGameSeeds,
} from '../utils/provably-fair';

export class CrashGameService {
  private io: SocketIOServer;
  private currentGame: CrashGame | null = null;
  private gameTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private gameStartTime = 0;
  private currentGameCrashTimeMs = 0;
  private isCrashedInMemory = false;
  private config: CrashGameConfig;
  private isFinalRound = false;
  private maintenancePending = false;

  private betAttempts: Map<string, number[]> = new Map();
  private cashOutAttempts: Map<string, number[]> = new Map();

  constructor(io: SocketIOServer, config?: Partial<CrashGameConfig>) {
    this.io = io;
    this.config = {
      bettingDuration: 10,
      tickRate: 100,
      minCrashPoint: 1.0,
      maxCrashPoint: 10,
      houseEdge: 0.01,
      ...config,
    };
  }

  public async start(): Promise<void> {
    logger.info('[Crash] Starting crash game service');
    await this.startNewGame();
  }

  public stop(): void {
    logger.info('[Crash] Stopping crash game service');
    if (this.gameTimer) clearTimeout(this.gameTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
  }

  /**
   * Prepare the crash game for maintenance.
   * If a game is in betting or running phase, it will be the final round.
   */
  public prepareForMaintenance(): void {
    this.maintenancePending = true;

    if (!this.currentGame) {
      logger.info('[Crash] No active game, maintenance can proceed immediately');
      return;
    }

    const status = this.currentGame.status;

    if (status === 'betting' || status === 'running') {
      this.isFinalRound = true;
      logger.info('[Crash] Current game marked as final round before maintenance', {
        gameId: this.currentGame.id,
        gameNumber: this.currentGame.gameNumber,
        status,
      });

      this.io.emit('game:final_round', {
        gameId: this.currentGame.id,
        gameNumber: this.currentGame.gameNumber,
        message: 'This is the last round before maintenance',
        status,
      });
    } else {
      logger.info('[Crash] Game already crashed, no new game will start');
    }
  }

  /**
   * Resume normal operations after maintenance
   */
  public resumeAfterMaintenance(): void {
    this.maintenancePending = false;
    this.isFinalRound = false;
    logger.info('[Crash] Resuming normal operations after maintenance');

    if (!this.currentGame || this.currentGame.status === 'crashed') {
      this.startNewGame().catch((error) => {
        logger.error('[Crash] Error starting game after maintenance', { error });
      });
    }
  }

  private async startNewGame(): Promise<void> {
    try {
      const publicSalt = process.env.CRASH_PUBLIC_SALT || undefined;
      const { serverSeed, serverSeedHash, crashPoint } = generateGameSeeds(
        this.config.houseEdge,
        publicSalt
      );

      const lastGame = await CrashGame.findOne({
        order: [['gameNumber', 'DESC']],
      });
      const gameNumber = lastGame?.gameNumber ? lastGame.gameNumber + 1 : 1;

      this.isCrashedInMemory = false;
      this.currentGameCrashTimeMs = 0;

      this.currentGame = await CrashGame.create({
        gameNumber,
        serverSeed,
        serverSeedHash,
        crashPoint,
        status: 'betting',
      });

      // SECURITY: Never log crashPoint or serverSeed before the round has crashed
      logger.info('[Crash] New game created', {
        gameId: this.currentGame.id,
        gameNumber: this.currentGame.gameNumber,
        serverSeedHash: this.currentGame.serverSeedHash,
      });

      const startingData: GameStartingData = {
        gameId: this.currentGame.id,
        gameNumber: this.currentGame.gameNumber,
        serverSeedHash: this.currentGame.serverSeedHash,
        bettingDuration: this.config.bettingDuration,
      };
      this.io.emit('game:starting', startingData);

      this.gameTimer = setTimeout(() => {
        this.runGame().catch((error) => {
          logger.error('[Crash] Error running game', { error });
        });
      }, this.config.bettingDuration * 1000);
    } catch (error) {
      logger.error('[Crash] Error starting new game', { error });
      setTimeout(() => this.startNewGame(), 5000);
    }
  }

  private async runGame(): Promise<void> {
    if (!this.currentGame) {
      logger.error('[Crash] No current game to run');
      return;
    }

    const gameId = this.currentGame.id;

    try {
      // Atomically transition game betting -> running AND promote all pending bets -> playing
      // under a FOR UPDATE lock on CrashGame so no concurrent placeBet can be left stuck in pending.
      const startedAt = new Date();
      await sequelize.transaction(async (t) => {
        const lockedGame = await CrashGame.findByPk(gameId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!lockedGame || lockedGame.status !== 'betting') {
          throw new Error('GAME_NOT_IN_BETTING_STATE');
        }

        await lockedGame.update(
          {
            status: 'running',
            startedAt,
          },
          { transaction: t }
        );

        await CrashBet.update(
          { status: 'playing' },
          {
            where: {
              gameId,
              status: 'pending',
            },
            transaction: t,
          }
        );
      });

      this.currentGame.status = 'running';
      this.currentGame.startedAt = startedAt;
      this.isCrashedInMemory = false;
      this.gameStartTime = Date.now();

      const crashPoint = Number(this.currentGame.crashPoint);
      const crashTime = calculateTimeToMultiplier(crashPoint);
      this.currentGameCrashTimeMs = crashTime;

      logger.info('[Crash] Game started', {
        gameId: this.currentGame.id,
        gameNumber: this.currentGame.gameNumber,
      });

      const startedData: GameStartedData = {
        gameId: this.currentGame.id,
        gameNumber: this.currentGame.gameNumber,
        startTime: this.gameStartTime,
      };
      this.io.emit('game:started', startedData);

      // Instant crash at 1.00x
      if (crashTime <= 0) {
        await this.crashGame();
        return;
      }

      this.startGameTick();

      this.gameTimer = setTimeout(() => {
        this.crashGame().catch((error) => {
          logger.error('[Crash] Error crashing game', { error });
        });
      }, crashTime);
    } catch (error) {
      logger.error('[Crash] Error in runGame', { error });
      await this.crashGame();
    }
  }

  private startGameTick(): void {
    this.tickTimer = setInterval(() => {
      if (!this.currentGame || this.currentGame.status !== 'running' || this.isCrashedInMemory) {
        if (this.tickTimer) clearInterval(this.tickTimer);
        return;
      }

      const timeElapsed = Date.now() - this.gameStartTime;
      const crashPoint = Number(this.currentGame.crashPoint);

      // If timer slightly lags past crashTime, trigger crash immediately instead of emitting >= crashPoint
      if (timeElapsed >= this.currentGameCrashTimeMs) {
        if (this.tickTimer) {
          clearInterval(this.tickTimer);
          this.tickTimer = null;
        }
        return;
      }

      const rawMultiplier = calculateMultiplier(timeElapsed);
      const currentMultiplier = Math.min(rawMultiplier, Math.max(1.0, crashPoint - 0.01));

      const tickData: GameTickData = {
        gameId: this.currentGame.id,
        currentMultiplier,
        timeElapsed,
      };

      this.io.emit('game:tick', tickData);
    }, this.config.tickRate);
  }

  private async crashGame(): Promise<void> {
    if (!this.currentGame) {
      logger.error('[Crash] No current game to crash');
      return;
    }

    // Lock out cashouts synchronously BEFORE any await
    if (this.isCrashedInMemory) {
      return;
    }
    this.isCrashedInMemory = true;

    const gameId = this.currentGame.id;

    try {
      if (this.tickTimer) {
        clearInterval(this.tickTimer);
        this.tickTimer = null;
      }

      const crashedAt = new Date();

      // Atomically lock CrashGame, mark crashed, and settle all remaining bets as lost
      await sequelize.transaction(async (t) => {
        const lockedGame = await CrashGame.findByPk(gameId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!lockedGame || lockedGame.status === 'crashed') {
          return;
        }

        await lockedGame.update(
          {
            status: 'crashed',
            crashedAt,
          },
          { transaction: t }
        );

        await CrashBet.update(
          {
            status: 'lost',
            profit: sequelize.literal('-betAmount'),
          },
          {
            where: {
              gameId,
              status: { [Op.in]: ['playing', 'pending'] },
            },
            transaction: t,
          }
        );
      });

      this.currentGame.status = 'crashed';
      this.currentGame.crashedAt = crashedAt;

      logger.info('[Crash] Game crashed', {
        gameId: this.currentGame.id,
        gameNumber: this.currentGame.gameNumber,
        crashPoint: Number(this.currentGame.crashPoint),
      });

      const crashedData: GameCrashedData = {
        gameId: this.currentGame.id,
        gameNumber: this.currentGame.gameNumber,
        crashPoint: Number(this.currentGame.crashPoint),
        serverSeed: this.currentGame.serverSeed,
        serverSeedHash: this.currentGame.serverSeedHash,
      };
      this.io.emit('game:crashed', crashedData);

      if (this.isFinalRound || this.maintenancePending) {
        logger.info('[Crash] Final round completed, entering maintenance mode');
        this.io.emit('game:maintenance', {
          message: 'Casino is now in maintenance mode. No new games will start.',
        });
        this.isFinalRound = false;
      } else {
        this.gameTimer = setTimeout(() => {
          this.startNewGame().catch((error) => {
            logger.error('[Crash] Error starting new game after crash', { error });
          });
        }, 3000);
      }
    } catch (error) {
      logger.error('[Crash] Error in crashGame', { error });
      setTimeout(() => this.startNewGame(), 5000);
    }
  }

  public async placeBet(
    userId: string,
    amount: number,
    currency: string
  ): Promise<{ success: boolean; betId?: string; error?: string; code?: string }> {
    if (!this.checkRateLimit(userId, 'bet')) {
      return {
        success: false,
        error: 'Too many bet attempts. Please wait.',
        code: 'RATE_LIMIT',
      };
    }

    if (!this.currentGame || this.currentGame.status !== 'betting') {
      return {
        success: false,
        error: 'Betting is not available right now',
        code: 'BETTING_CLOSED',
      };
    }

    if (this.isFinalRound && this.maintenancePending) {
      return {
        success: false,
        error: 'This is the final round before maintenance',
        code: 'FINAL_ROUND',
      };
    }

    const gameId = this.currentGame.id;

    if (!isSupportedCurrency(currency)) {
      return {
        success: false,
        error: 'Invalid currency',
        code: 'INVALID_CURRENCY',
      };
    }

    const wallet = wallets[currency];

    if (!Number.isFinite(amount) || amount <= 0) {
      return {
        success: false,
        error: 'Invalid bet amount',
        code: 'INVALID_AMOUNT',
      };
    }

    const amountStr = toBig(amount).toFixed(wallet.decimalsToShow);

    if (compareDecimal(amountStr, wallet.maxBet) > 0) {
      return {
        success: false,
        error: `Maximum bet is ${wallet.maxBet}`,
        code: 'BET_TOO_HIGH',
      };
    }

    const balanceField = getBalanceField(currency);

    try {
      const result = await sequelize.transaction(async (t) => {
        // Lock CrashGame row to prevent race with runGame() betting -> running transition
        const lockedGame = await CrashGame.findByPk(gameId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!lockedGame || lockedGame.status !== 'betting') {
          throw new Error('BETTING_CLOSED');
        }

        const existingBet = await CrashBet.findOne({
          where: {
            userId,
            gameId,
          },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (existingBet) {
          throw new Error('BET_ALREADY_PLACED');
        }

        const user = await User.findByPk(userId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!user) {
          throw new Error('User not found');
        }

        const currentBalance = String(user[balanceField] ?? '0');

        if (compareDecimal(currentBalance, amountStr) < 0) {
          throw new Error('Insufficient balance');
        }

        const newBalance = subtractBalance(currentBalance, amountStr);
        await user.update({ [balanceField]: newBalance }, { transaction: t });

        const bet = await CrashBet.create(
          {
            userId,
            gameId,
            currency,
            betAmount: amountStr,
            status: 'pending',
          },
          { transaction: t }
        );

        await user.reload({ transaction: t });
        return { bet, user };
      });

      logger.info('[Crash] Bet placed', {
        userId,
        betId: result.bet.id,
        amount: amountStr,
        currency,
        gameId,
      });

      this.io.emit('bet:placed', {
        betId: result.bet.id,
        userId,
        amount: Number(amountStr),
        currency,
      });

      this.io.to(`user:${userId}`).emit('balance:update', formatBalanceUpdate(result.user));

      this.io.to(`user:${userId}`).emit('notification', {
        type: 'bet',
        message: `Bet placed: ${amountStr} ${currency}`,
        amount: Number(amountStr),
        currency,
        timestamp: new Date().toISOString(),
      });

      return {
        success: true,
        betId: result.bet.id,
      };
    } catch (error) {
      logger.error('[Crash] Error placing bet', { error, userId, amount: amountStr, currency });

      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      if (errorMessage === 'BETTING_CLOSED') {
        return {
          success: false,
          error: 'Betting is not available right now',
          code: 'BETTING_CLOSED',
        };
      }

      if (errorMessage === 'Insufficient balance') {
        return {
          success: false,
          error: errorMessage,
          code: 'INSUFFICIENT_BALANCE',
        };
      }

      if (errorMessage === 'BET_ALREADY_PLACED') {
        return {
          success: false,
          error: 'You already have a bet in this game',
          code: 'BET_ALREADY_PLACED',
        };
      }

      return {
        success: false,
        error: 'Failed to place bet',
        code: 'INTERNAL_ERROR',
      };
    }
  }

  public async cashOut(userId: string): Promise<{
    success: boolean;
    profit?: number;
    cashOutAt?: number;
    error?: string;
    code?: string;
  }> {
    if (!this.checkRateLimit(userId, 'cashout')) {
      return {
        success: false,
        error: 'Too many cashout attempts. Please wait.',
        code: 'RATE_LIMIT',
      };
    }

    if (!this.currentGame || this.currentGame.status !== 'running' || this.isCrashedInMemory) {
      return {
        success: false,
        error: 'No game is currently running',
        code: 'NO_GAME_RUNNING',
      };
    }

    const gameId = this.currentGame.id;
    const expectedCrashPoint = Number(this.currentGame.crashPoint);
    const timeElapsed = Date.now() - this.gameStartTime;

    if (timeElapsed < 0 || timeElapsed >= this.currentGameCrashTimeMs) {
      return {
        success: false,
        error: 'Game has already crashed',
        code: 'GAME_CRASHED',
      };
    }

    const currentMultiplier = calculateMultiplier(timeElapsed);
    if (currentMultiplier < 1.0 || currentMultiplier >= expectedCrashPoint) {
      return {
        success: false,
        error: 'Game has already crashed',
        code: 'GAME_CRASHED',
      };
    }

    try {
      const result = await sequelize.transaction(async (t) => {
        // Lock CrashGame row to serialize against crashGame()
        const lockedGame = await CrashGame.findByPk(gameId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!lockedGame || lockedGame.status !== 'running' || this.isCrashedInMemory) {
          throw new Error('GAME_CRASHED');
        }

        const dbCrashPoint = Number(lockedGame.crashPoint);
        if (currentMultiplier >= dbCrashPoint) {
          throw new Error('GAME_CRASHED');
        }

        const bet = await CrashBet.findOne({
          where: {
            userId,
            gameId,
            status: 'playing',
          },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!bet) {
          throw new Error('No active bet found');
        }

        if (!isSupportedCurrency(bet.currency)) {
          throw new Error('Invalid currency');
        }

        const wallet = wallets[bet.currency];
        const betAmountStr = String(bet.betAmount);
        const multiplierDelta = toBig(currentMultiplier).minus(1);
        const profitStr = multiplyDown(betAmountStr, multiplierDelta, 10);

        const maxProfitStr = multiplyDown(wallet.maxBet, this.config.maxCrashPoint - 1, 10);
        if (compareDecimal(profitStr, maxProfitStr) > 0) {
          throw new Error('Profit exceeds maximum allowed');
        }

        await bet.update(
          {
            status: 'cashed_out',
            cashOutAt: currentMultiplier,
            profit: profitStr,
            cashOutTime: new Date(),
          },
          { transaction: t }
        );

        const user = await User.findByPk(userId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!user) {
          throw new Error('User not found');
        }

        const balanceField = getBalanceField(bet.currency);
        const currentBalance = String(user[balanceField] ?? '0');
        const payoutStr = addBalance(betAmountStr, profitStr);
        const newBalance = addBalance(currentBalance, payoutStr);

        await user.update({ [balanceField]: newBalance }, { transaction: t });
        await user.reload({ transaction: t });

        return { bet, profitStr, payoutStr, user };
      });

      const profitNum = Number(result.profitStr);
      const payoutNum = Number(result.payoutStr);

      logger.info('[Crash] Cashout successful', {
        userId,
        betId: result.bet.id,
        cashOutAt: currentMultiplier,
        profit: result.profitStr,
      });

      this.io.emit('bet:cashout', {
        betId: result.bet.id,
        userId,
        cashOutAt: currentMultiplier,
        profit: profitNum,
        currency: result.bet.currency,
      });

      this.io.to(`user:${userId}`).emit('balance:update', formatBalanceUpdate(result.user));

      this.io.to(`user:${userId}`).emit('notification', {
        type: 'cashout',
        message: `Cashed out at ${currentMultiplier.toFixed(2)}x - Won ${payoutNum.toFixed(2)} ${result.bet.currency}`,
        amount: payoutNum,
        currency: result.bet.currency,
        multiplier: currentMultiplier,
        timestamp: new Date().toISOString(),
      });

      return {
        success: true,
        profit: profitNum,
        cashOutAt: currentMultiplier,
      };
    } catch (error) {
      logger.error('[Crash] Error cashing out', { error, userId });

      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      if (errorMessage === 'GAME_CRASHED') {
        return {
          success: false,
          error: 'Game has already crashed',
          code: 'GAME_CRASHED',
        };
      }

      if (errorMessage === 'No active bet found') {
        return {
          success: false,
          error: errorMessage,
          code: 'NO_ACTIVE_BET',
        };
      }

      return {
        success: false,
        error: 'Failed to cash out',
        code: 'INTERNAL_ERROR',
      };
    }
  }

  public async getCurrentGameState(userId?: string): Promise<GameStateData | null> {
    if (!this.currentGame) {
      return null;
    }

    const bets = await CrashBet.findAll({
      where: {
        gameId: this.currentGame.id,
      },
    });

    const activeBets: ActiveBet[] = bets.map((bet) => ({
      userId: bet.userId,
      amount: Number(toBig(bet.betAmount).toFixed(10)),
      currency: bet.currency,
      status: bet.status as 'pending' | 'playing' | 'cashed_out',
      cashOutAt: bet.cashOutAt ? Number(bet.cashOutAt) : undefined,
    }));

    let currentMultiplier: number | undefined;
    let timeElapsed: number | undefined;
    let bettingTimeLeft: number | undefined;

    if (this.currentGame.status === 'running' && !this.isCrashedInMemory) {
      timeElapsed = Math.max(0, Date.now() - this.gameStartTime);
      const crashPoint = Number(this.currentGame.crashPoint);
      currentMultiplier = Math.min(
        calculateMultiplier(timeElapsed),
        Math.max(1.0, crashPoint - 0.01)
      );
    } else if (this.currentGame.status === 'betting') {
      const bettingStartTime = new Date(this.currentGame.createdAt).getTime();
      const bettingEndTime = bettingStartTime + this.config.bettingDuration * 1000;
      bettingTimeLeft = Math.max(0, bettingEndTime - Date.now());
    }

    let userBet: { betId: string; amount: number; currency: string } | undefined;
    if (userId) {
      const bet = bets.find(
        (b) => b.userId === userId && (b.status === 'pending' || b.status === 'playing')
      );
      if (bet) {
        userBet = {
          betId: bet.id,
          amount: Number(toBig(bet.betAmount).toFixed(10)),
          currency: bet.currency,
        };
      }
    }

    return {
      gameId: this.currentGame.id,
      gameNumber: this.currentGame.gameNumber,
      status: this.currentGame.status as 'betting' | 'running' | 'crashed',
      crashPoint:
        this.currentGame.status === 'crashed' ? Number(this.currentGame.crashPoint) : undefined,
      serverSeedHash: this.currentGame.serverSeedHash,
      currentMultiplier,
      timeElapsed,
      bettingTimeLeft,
      activeBets,
      userBet,
    };
  }

  public async getGameHistory(limit = 10): Promise<GameHistoryItem[]> {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 100);
    const games = await CrashGame.findAll({
      where: {
        status: 'crashed',
      },
      order: [['gameNumber', 'DESC']],
      limit: safeLimit,
    });

    return games
      .filter((game) => game.crashedAt !== null)
      .map((game) => ({
        gameNumber: game.gameNumber,
        crashPoint: Number(game.crashPoint),
        serverSeedHash: game.serverSeedHash,
        crashedAt: game.crashedAt as Date,
      }));
  }

  private checkRateLimit(userId: string, action: 'bet' | 'cashout'): boolean {
    const now = Date.now();
    const windowMs = 60000;
    const maxAttempts = action === 'bet' ? 10 : 20;

    const attemptsMap = action === 'bet' ? this.betAttempts : this.cashOutAttempts;
    const attempts = attemptsMap.get(userId) || [];

    const recentAttempts = attempts.filter((timestamp) => now - timestamp < windowMs);

    if (recentAttempts.length >= maxAttempts) {
      return false;
    }

    recentAttempts.push(now);
    attemptsMap.set(userId, recentAttempts);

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

    for (const [userId, attempts] of this.cashOutAttempts.entries()) {
      const recentAttempts = attempts.filter((timestamp) => now - timestamp < windowMs);
      if (recentAttempts.length === 0) {
        this.cashOutAttempts.delete(userId);
      } else {
        this.cashOutAttempts.set(userId, recentAttempts);
      }
    }
  }
}
