import type { Response } from 'express';
import { LoginHistory, sequelize, User } from '../config/database';
import type { AuthRequest } from '../middlewares/auth.middleware';
import {
  addMemberToGroup,
  computeWheelResult,
  creditWheelPrize,
  getUserWagerVolumeUSD,
  MIN_WHEEL_VOLUME_USD,
} from '../services/nanchat.service';
import { logger } from '../utils/logger';

/**
 * POST /user/spin-wheel
 *
 * Atomically claims the user's one-time wheel spin inside a SQL transaction
 * with a row lock (preventing TOCTOU double-claims), enforces an anti-Sybil
 * minimum wager volume and per-IP spin limit, verifies NanChat group addition
 * before crediting, and uses server-side CSPRNG for the prize roll.
 */
export async function spinWheel(req: AuthRequest, res: Response): Promise<void> {
  try {
    const user = req.user;

    if (!user) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }

    const ipAddress = req.ip || req.socket.remoteAddress || 'unknown';

    // Atomically lock user, verify eligibility, and claim the spin slot BEFORE external calls
    const claimResult = await sequelize.transaction(async (t) => {
      const lockedUser = await User.findByPk(user.id, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!lockedUser) {
        return { ok: false as const, status: 401, message: 'User not found' };
      }

      if (lockedUser.nanchatGroupMember) {
        return {
          ok: false as const,
          status: 400,
          message: 'You have already joined the NanChat group and spun the wheel.',
        };
      }

      // Per-IP spin limit (5 accounts max per IP)
      if (ipAddress !== 'unknown') {
        const spunCount = await User.count({
          distinct: true,
          col: 'id',
          where: {
            nanchatGroupMember: true,
          },
          include: [
            {
              model: LoginHistory,
              as: 'loginHistory',
              where: {
                ipAddress,
              },
              required: true,
            },
          ],
          transaction: t,
        });

        if (spunCount >= 5) {
          return {
            ok: false as const,
            status: 400,
            message: 'Limit of 5 wheel spins per IP address has been reached.',
          };
        }
      }

      // Anti-Sybil eligibility: require minimum verified wager volume
      const totalVolumeUSD = await getUserWagerVolumeUSD(lockedUser.id, t);
      if (MIN_WHEEL_VOLUME_USD > 0 && totalVolumeUSD < MIN_WHEEL_VOLUME_USD) {
        return {
          ok: false as const,
          status: 403,
          message: `You must wager at least $${MIN_WHEEL_VOLUME_USD.toFixed(2)} before spinning the welcome wheel.`,
        };
      }

      // Atomically claim the one-time spin slot
      await lockedUser.update(
        {
          nanchatGroupMember: true,
          wheelSpunAt: new Date(),
        },
        { transaction: t }
      );

      return { ok: true as const, lockedUser, totalVolumeUSD };
    });

    if (!claimResult.ok) {
      res.status(claimResult.status).json({
        success: false,
        message: claimResult.message,
      });
      return;
    }

    // 1. Add to NanChat group — must succeed before crediting any reward
    try {
      await addMemberToGroup(claimResult.lockedUser.address);
    } catch (nanchatError) {
      logger.error('Failed to add user to NanChat group; rolling back wheel spin claim', {
        userId: user.id,
        error: nanchatError instanceof Error ? nanchatError.message : String(nanchatError),
      });

      // Release the claim so the user can retry once NanChat is reachable
      await User.update(
        { nanchatGroupMember: false, wheelSpunAt: null },
        { where: { id: user.id } }
      ).catch((rollbackError) => {
        logger.error('Failed to roll back wheel spin claim', { userId: user.id, rollbackError });
      });

      res.status(502).json({
        success: false,
        message: 'Could not add you to the NanChat group right now. Please try again later.',
      });
      return;
    }

    // 2. Compute wheel result using server-side CSPRNG
    const prize = await computeWheelResult(claimResult.lockedUser, claimResult.totalVolumeUSD);

    // 3. Credit prize atomically with row lock + Big.js
    await creditWheelPrize(claimResult.lockedUser.id, prize);

    res.json({
      success: true,
      prize: {
        currency: prize.currency,
        amount: prize.amount,
      },
      message:
        prize.currency === 'NONE'
          ? 'You joined the group but the wheel landed on nothing this time. Good luck next time!'
          : `Congratulations! You won ${prize.amount} ${prize.currency}!`,
    });
  } catch (error) {
    logger.error('Error in spinWheel controller', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
}
