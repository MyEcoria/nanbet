import { createServer } from 'node:http';
import cors from 'cors';
import express, { type Application, type Request, type Response } from 'express';
import helmet from 'helmet';
import { buildCorsOriginValidator } from './config/cors';
import { sequelize } from './config/database';
import { globalApiRateLimiter } from './middlewares/rate-limit.middleware';
import adminRoutes from './routes/admin.routes';
import sportsRoutes from './routes/sports.routes';
import userRoutes from './routes/user.routes';
import withdrawalRoutes from './routes/withdrawal.routes';
import { cleanupExpiredSessions } from './services/auth.service';
import { startHotWalletSweeper } from './services/hot-wallet-sweeper.service';
import { maintenanceService } from './services/maintenance.service';
import { polymarketSyncService } from './services/polymarket-sync.service';
import { sportsService } from './services/sports.service';
import { polymarketOddsService } from './services/sports-odds.service';
import { websocketService } from './services/websocket.service';
import { CrashSocketHandler } from './sockets/crash.socket';
import { logger } from './utils/logger';

/**
 * Parses TRUST_PROXY safely without ever allowing blanket `true` (IP spoofing).
 * Accepts an integer hop count (default 1), "false", or explicit CIDR/subnet names.
 */
function parseTrustProxy(): number | boolean | string {
  const raw = (process.env.TRUST_PROXY ?? '1').trim();
  if (raw === '' || raw.toLowerCase() === 'true') {
    return 1;
  }
  if (raw.toLowerCase() === 'false') {
    return false;
  }
  if (/^\d+$/.test(raw)) {
    return Number.parseInt(raw, 10);
  }
  return raw;
}

const app: Application = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', parseTrustProxy());

const httpServer = createServer(app);

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

app.use(
  cors({
    origin: buildCorsOriginValidator(),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Admin-Key'],
  })
);

app.use(express.json({ limit: '50kb' }));
app.use(express.urlencoded({ extended: true, limit: '50kb' }));
app.use(globalApiRateLimiter);

app.use('/user', userRoutes);
app.use('/withdrawal', withdrawalRoutes);
app.use('/admin', adminRoutes);
app.use('/sports', sportsRoutes);

app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

let crashSocketHandler: CrashSocketHandler;

const startServer = async () => {
  try {
    await sequelize.sync({ alter: false });
    logger.info('Database synchronized');

    crashSocketHandler = new CrashSocketHandler(httpServer);
    await crashSocketHandler.start();
    logger.info('Crash game service started');

    // Initialize maintenance service with crash service reference
    await maintenanceService.initialize();
    maintenanceService.setCrashService(crashSocketHandler.getCrashService());
    logger.info('Maintenance service initialized with crash service');

    await websocketService.initialize(crashSocketHandler.getIO());
    logger.info('WebSocket connections initialized');

    await websocketService.subscribeToUserDeposits();
    logger.info('User deposit addresses subscribed');

    startHotWalletSweeper(crashSocketHandler.getIO());
    logger.info('Hot wallet sweeper started');

    sportsService.setIO(crashSocketHandler.getIO());
    polymarketOddsService.start(crashSocketHandler.getIO());
    polymarketSyncService.start();
    logger.info('Sports betting services started');

    setInterval(() => {
      sportsService.cleanupRateLimits();
    }, 60_000);

    // Check and activate scheduled maintenance every minute
    setInterval(() => {
      maintenanceService.checkAndActivateScheduledMaintenance().catch((error) => {
        logger.error('Failed to check scheduled maintenance', { error });
      });
    }, 60_000);

    // Clean up expired sessions every 10 minutes
    cleanupExpiredSessions().catch((error) => {
      logger.error('Failed initial expired session cleanup', { error });
    });
    setInterval(() => {
      cleanupExpiredSessions().catch((error) => {
        logger.error('Failed to clean up expired sessions', { error });
      });
    }, 600_000);

    // Reconnect WebSockets every hour
    setInterval(() => {
      websocketService.reconnectAll().catch((error) => {
        logger.error('Failed to reconnect WebSockets', { error });
      });
    }, 3_600_000);

    httpServer.listen(PORT, () => {
      logger.info(`Server running on port ${PORT}`);
    });
  } catch (error) {
    logger.error('Failed to start server', { error });
    process.exit(1);
  }
};

startServer();

process.on('SIGINT', () => {
  logger.info('Shutting down gracefully');
  websocketService.closeAll();
  polymarketSyncService.stop();
  polymarketOddsService.stop();
  if (crashSocketHandler) {
    crashSocketHandler.stop();
  }
  process.exit(0);
});

process.on('SIGTERM', () => {
  logger.info('Shutting down gracefully');
  websocketService.closeAll();
  polymarketSyncService.stop();
  polymarketOddsService.stop();
  if (crashSocketHandler) {
    crashSocketHandler.stop();
  }
  process.exit(0);
});

export default app;
