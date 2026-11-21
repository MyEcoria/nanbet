import type { Server as HTTPServer } from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import { buildCorsOriginValidator } from '../config/cors';
import { LoginHistory } from '../models/LoginHistory.model';
import { CrashGameService } from '../services/crash.service';
import { maintenanceService } from '../services/maintenance.service';
import type {
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
  SocketData,
} from '../types/crash.types';
import { hashAuthToken } from '../utils/auth-token';
import { validateAndNormalizeAmount } from '../utils/currency';
import { logger } from '../utils/logger';
import { registerSportsHandlers } from './sports.socket';

const noop = () => undefined;

const MAX_TIMEOUT_MS = 2_147_483_647; // Max 32-bit signed setTimeout delay

export class CrashSocketHandler {
  private io: SocketIOServer<
    ClientToServerEvents,
    ServerToClientEvents,
    InterServerEvents,
    SocketData
  >;
  private crashService: CrashGameService;

  constructor(server: HTTPServer) {
    this.io = new SocketIOServer<
      ClientToServerEvents,
      ServerToClientEvents,
      InterServerEvents,
      SocketData
    >(server, {
      cors: {
        origin: buildCorsOriginValidator(),
        methods: ['GET', 'POST'],
        credentials: true,
      },
      pingTimeout: 60000,
      pingInterval: 25000,
      maxHttpBufferSize: 1e6,
      perMessageDeflate: {
        threshold: 1024,
      },
    });

    this.crashService = new CrashGameService(this.io);
    this.setupMiddleware();
    this.setupEventHandlers();

    logger.info('[CrashSocket] Socket.IO server initialized');
  }

