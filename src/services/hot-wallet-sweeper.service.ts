import { UniqueConstraintError } from 'sequelize';
import type { Server as SocketIOServer } from 'socket.io';
import { Deposit, sequelize } from '../config/database';
import walletsConfig from '../config/wallets';
import { User } from '../models/User.model';
import type { CryptoTicker } from '../types/wallet.types';
import {
  addBalance,
  compareDecimal,
  formatBalanceUpdate,
  getBalanceField,
  toBig,
} from '../utils/balance';
import { logger } from '../utils/logger';
import { getAccountBalance, getAccountHistory, sendFeeless } from '../utils/nanswap_wallet';

const SWEEP_INTERVAL = (Number(process.env.SWEEP_INTERVAL) || 10) * 60 * 1000;
const SWEEP_BATCH_SIZE = 5;
let io: SocketIOServer | null = null;
let isSweeping = false;

/**
 * Converts a generic nan_ address to a ticker-specific address
 */
function convertAddressToTicker(nanAddress: string, ticker: CryptoTicker): string {
  const addressBody = nanAddress.replace(/^nan_/, '');
  const prefix = walletsConfig[ticker].prefix;
  return `${prefix}_${addressBody}`;
}

/**
 * Credits any missed on-chain `receive` blocks not yet present in `deposits`,
 * strictly idempotently via UNIQUE(ticker, txHash) and User FOR UPDATE lock.
 * NEVER credits based on raw account_balance.
 */
