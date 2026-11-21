import type { Socket, Server as SocketIOServer } from 'socket.io';
import { maintenanceService } from '../services/maintenance.service';
import { sportsService } from '../services/sports.service';
import type {
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
  SocketData,
} from '../types/crash.types';
import { validateAndNormalizeAmount } from '../utils/currency';
import { logger } from '../utils/logger';

type TypedSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;
type TypedServer = SocketIOServer<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

export function registerSportsHandlers(io: TypedServer, socket: TypedSocket, userId: string): void {
  sportsService
    .listMatches()
    .then((matches) => {
      io.to(socket.id).emit('sports:matches', matches);
    })
    .catch((error) => {
      logger.error('[SportsSocket] Error sending initial matches', { error, userId });
    });

  socket.on('sports:bet:place', async (data, callback) => {
    const safeCallback = typeof callback === 'function' ? callback : () => undefined;

    try {
      // Enforce session expiry on long-lived WebSocket connections
      if (Date.now() > socket.data.expiresAt) {
        safeCallback({
          success: false,
          error: 'Session expired. Please login again.',
          code: 'SESSION_EXPIRED',
        });
        socket.disconnect(true);
        return;
      }

      // Enforce maintenance mode on sports betting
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

      const rawCurrency = (data as { currency?: unknown }).currency;
      const rawAmount = (data as { amount?: unknown }).amount;
      const rawOutcome = (data as { outcome?: unknown }).outcome;
      const rawMatchId = (data as { matchId?: unknown }).matchId;

      if (typeof rawCurrency !== 'string' || typeof rawMatchId !== 'string' || !rawMatchId.trim()) {
        safeCallback({
          success: false,
          error: 'Invalid bet parameters',
          code: 'INVALID_BET',
        });
        return;
      }

      const currency = rawCurrency.trim().toUpperCase();
      const validation = validateAndNormalizeAmount(rawAmount, currency);

      if (!validation.valid || !validation.normalizedAmount) {
        safeCallback({
          success: false,
          error: validation.error || 'Invalid bet parameters',
          code: 'INVALID_BET',
        });
        return;
      }

      if (rawOutcome !== 'home' && rawOutcome !== 'draw' && rawOutcome !== 'away') {
        safeCallback({ success: false, error: 'Invalid outcome', code: 'INVALID_OUTCOME' });
        return;
      }

      const result = await sportsService.placeBet(
        userId,
        rawMatchId,
        rawOutcome,
        validation.normalizedAmount,
        currency
      );

      safeCallback(result);
    } catch (error) {
      logger.error('[SportsSocket] Error placing sports bet', { error, userId });
      safeCallback({ success: false, error: 'Internal server error', code: 'INTERNAL_ERROR' });
    }
  });
}
