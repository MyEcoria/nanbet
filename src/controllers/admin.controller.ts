import type { Request, Response } from 'express';
import walletsConfig from '../config/wallets';
import { User } from '../models/User.model';
import { Withdrawal } from '../models/Withdrawal.model';
import { maintenanceService } from '../services/maintenance.service';
import * as sseService from '../services/sse.service';
import type {
  ActivateMaintenanceRequest,
  MaintenanceStatus,
  ScheduleMaintenanceRequest,
} from '../types/maintenance.types';
import type { CryptoTicker } from '../types/wallet.types';
import { parsePagination } from '../utils/currency';
import { logger } from '../utils/logger';
import { getAccountBalance } from '../utils/nanswap_wallet';

const CHECK_ADDRESSES_BATCH_SIZE = 5;

export async function getMaintenanceStatus(_req: Request, res: Response): Promise<void> {
  try {
    const status = await maintenanceService.getStatus();

    res.json({
      success: true,
      maintenance: status,
    });
  } catch (error) {
    logger.error('[AdminController] Error getting maintenance status', { error });
    res.status(500).json({
      success: false,
      error: 'INTERNAL_ERROR',
      message: 'Error getting maintenance status',
    });
  }
}

export async function activateMaintenance(req: Request, res: Response): Promise<void> {
  try {
    const { estimatedDuration, message } = req.body as ActivateMaintenanceRequest;

    const status = await maintenanceService.activateMaintenance(estimatedDuration, message);

    broadcastMaintenanceStatus(status);

    res.json({
      success: true,
      message: 'Maintenance mode activated',
      maintenance: status,
    });

    logger.info('[AdminController] Maintenance activated', {
      estimatedDuration,
      ip: req.ip,
    });
  } catch (error) {
    logger.error('[AdminController] Error activating maintenance', { error });
    res.status(500).json({
      success: false,
      error: 'INTERNAL_ERROR',
      message: 'Error activating maintenance',
    });
  }
}

export async function deactivateMaintenance(req: Request, res: Response): Promise<void> {
  try {
    const status = await maintenanceService.deactivateMaintenance();

    broadcastMaintenanceStatus(status);

    res.json({
      success: true,
      message: 'Maintenance mode deactivated',
      maintenance: status,
    });

    logger.info('[AdminController] Maintenance deactivated', {
      ip: req.ip,
    });
  } catch (error) {
    logger.error('[AdminController] Error deactivating maintenance', { error });
    res.status(500).json({
      success: false,
      error: 'INTERNAL_ERROR',
      message: 'Error deactivating maintenance',
    });
  }
}

export async function scheduleMaintenance(req: Request, res: Response): Promise<void> {
  try {
    const { scheduledStart, estimatedDuration, message } = req.body as ScheduleMaintenanceRequest;

    if (!scheduledStart || !estimatedDuration) {
      res.status(400).json({
        success: false,
        error: 'INVALID_REQUEST',
        message: 'scheduledStart and estimatedDuration are required',
      });
      return;
    }

    const startDate = new Date(scheduledStart);

    if (Number.isNaN(startDate.getTime())) {
      res.status(400).json({
        success: false,
        error: 'INVALID_DATE',
        message: 'Invalid scheduledStart date format',
      });
      return;
    }

    if (startDate <= new Date()) {
      res.status(400).json({
        success: false,
        error: 'INVALID_DATE',
        message: 'scheduledStart must be in the future',
      });
      return;
    }

    if (
      typeof estimatedDuration !== 'number' ||
      !Number.isFinite(estimatedDuration) ||
      estimatedDuration <= 0
    ) {
      res.status(400).json({
        success: false,
        error: 'INVALID_DURATION',
        message: 'estimatedDuration must be positive',
      });
      return;
    }

    const status = await maintenanceService.scheduleMaintenance(
      startDate,
      estimatedDuration,
      message
    );

    broadcastMaintenanceStatus(status);

    res.json({
      success: true,
      message: 'Maintenance scheduled successfully',
      maintenance: status,
    });

    logger.info('[AdminController] Maintenance scheduled', {
      scheduledStart: startDate,
      estimatedDuration,
      ip: req.ip,
    });
  } catch (error) {
    logger.error('[AdminController] Error scheduling maintenance', { error });
    res.status(500).json({
      success: false,
      error: 'INTERNAL_ERROR',
      message: 'Error scheduling maintenance',
    });
  }
}

export async function cancelScheduledMaintenance(req: Request, res: Response): Promise<void> {
  try {
    const status = await maintenanceService.cancelScheduledMaintenance();

    broadcastMaintenanceStatus(status);

    res.json({
      success: true,
      message: 'Scheduled maintenance cancelled',
      maintenance: status,
    });

    logger.info('[AdminController] Scheduled maintenance cancelled', {
      ip: req.ip,
    });
  } catch (error) {
    logger.error('[AdminController] Error cancelling scheduled maintenance', { error });
    res.status(500).json({
      success: false,
      error: 'INTERNAL_ERROR',
      message: 'Error cancelling scheduled maintenance',
    });
  }
}

function broadcastMaintenanceStatus(status: MaintenanceStatus): void {
  sseService.broadcastToAll('maintenance:update', {
    maintenance: status,
    timestamp: new Date().toISOString(),
  });
  logger.info('[AdminController] Broadcasted maintenance status update');
}

