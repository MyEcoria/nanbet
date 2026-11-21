import { tools } from 'nanocurrency-web';
import { Op } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';
import { LoginHistory, sequelize, User } from '../config/database';
import type { CallbackRequest } from '../types/auth.types';
import { canonicalizeNanoAddress, generateAuthToken, hashAuthToken } from '../utils/auth-token';
import { logger } from '../utils/logger';
import { create_account } from '../utils/nanswap_wallet';
import { sendAuthenticatedEvent } from './sse.service';
import { websocketService } from './websocket.service';

// Unauthenticated login challenge expires quickly (5 minutes)
const PRE_AUTH_TTL_MS = 5 * 60 * 1000;
// Authenticated session lasts 7 days
const AUTH_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function initiateSession(ipAddress: string): Promise<{
  sessionId: string;
  message: string;
  expiresAt: Date;
  expiresIn: number;
}> {
  const sessionId = uuidv4();
  const timestamp = Date.now();
  const message = `login to nanbet.io -${sessionId}-${timestamp}`;
  const expiresAt = new Date(timestamp + PRE_AUTH_TTL_MS);

  await LoginHistory.create({
    sessionId,
    message,
    userId: null,
    ipAddress,
    validityHours: 1,
    isAuthenticated: false,
    authToken: null,
    authTokenHash: null,
    expiresAt,
    createdAt: new Date(),
  });

  return {
    sessionId,
    message,
    expiresAt,
    expiresIn: Math.floor(PRE_AUTH_TTL_MS / 1000),
  };
}

export function verifySignature(data: CallbackRequest, expectedMessage: string): boolean {
  try {
    const expectedWithPrefix = `Signed Message: ${expectedMessage}`;

    if (data.message !== expectedWithPrefix) {
      return false;
    }

    if (data.signatureType !== 'nanocurrency-web') {
      return false;
    }

    if (
      !data.signature ||
      typeof data.signature !== 'string' ||
      !/^[0-9a-fA-F]{128}$/.test(data.signature)
    ) {
      return false;
    }

    if (!data.account || typeof data.account !== 'string' || !tools.validateAddress(data.account)) {
      return false;
    }

    const publicKey = tools.addressToPublicKey(data.account);
    const isValid = tools.verify(publicKey, data.signature, expectedWithPrefix);

    return isValid;
  } catch (error) {
    logger.error('Signature verification error', { error });
    return false;
  }
}

export async function processCallback(
  data: CallbackRequest
): Promise<{ success: boolean; userId?: string; sessionId?: string; message: string }> {
  try {
    if (typeof data.message !== 'string') {
      return { success: false, message: 'Invalid message format' };
    }

    const messageMatch = data.message.match(/^Signed Message: (.+)$/);
    if (!messageMatch) {
      return { success: false, message: 'Invalid message format' };
    }
    const originalMessage = messageMatch[1];

    // Canonicalize Nano address (normalize xrb_ -> nano_) so one keypair maps to one User
    let canonicalAddress: string;
    try {
      canonicalAddress = canonicalizeNanoAddress(data.account);
    } catch {
      return { success: false, message: 'Invalid account address' };
    }

    // Lock the challenge row and verify signature atomically to prevent concurrent replay
    const preCheck = await sequelize.transaction(async (t) => {
      const session = await LoginHistory.findOne({
        where: {
          message: originalMessage,
          isAuthenticated: false,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!session) {
        return { error: 'Session not found or already authenticated' as const };
      }

      if (new Date() > new Date(session.expiresAt)) {
        return { error: 'Session expired' as const };
      }

      if (!verifySignature(data, session.message)) {
        return { error: 'Invalid signature' as const };
      }

      // Check existing user by canonical address (or legacy xrb_ variant if any)
      const legacyXrbAddress = canonicalAddress.replace(/^nano_/, 'xrb_');
      const existingUser = await User.findOne({
        where: {
          address: {
            [Op.in]: [canonicalAddress, legacyXrbAddress],
          },
        },
        transaction: t,
      });

      return { session, existingUser };
    });

    if ('error' in preCheck && preCheck.error) {
      return { success: false, message: preCheck.error };
    }

    const user = preCheck.existingUser;
    let newDepositAddress: string | null = null;

    if (!user) {
      newDepositAddress = await create_account();
    }

    const authToken = generateAuthToken();
    const authTokenHash = hashAuthToken(authToken);
    const tokenExpiresAt = new Date(Date.now() + AUTH_SESSION_TTL_MS);

    const finalized = await sequelize.transaction(async (t) => {
      const lockedSession = await LoginHistory.findOne({
        where: {
          id: preCheck.session.id,
          isAuthenticated: false,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!lockedSession) {
        return { error: 'Session not found or already authenticated' as const };
      }

      if (new Date() > new Date(lockedSession.expiresAt)) {
        return { error: 'Session expired' as const };
      }

      let resolvedUser = user;
      if (!resolvedUser) {
        const legacyXrbAddress = canonicalAddress.replace(/^nano_/, 'xrb_');
        resolvedUser = await User.findOne({
          where: {
            address: {
              [Op.in]: [canonicalAddress, legacyXrbAddress],
            },
          },
          transaction: t,
        });

        if (!resolvedUser) {
          resolvedUser = await User.create(
            {
              address: canonicalAddress,
              depositAddress: newDepositAddress as string,
              createdAt: new Date(),
            },
            { transaction: t }
          );
        }
      }

      await lockedSession.update(
        {
          userId: resolvedUser.id,
          isAuthenticated: true,
          validityHours: 7 * 24,
          authToken: null,
          authTokenHash,
          expiresAt: tokenExpiresAt,
        },
        { transaction: t }
      );

      return { user: resolvedUser, sessionId: lockedSession.sessionId, createdNew: !user };
    });

    if ('error' in finalized && finalized.error) {
      return { success: false, message: finalized.error };
    }

    if (finalized.createdNew && newDepositAddress) {
      await websocketService.addDepositAddress(newDepositAddress);
      logger.info('New user created', {
        userId: finalized.user.id,
        address: finalized.user.address,
      });
    }

    sendAuthenticatedEvent(finalized.sessionId, finalized.user.address, authToken);

    return {
      success: true,
      userId: finalized.user.id,
      sessionId: finalized.sessionId,
      message: 'Authentication successful',
    };
  } catch (error) {
    logger.error('Error processing callback', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    return { success: false, message: 'Internal server error' };
  }
}

export async function validateSession(sessionId: string): Promise<{
  valid: boolean;
  session?: LoginHistory;
  message: string;
}> {
  const session = await LoginHistory.findOne({
    where: { sessionId },
  });

  if (!session) {
    return { valid: false, message: 'Session not found' };
  }

  if (new Date() > new Date(session.expiresAt)) {
    return { valid: false, message: 'Session expired' };
  }

  return { valid: true, session, message: 'Session valid' };
}

export async function cleanupExpiredSessions(): Promise<number> {
  const now = new Date();
  const expiredAuthCutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const result = await LoginHistory.destroy({
    where: {
      [Op.or]: [
        {
          expiresAt: { [Op.lt]: now },
          isAuthenticated: false,
        },
        {
          expiresAt: { [Op.lt]: expiredAuthCutoff },
          isAuthenticated: true,
        },
      ],
    },
  });

  if (result > 0) {
    logger.info('Cleaned up expired sessions', { count: result });
  }

  return result;
}
