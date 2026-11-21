import type { NextFunction, Request, Response } from 'express';
import { getAllowedHostnames } from '../config/cors';
import { logger } from '../utils/logger';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_TIMEOUT_MS = 5_000;

interface TurnstileVerifyResponse {
  success: boolean;
  'error-codes'?: string[];
  challenge_ts?: string;
  hostname?: string;
}

/**
 * Middleware: verifyTurnstile
 *
 * Expects the client to send a Cloudflare Turnstile token in the request body
 * as `cf_turnstile_response`. Verifies it against Cloudflare's Siteverify API
 * and validates the returned hostname.
 */
export async function verifyTurnstile(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const secretKey = process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY;

  if (!secretKey) {
    logger.error('CLOUDFLARE_TURNSTILE_SECRET_KEY is not set — Turnstile check skipped');
    // Fail open only in development so you can run locally without Turnstile
    if (process.env.NODE_ENV === 'development') {
      next();
      return;
    }
    res.status(500).json({ success: false, message: 'Server misconfiguration' });
    return;
  }

  const token: unknown = req.body?.cf_turnstile_response;

  if (!token || typeof token !== 'string' || token.trim() === '') {
    res.status(400).json({
      success: false,
      message: 'Missing Turnstile token. Please complete the CAPTCHA.',
    });
    return;
  }

  // Rely on Express req.ip (configured with bounded trust proxy) rather than raw headers
  const clientIp = req.ip || req.socket.remoteAddress || '';

  try {
    const formData = new FormData();
    formData.append('secret', secretKey);
    formData.append('response', token);
    if (clientIp) formData.append('remoteip', clientIp);

    const verifyRes = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });

    if (!verifyRes.ok) {
      logger.error('Turnstile API returned non-200 status', { status: verifyRes.status });
      res.status(502).json({
        success: false,
        message: 'Could not verify CAPTCHA. Please try again.',
      });
      return;
    }

    const data = (await verifyRes.json()) as TurnstileVerifyResponse;

    if (!data.success) {
      logger.warn('Turnstile verification failed', {
        errorCodes: data['error-codes'],
        ip: clientIp,
      });
      res.status(403).json({
        success: false,
        message: 'CAPTCHA verification failed. Please refresh and try again.',
        errorCodes: data['error-codes'],
      });
      return;
    }

    const allowedHostnames = getAllowedHostnames();
    if (allowedHostnames.length > 0) {
      const responseHostname = (data.hostname || '').toLowerCase();
      if (!responseHostname || !allowedHostnames.includes(responseHostname)) {
        logger.warn('Turnstile hostname mismatch', {
          receivedHostname: data.hostname,
          allowedHostnames,
          ip: clientIp,
        });
        res.status(403).json({
          success: false,
          message: 'CAPTCHA verification failed (invalid hostname).',
        });
        return;
      }
    }

    next();
  } catch (error) {
    logger.error('Turnstile verification error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(502).json({
      success: false,
      message: 'Could not verify CAPTCHA. Please try again.',
    });
  }
}