async function reconcileUncreditedReceives(
  nanAddress: string,
  depositAddress: string,
  ticker: CryptoTicker
): Promise<string | null> {
  const walletConfig = walletsConfig[ticker];
  const history = await getAccountHistory(depositAddress, ticker, 20);
  const receiveBlocks = history.filter(
    (entry) =>
      entry.type === 'receive' &&
      typeof entry.hash === 'string' &&
      /^[0-9a-fA-F]{64}$/.test(entry.hash) &&
      entry.amount &&
      entry.amount !== '0'
  );

  let resolvedUserId: string | null = null;

  for (const block of receiveBlocks) {
    // Fast-path check before opening a write transaction
    const existing = await Deposit.findOne({
      where: { ticker, txHash: block.hash },
      attributes: ['id', 'userId'],
    });
    if (existing) {
      resolvedUserId = existing.userId;
      continue;
    }

    const megaAmountRaw = walletConfig.converter.rawToMega(block.amount);
    const megaAmountStr = toBig(megaAmountRaw).toFixed(10);
    if (compareDecimal(megaAmountStr, 0) <= 0) {
      continue;
    }

    const balanceField = getBalanceField(ticker);

    try {
      const creditedUser = await sequelize.transaction(async (t) => {
        const user = await User.findOne({
          where: { depositAddress: nanAddress },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!user) {
          logger.error(`[Sweeper] User not found for deposit address ${nanAddress}`);
          return null;
        }

        await Deposit.create(
          {
            userId: user.id,
            ticker,
            txHash: block.hash,
            amountRaw: String(block.amount),
            amountMega: megaAmountStr,
            status: 'credited',
          },
          { transaction: t }
        );

        const previousBalance = String(user[balanceField] ?? '0');
        const newBalance = addBalance(previousBalance, megaAmountStr);
        await user.update({ [balanceField]: newBalance }, { transaction: t });

        logger.info(`[${ticker}] Credited missed receive block during sweep`, {
          userId: user.id,
          txHash: block.hash,
          previousBalance,
          newBalance,
        });

        return user;
      });

      if (creditedUser) {
        resolvedUserId = creditedUser.id;
        await creditedUser.reload();

        if (io) {
          io.to(`user:${creditedUser.id}`).emit(
            'balance:update',
            formatBalanceUpdate(creditedUser)
          );
          io.to(`user:${creditedUser.id}`).emit('notification', {
            type: 'deposit',
            message: `Deposit received: ${megaAmountRaw} ${ticker}`,
            amount: Number(megaAmountStr),
            currency: ticker,
            timestamp: new Date().toISOString(),
          });
        }
      }
    } catch (err) {
      if (err instanceof UniqueConstraintError) {
        logger.debug(`[${ticker}] Receive block already credited concurrently`, {
          txHash: block.hash,
        });
      } else {
        throw err;
      }
    }
  }

  return resolvedUserId;
}

/**
 * Sweeps a single deposit address for a specific ticker if it has a balance.
 * Reconciles missed receive blocks by txHash (idempotent), then sweeps on-chain
 * funds to the hot wallet without ever re-crediting from account_balance.
 */
async function sweepDepositAddressForTicker(
  nanAddress: string,
  ticker: CryptoTicker
): Promise<void> {
  const depositAddress = convertAddressToTicker(nanAddress, ticker);

  try {
    const balanceData = await getAccountBalance(depositAddress, ticker);

    if (!balanceData.balance || balanceData.balance === '0') {
      return;
    }

    const hotWallet = walletsConfig[ticker].mainAccountHot;

    logger.warn(`[Sweeper] Residual on-chain balance detected on ${depositAddress}`, {
      ticker,
      address: depositAddress,
      balance: balanceData.balance,
      hotWallet,
    });

    // 1. Reconcile any uncredited receive blocks by txHash (never by raw balance!)
    const userId = await reconcileUncreditedReceives(nanAddress, depositAddress, ticker);

    // 2. Re-check balance right before sweeping in case WebSocket just swept it
    const refreshedBalance = await getAccountBalance(depositAddress, ticker);
    if (!refreshedBalance.balance || refreshedBalance.balance === '0') {
      return;
    }

    // 3. Sweep funds to hot wallet (transfer ONLY — never re-credit)
    const blockHash = await sendFeeless(
      ticker,
      depositAddress,
      hotWallet,
      refreshedBalance.balance
    );

    if (userId) {
      await Deposit.update(
        {
          status: 'swept',
          sweepTxHash: blockHash,
          sweptAt: new Date(),
        },
        {
          where: {
            userId,
            ticker,
            status: 'credited',
          },
        }
      );
    }

    logger.info(`[Sweeper] Swept ${refreshedBalance.balance} ${ticker} to hot wallet`, {
      block: blockHash,
      ticker,
      address: depositAddress,
      userId,
    });
  } catch (error) {
    logger.error(`Error sweeping deposit address ${depositAddress} for ${ticker}`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Sweeps a single deposit address for all tickers
 */
export async function sweepDepositAddress(nanAddress: string): Promise<void> {
  const tickers = Object.keys(walletsConfig) as CryptoTicker[];

  await Promise.all(tickers.map((ticker) => sweepDepositAddressForTicker(nanAddress, ticker)));
}

/**
 * Scans all deposit addresses in bounded batches and sweeps any with balance
 */
async function sweepAllDepositAddresses(): Promise<void> {
  if (isSweeping) {
    logger.warn('[Sweeper] Previous sweep still in progress, skipping tick');
    return;
  }

  isSweeping = true;
  try {
    logger.info('Starting hot wallet sweep...');

    const users = await User.findAll({
      attributes: ['depositAddress'],
    });

    logger.info(`Scanning ${users.length} deposit addresses`);

    for (let i = 0; i < users.length; i += SWEEP_BATCH_SIZE) {
      const batch = users.slice(i, i + SWEEP_BATCH_SIZE);
      await Promise.all(batch.map((user) => sweepDepositAddress(user.depositAddress)));
    }

    logger.info('Hot wallet sweep completed');
  } catch (error) {
    logger.error('Error during hot wallet sweep', {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    isSweeping = false;
  }
}

/**
 * Starts the hot wallet sweeper service
 */
export function startHotWalletSweeper(socketIO?: SocketIOServer): void {
  logger.info('Starting hot wallet sweeper service...');

  if (socketIO) {
    io = socketIO;
    logger.info('Socket.IO server attached to hot wallet sweeper');
  }

  sweepAllDepositAddresses();

  setInterval(() => {
    sweepAllDepositAddresses();
  }, SWEEP_INTERVAL);

  logger.info(`Hot wallet sweeper scheduled to run every ${SWEEP_INTERVAL / 1000 / 60} minutes`);
}
