import { Transaction } from 'sequelize';
import { sequelize } from '../config/database';
import wallets from '../config/wallets';
import { User } from '../models/User.model';
import { Withdrawal } from '../models/Withdrawal.model';
import {
  addBalance,
  compareDecimal,
  getBalanceField,
  isSupportedCurrency,
  subtractBalance,
} from '../utils/balance';
import {
  extractAddressBody,
  validateAndNormalizeAmount,
  validateCryptoAddress,
} from '../utils/currency';
import { logger } from '../utils/logger';
import {
  DefiniteSendFailureError,
  sendFeeless,
  UncertainBroadcastError,
} from '../utils/nanswap_wallet';

const MINIMUM_WITHDRAWAL_AMOUNTS: Record<string, number> = {
  XNO: 0.000001,
  BAN: 0.00001,
  XRO: 0.00001,
  ANA: 0.00001,
  XDG: 0.00001,
  NANUSD: 0.00001,
  NANBTC: 0.00001,
};

interface CreateWithdrawalRequest {
  userId: string;
  currency: string;
  amount: number;
  destinationAddress: string;
}

interface WithdrawalResult {
  success: boolean;
  message: string;
  withdrawal?: Withdrawal;
  error?: string;
}

export class WithdrawalService {
  /**
   * Checks whether destinationAddress corresponds to any platform hot wallet
   * (comparing the 60-char address body so cross-prefix matches are also blocked).
   */
  private isHotWalletAddress(address: string): boolean {
    const targetBody = extractAddressBody(address);
    for (const config of Object.values(wallets)) {
      if (extractAddressBody(config.mainAccountHot) === targetBody) {
        return true;
      }
    }
    return false;
  }

