import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { logger } from '../utils/logger';

/**
 * Constant-time comparison of two secret strings using SHA-256 digests so
 * neither string length nor prefix matches leak timing information.
 */
export function constantTimeCompare(provided: string, expected: string): boolean {
  const providedDigest = crypto.createHash('sha256').update(provided).digest();
  const expectedDigest = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

export function verifyAdminKey(req: Request, res: Response, next: NextFunction): void {
  try {
    const rawAdminKey = req.headers['x-admin-key'];

    if (typeof rawAdminKey !== 'string' || rawAdminKey.length === 0) {
      res.status(401).json({
        success: false,
        error: 'MISSING_ADMIN_KEY',
        message: 'Admin key is required',
      });
      return;
    }

    const expectedKey = process.env.ADMIN_KEY;

    if (!expectedKey) {
      logger.error('[AdminMiddleware] ADMIN_KEY not configured in environment');
      res.status(500).json({
        success: false,
        error: 'SERVER_MISCONFIGURED',
        message: 'Admin key not configured',
      });
      return;
    }

    if (!constantTimeCompare(rawAdminKey, expectedKey)) {
      logger.warn('[AdminMiddleware] Invalid admin key attempt', {
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });

      res.status(403).json({
        success: false,
        error: 'INVALID_ADMIN_KEY',
        message: 'Invalid admin key',
      });
      return;
    }

    next();
  } catch (error) {
    logger.error('[AdminMiddleware] Error verifying admin key', { error });
    res.status(500).json({
      success: false,
      error: 'INTERNAL_ERROR',
      message: 'Error verifying admin key',
    });
  }
}