  private setupMiddleware(): void {
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth?.token;

        if (typeof token !== 'string' || token.trim() === '') {
          logger.warn('[CrashSocket] Connection attempt without token', {
            socketId: socket.id,
          });
          return next(new Error('Authentication required'));
        }

        const tokenHash = hashAuthToken(token);

        const session = await LoginHistory.findOne({
          where: {
            authTokenHash: tokenHash,
            isAuthenticated: true,
          },
        });

        if (!session) {
          logger.warn('[CrashSocket] Invalid token', {
            socketId: socket.id,
          });
          return next(new Error('Invalid authentication token'));
        }

        const expiresAtMs = new Date(session.expiresAt).getTime();
        if (Date.now() > expiresAtMs) {
          logger.warn('[CrashSocket] Expired token', {
            socketId: socket.id,
            userId: session.userId,
          });
          return next(new Error('Session expired'));
        }

        if (!session.userId) {
          logger.warn('[CrashSocket] Session without userId', {
            socketId: socket.id,
          });
          return next(new Error('Invalid session'));
        }

        socket.data.userId = session.userId;
        socket.data.sessionId = session.sessionId;
        socket.data.expiresAt = expiresAtMs;

        logger.info('[CrashSocket] User authenticated', {
          socketId: socket.id,
          userId: session.userId,
        });

        next();
      } catch (error) {
        logger.error('[CrashSocket] Authentication error', { error });
        next(new Error('Authentication failed'));
      }
    });
  }

  private setupEventHandlers(): void {
    this.io.on('connection', (socket) => {
      const userId = socket.data.userId;

      logger.info('[CrashSocket] User connected', {
        socketId: socket.id,
        userId,
      });

      socket.join(`user:${userId}`);

      // Automatically disconnect socket when its session expires
      const remainingMs = Math.max(0, socket.data.expiresAt - Date.now());
      let expiryTimer: NodeJS.Timeout | null = null;
      if (remainingMs <= MAX_TIMEOUT_MS) {
        expiryTimer = setTimeout(() => {
          logger.info('[CrashSocket] Disconnecting socket due to session expiration', {
            socketId: socket.id,
            userId,
          });
          socket.emit('error', { message: 'Session expired', code: 'SESSION_EXPIRED' });
          socket.disconnect(true);
        }, remainingMs);
      }

      this.sendGameState(socket.id, userId).catch((error) => {
        logger.error('[CrashSocket] Error sending game state', { error });
      });

      registerSportsHandlers(this.io, socket, userId);

      socket.on('bet:place', async (data, callback) => {
        const safeCallback = typeof callback === 'function' ? callback : noop;

        try {
          if (Date.now() > socket.data.expiresAt) {
            safeCallback({
              success: false,
              error: 'Session expired. Please login again.',
              code: 'SESSION_EXPIRED',
            });
            socket.disconnect(true);
            return;
          }

          const isMaintenanceActive = await maintenanceService.isMaintenanceActive();
          if (isMaintenanceActive) {
            const status = await maintenanceService.getStatus();
            safeCallback({
              success: false,
              error: status.message || 'Casino is under maintenance',
              code: 'MAINTENANCE_MODE',
            });
            return;
          }

          if (!data || typeof data !== 'object') {
            safeCallback({
              success: false,
              error: 'Invalid bet payload',
              code: 'INVALID_BET',
            });
            return;
          }

          const rawAmount = (data as { amount?: unknown }).amount;
          const rawCurrency = (data as { currency?: unknown }).currency;

          if (typeof rawCurrency !== 'string') {
            safeCallback({
              success: false,
              error: 'Invalid currency',
              code: 'INVALID_BET',
            });
            return;
          }

          const currency = rawCurrency.trim().toUpperCase();

          logger.info('[CrashSocket] Bet placement request', {
            userId,
            amount: rawAmount,
            currency,
          });

          const validation = validateAndNormalizeAmount(rawAmount, currency);

          if (!validation.valid || !validation.normalizedAmount) {
            safeCallback({
              success: false,
              error: validation.error || 'Invalid bet parameters',
              code: 'INVALID_BET',
            });
            return;
          }

          const result = await this.crashService.placeBet(
            userId,
            validation.normalizedAmount,
            currency
          );

          safeCallback(result);

          if (!result.success) {
            socket.emit('bet:error', {
              message: result.error || 'Failed to place bet',
              code: result.code || 'UNKNOWN',
            });
          }
        } catch (error) {
          logger.error('[CrashSocket] Error placing bet', { error, userId });
          safeCallback({
            success: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      });

      socket.on('bet:cashout', async (callback) => {
        const safeCallback = typeof callback === 'function' ? callback : noop;

        try {
          if (Date.now() > socket.data.expiresAt) {
            safeCallback({
              success: false,
              error: 'Session expired. Please login again.',
              code: 'SESSION_EXPIRED',
            });
            socket.disconnect(true);
            return;
          }

          logger.info('[CrashSocket] Cashout request', { userId });

          const result = await this.crashService.cashOut(userId);

          safeCallback(result);

          if (!result.success) {
            socket.emit('bet:error', {
              message: result.error || 'Failed to cash out',
              code: result.code || 'UNKNOWN',
            });
          }
        } catch (error) {
          logger.error('[CrashSocket] Error cashing out', { error, userId });
          safeCallback({
            success: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      });

      socket.on('game:getState', async (callback) => {
        const safeCallback = typeof callback === 'function' ? callback : noop;

        try {
          const state = await this.crashService.getCurrentGameState(userId);

          if (!state) {
            safeCallback({
              success: false,
              error: 'No active game',
            });
            return;
          }

          safeCallback({
            success: true,
            state,
          });
        } catch (error) {
          logger.error('[CrashSocket] Error getting game state', { error });
          safeCallback({
            success: false,
            error: 'Failed to get game state',
          });
        }
      });

      socket.on('game:getHistory', async (limit, callback) => {
        // Support clients omitting `limit` or omitting `callback`
        const resolvedCallback =
          typeof callback === 'function'
            ? callback
            : typeof limit === 'function'
              ? (limit as (response: { success: boolean; games?: unknown; error?: string }) => void)
              : noop;

        try {
          const numericLimit = typeof limit === 'number' && Number.isFinite(limit) ? limit : 10;
          const safeLimit = Math.min(Math.max(1, Math.floor(numericLimit)), 100);

          const games = await this.crashService.getGameHistory(safeLimit);

          resolvedCallback({
            success: true,
            games,
          });
        } catch (error) {
          logger.error('[CrashSocket] Error getting game history', { error });
          resolvedCallback({
            success: false,
            error: 'Failed to get game history',
          });
        }
      });

      socket.on('disconnect', (reason) => {
        if (expiryTimer) {
          clearTimeout(expiryTimer);
          expiryTimer = null;
        }
        logger.info('[CrashSocket] User disconnected', {
          socketId: socket.id,
          userId,
          reason,
        });
      });

      socket.on('error', (error) => {
        logger.error('[CrashSocket] Socket error', {
          socketId: socket.id,
          userId,
          error,
        });
      });
    });

    this.io.engine.on('connection_error', (error) => {
      logger.error('[CrashSocket] Connection error', { error });
    });
  }

  private async sendGameState(socketId: string, userId: string): Promise<void> {
    try {
      const state = await this.crashService.getCurrentGameState(userId);

      if (state) {
        this.io.to(socketId).emit('game:state', state);
      }
    } catch (error) {
      logger.error('[CrashSocket] Error sending game state', { error });
    }
  }

  public async start(): Promise<void> {
    logger.info('[CrashSocket] Starting crash game service');
    await this.crashService.start();

    setInterval(() => {
      this.crashService.cleanupRateLimits();
    }, 60000);
  }

  public stop(): void {
    logger.info('[CrashSocket] Stopping crash game service');
    this.crashService.stop();
    this.io.close();
  }

  public getIO(): SocketIOServer {
    return this.io;
  }

  public getCrashService(): CrashGameService {
    return this.crashService;
  }
}