export async function getFailedWithdrawals(req: Request, res: Response): Promise<void> {
  try {
    const { limit, offset } = parsePagination(req.query.limit, req.query.offset, {
      defaultLimit: 50,
      maxLimit: 100,
    });

    const { count, rows: withdrawals } = await Withdrawal.findAndCountAll({
      where: {
        status: 'failed',
      },
      order: [['createdAt', 'DESC']],
      limit,
      offset,
    });

    res.json({
      success: true,
      data: {
        withdrawals,
        total: count,
        limit,
        offset,
      },
    });

    logger.info('[AdminController] Retrieved failed withdrawals', {
      count,
      limit,
      offset,
      ip: req.ip,
    });
  } catch (error) {
    logger.error('[AdminController] Error getting failed withdrawals', { error });
    res.status(500).json({
      success: false,
      error: 'INTERNAL_ERROR',
      message: 'Error getting failed withdrawals',
    });
  }
}

export async function getManualReviewWithdrawals(req: Request, res: Response): Promise<void> {
  try {
    const { limit, offset } = parsePagination(req.query.limit, req.query.offset, {
      defaultLimit: 50,
      maxLimit: 100,
    });

    const { count, rows: withdrawals } = await Withdrawal.findAndCountAll({
      where: {
        status: 'manual_review',
      },
      order: [['createdAt', 'DESC']],
      limit,
      offset,
    });

    res.json({
      success: true,
      data: {
        withdrawals,
        total: count,
        limit,
        offset,
      },
    });

    logger.info('[AdminController] Retrieved manual review withdrawals', {
      count,
      limit,
      offset,
      ip: req.ip,
    });
  } catch (error) {
    logger.error('[AdminController] Error getting manual review withdrawals', { error });
    res.status(500).json({
      success: false,
      error: 'INTERNAL_ERROR',
      message: 'Error getting manual review withdrawals',
    });
  }
}

function convertAddressToTicker(nanAddress: string, ticker: CryptoTicker): string {
  const addressBody = nanAddress.replace(/^nan_/, '');
  const prefix = walletsConfig[ticker].prefix;
  return `${prefix}_${addressBody}`;
}

async function checkDepositAddressForTicker(
  nanAddress: string,
  ticker: CryptoTicker
): Promise<{ ticker: CryptoTicker; address: string; balance: string } | null> {
  const depositAddress = convertAddressToTicker(nanAddress, ticker);

  try {
    const balanceData = await getAccountBalance(depositAddress, ticker);

    if (balanceData.balance && balanceData.balance !== '0') {
      return {
        ticker,
        address: depositAddress,
        balance: balanceData.balance,
      };
    }

    return null;
  } catch (error) {
    logger.error(`Error checking balance for ${depositAddress} (${ticker})`, {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * Scans a paginated slice of deposit addresses with bounded concurrency
 * to prevent self-DoS / HTTP timeouts as the user count grows.
 */
export async function checkAllDepositAddresses(req: Request, res: Response): Promise<void> {
  try {
    const { limit, offset } = parsePagination(req.query.limit, req.query.offset, {
      defaultLimit: 50,
      maxLimit: 200,
    });

    logger.info('[AdminController] Starting paginated scan of deposit addresses', {
      limit,
      offset,
    });

    const { count: totalUsers, rows: users } = await User.findAndCountAll({
      attributes: ['id', 'depositAddress'],
      order: [['createdAt', 'ASC']],
      limit,
      offset,
    });

    const tickers = Object.keys(walletsConfig) as CryptoTicker[];
    const addressesWithBalance: Array<{
      userId: string;
      depositAddress: string;
      ticker: CryptoTicker;
      address: string;
      balance: string;
    }> = [];

    for (let i = 0; i < users.length; i += CHECK_ADDRESSES_BATCH_SIZE) {
      const batch = users.slice(i, i + CHECK_ADDRESSES_BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (user) => {
          const tickerResults = await Promise.all(
            tickers.map((ticker) => checkDepositAddressForTicker(user.depositAddress, ticker))
          );
          return tickerResults
            .filter((r): r is NonNullable<typeof r> => r !== null)
            .map((r) => ({
              userId: user.id,
              depositAddress: user.depositAddress,
              ...r,
            }));
        })
      );

      for (const userEntries of batchResults) {
        addressesWithBalance.push(...userEntries);
      }
    }

    if (addressesWithBalance.length > 0) {
      logger.error('[AdminController] Found addresses with non-zero balances', {
        count: addressesWithBalance.length,
        addresses: addressesWithBalance,
      });

      res.status(500).json({
        success: false,
        error: 'ADDRESSES_NOT_EMPTY',
        message: `Found ${addressesWithBalance.length} address(es) with non-zero balance`,
        data: {
          addressesWithBalance,
          totalAddressesScanned: users.length * tickers.length,
          totalUsers,
          limit,
          offset,
        },
      });
      return;
    }

    logger.info('[AdminController] Scanned deposit addresses are empty', {
      usersScanned: users.length,
      totalUsers,
    });

    res.json({
      success: true,
      message: 'Scanned deposit addresses are empty',
      data: {
        totalAddressesScanned: users.length * tickers.length,
        addressesWithBalance: 0,
        totalUsers,
        limit,
        offset,
      },
    });
  } catch (error) {
    logger.error('[AdminController] Error checking deposit addresses', { error });
    res.status(500).json({
      success: false,
      error: 'INTERNAL_ERROR',
      message: 'Error checking deposit addresses',
    });
  }
}
