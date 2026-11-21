import type { NextFunction, Request, Response } from 'express';
import { LoginHistory, User } from '../config/database';
import { hashAuthToken } from '../utils/auth-token';
import { logger } from '../utils/logger';

export interface AuthRequest extends Request {
  user?: User;
  session?: LoginHistory;
}

export function extractBearerToken(authHeader: unknown): string | null {
  if (typeof authHeader !== 'string') {
    return null;
  }
  if (!authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

export async function verifyToken(
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const token = extractBearerToken(req.headers.authorization);

    if (!token) {
      res.status(401).json({
        success: false,
        message: 'No authentication token provided',
      });
      return;
    }

    const tokenHash = hashAuthToken(token);

    const session = await LoginHistory.findOne({
      where: {
        authTokenHash: tokenHash,
        isAuthenticated: true,
      },
      include: [
        {
          model: User,
          as: 'user',
        },
      ],
    });

    if (!session) {
      res.status(401).json({
        success: false,
        message: 'Invalid or expired token',
      });
      return;
    }

    if (new Date() > new Date(session.expiresAt)) {
      res.status(401).json({
        success: false,
        message: 'Session expired',
      });
      return;
    }

    if (!session.userId || !session.user) {
      res.status(401).json({
        success: false,
        message: 'Invalid session',
      });
      return;
    }

    req.user = session.user;
    req.session = session;

    next();
  } catch (error) {
    logger.error('Auth middleware error', { error });
    res.status(500).json({
      success: false,
      message: 'Authentication error',
    });
  }
}