  /**
   * Creates a withdrawal request with transaction locks to prevent double-spend and race conditions
   */
  async createWithdrawal(request: CreateWithdrawalRequest): Promise<WithdrawalResult> {
    const { userId, currency, amount, destinationAddress } = request;

    try {
      if (!isSupportedCurrency(currency)) {
        return {
          success: false,
          message: 'Invalid currency',
          error: 'INVALID_CURRENCY',
        };
      }

      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
        return {
          success: false,
          message: 'Invalid withdrawal amount',
          error: 'INVALID_AMOUNT',
        };
      }

      const amountValidation = validateAndNormalizeAmount(amount, currency);
      if (!amountValidation.valid || !amountValidation.normalizedString) {
        return {
          success: false,
          message: amountValidation.error || 'Invalid withdrawal amount',
          error: 'INVALID_AMOUNT',
        };
      }

      const normalizedAmountStr = amountValidation.normalizedString;
      const minAmount = MINIMUM_WITHDRAWAL_AMOUNTS[currency] || 0;
      if (compareDecimal(normalizedAmountStr, minAmount) < 0) {
        return {
          success: false,
          message: `Minimum withdrawal amount is ${minAmount} ${currency}`,
          error: 'AMOUNT_TOO_LOW',
        };
      }

      if (
        typeof destinationAddress !== 'string' ||
        !validateCryptoAddress(destinationAddress, currency)
      ) {
        return {
          success: false,
          message: 'Invalid destination address',
          error: 'INVALID_ADDRESS',
        };
      }

      // Reject withdrawals targeting our own hot wallet or any internal user deposit address
      if (this.isHotWalletAddress(destinationAddress)) {
        return {
          success: false,
          message: 'Cannot withdraw to a platform internal address',
          error: 'INTERNAL_ADDRESS_FORBIDDEN',
        };
      }

      const internalNanAddress = `nan_${extractAddressBody(destinationAddress)}`;
      const matchingDepositUser = await User.findOne({
        where: { depositAddress: internalNanAddress },
        attributes: ['id'],
      });

      if (matchingDepositUser) {
        return {
          success: false,
          message: 'Cannot withdraw to a platform deposit address',
          error: 'INTERNAL_ADDRESS_FORBIDDEN',
        };
      }

      const balanceField = getBalanceField(currency);

      const result = await sequelize.transaction(
        {
          isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED,
        },
        async (t) => {
          const user = await User.findByPk(userId, {
            lock: t.LOCK.UPDATE,
            transaction: t,
          });

          if (!user) {
            throw new Error('USER_NOT_FOUND');
          }

          const pendingWithdrawals = await Withdrawal.count({
            where: {
              userId,
              status: ['pending', 'processing'],
            },
            transaction: t,
          });

          if (pendingWithdrawals > 0) {
            throw new Error('PENDING_WITHDRAWAL_EXISTS');
          }

          const currentBalance = String(user[balanceField] ?? '0');

          if (compareDecimal(currentBalance, normalizedAmountStr) < 0) {
            throw new Error('INSUFFICIENT_BALANCE');
          }

          const newBalance = subtractBalance(currentBalance, normalizedAmountStr);
          await user.update({ [balanceField]: newBalance }, { transaction: t });

          const withdrawal = await Withdrawal.create(
            {
              userId,
              currency,
              amount: normalizedAmountStr,
              destinationAddress,
              status: 'pending',
            },
            { transaction: t }
          );

          logger.info('Withdrawal created successfully', {
            withdrawalId: withdrawal.id,
            userId,
            currency,
            amount: normalizedAmountStr,
            previousBalance: currentBalance,
            newBalance,
          });

          return { user, withdrawal };
        }
      );

      this.processWithdrawal(result.withdrawal.id).catch((error) => {
        logger.error('Error processing withdrawal asynchronously', { error });
      });

      return {
        success: true,
        message: 'Withdrawal request created successfully',
        withdrawal: result.withdrawal,
      };
    } catch (error) {
      logger.error('Error creating withdrawal', { error, request });

      if (error instanceof Error) {
        switch (error.message) {
          case 'USER_NOT_FOUND':
            return { success: false, message: 'User not found', error: 'USER_NOT_FOUND' };
          case 'PENDING_WITHDRAWAL_EXISTS':
            return {
              success: false,
              message: 'You already have a pending withdrawal. Please wait for it to complete.',
              error: 'PENDING_WITHDRAWAL_EXISTS',
            };
          case 'INSUFFICIENT_BALANCE':
            return {
              success: false,
              message: 'Insufficient balance',
              error: 'INSUFFICIENT_BALANCE',
            };
        }
      }

      return {
        success: false,
        message: 'Failed to create withdrawal request',
        error: 'UNKNOWN_ERROR',
      };
    }
  }

  /**
   * Process the withdrawal by sending the transaction on the blockchain.
   * Never auto-refunds on uncertain broadcast errors (network/timeout/5xx) or
   * post-broadcast DB update errors — marks as `manual_review` instead.
   */
  private async processWithdrawal(withdrawalId: string): Promise<void> {
    // Atomically claim the pending withdrawal to prevent duplicate sends
    const [affectedRows] = await Withdrawal.update(
      { status: 'processing' },
      { where: { id: withdrawalId, status: 'pending' } }
    );

    if (affectedRows === 0) {
      logger.warn('Withdrawal not found or not in pending status', { withdrawalId });
      return;
    }

    const withdrawal = await Withdrawal.findByPk(withdrawalId);
    if (!withdrawal) {
      logger.error('Withdrawal missing right after claiming', { withdrawalId });
      return;
    }

    if (!isSupportedCurrency(withdrawal.currency)) {
      await this.refundWithdrawal(
        withdrawalId,
        `Unknown wallet configuration for ${withdrawal.currency}`
      );
      return;
    }

    const walletConfig = wallets[withdrawal.currency];

    let rawAmount: string;
    try {
      rawAmount = walletConfig.converter.megaToRaw(String(withdrawal.amount));
    } catch (conversionError) {
      const reason =
        conversionError instanceof Error ? conversionError.message : 'Amount conversion failed';
      await this.refundWithdrawal(withdrawalId, reason);
      return;
    }

    let transactionHash: string;
    try {
      transactionHash = await sendFeeless(
        withdrawal.currency,
        walletConfig.mainAccountHot,
        withdrawal.destinationAddress,
        rawAmount,
        withdrawal.id
      );
    } catch (sendError) {
      const reason = sendError instanceof Error ? sendError.message : 'Unknown send error';

      if (sendError instanceof DefiniteSendFailureError) {
        logger.warn('Definite pre-broadcast withdrawal failure, refunding user', {
          withdrawalId,
          reason,
        });
        await this.refundWithdrawal(withdrawalId, reason);
        return;
      }

      // UncertainBroadcastError or any unexpected exception: funds may already be on-chain.
      // NEVER auto-refund — flag for manual reconciliation using idempotency key `withdrawal.id`.
      logger.error(
        'Uncertain withdrawal broadcast state — flagging for manual_review (NO auto-refund)',
        {
          withdrawalId,
          error: reason,
          isUncertain: sendError instanceof UncertainBroadcastError,
        }
      );

      await this.markManualReview(withdrawalId, `Uncertain broadcast: ${reason}`);
      return;
    }

    // Transaction was broadcast on-chain! If updating DB fails, NEVER refund.
    try {
      await withdrawal.update({
        status: 'completed',
        transactionHash,
        processedAt: new Date(),
      });

      logger.info('Withdrawal processed successfully', {
        withdrawalId,
        transactionHash,
        currency: withdrawal.currency,
        amount: withdrawal.amount,
      });
    } catch (dbError) {
      logger.error(
        'CRITICAL: Withdrawal broadcast succeeded on-chain but DB update failed (NO refund)',
        {
          withdrawalId,
          transactionHash,
          error: dbError instanceof Error ? dbError.message : String(dbError),
        }
      );
      await this.markManualReview(
        withdrawalId,
        `Broadcast succeeded (tx: ${transactionHash}) but DB completion update failed`
      );
    }
  }

  private async markManualReview(withdrawalId: string, reason: string): Promise<void> {
    try {
      await Withdrawal.update(
        {
          status: 'manual_review',
          failureReason: reason,
        },
        {
          where: {
            id: withdrawalId,
            status: ['pending', 'processing'],
          },
        }
      );
    } catch (error) {
      logger.error('Failed to mark withdrawal as manual_review', {
        withdrawalId,
        reason,
        error,
      });
    }
  }

  /**
   * Refund a definitively failed withdrawal by crediting back the user's balance.
   * Only allows transitioning from `pending` or `processing` -> `failed`.
   */
  private async refundWithdrawal(withdrawalId: string, failureReason: string): Promise<void> {
    try {
      await sequelize.transaction(async (t) => {
        const withdrawal = await Withdrawal.findByPk(withdrawalId, {
          lock: t.LOCK.UPDATE,
          transaction: t,
        });

        if (!withdrawal) {
          throw new Error('Withdrawal not found');
        }

        if (withdrawal.status !== 'pending' && withdrawal.status !== 'processing') {
          logger.warn('Cannot refund withdrawal in current status', {
            withdrawalId,
            status: withdrawal.status,
          });
          return;
        }

        await withdrawal.update(
          {
            status: 'failed',
            failureReason,
            processedAt: new Date(),
          },
          { transaction: t }
        );

        const user = await User.findByPk(withdrawal.userId, {
          lock: t.LOCK.UPDATE,
          transaction: t,
        });

        if (!user) {
          throw new Error('User not found for refund');
        }

        const balanceField = getBalanceField(withdrawal.currency);
        const currentBalance = String(user[balanceField] ?? '0');
        const newBalance = addBalance(currentBalance, String(withdrawal.amount));

        await user.update({ [balanceField]: newBalance }, { transaction: t });

        logger.info('Withdrawal refunded', {
          withdrawalId,
          userId: withdrawal.userId,
          currency: withdrawal.currency,
          amount: withdrawal.amount,
          previousBalance: currentBalance,
          newBalance,
        });
      });
    } catch (error) {
      logger.error('Error refunding withdrawal', { error, withdrawalId });
    }
  }

  /**
   * Get withdrawal history for a user
   */
  async getUserWithdrawals(userId: string, limit = 20, offset = 0): Promise<Withdrawal[]> {
    try {
      const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 100);
      const safeOffset = Math.max(0, Math.floor(offset));

      const withdrawals = await Withdrawal.findAll({
        where: { userId },
        order: [['createdAt', 'DESC']],
        limit: safeLimit,
        offset: safeOffset,
      });

      return withdrawals;
    } catch (error) {
      logger.error('Error fetching user withdrawals', { error, userId });
      return [];
    }
  }

  /**
   * Get a specific withdrawal by ID
   */
  async getWithdrawalById(withdrawalId: string, userId: string): Promise<Withdrawal | null> {
    try {
      const withdrawal = await Withdrawal.findOne({
        where: {
          id: withdrawalId,
          userId,
        },
      });

      return withdrawal;
    } catch (error) {
      logger.error('Error fetching withdrawal', { error, withdrawalId, userId });
      return null;
    }
  }
}

export const withdrawalService = new WithdrawalService();
