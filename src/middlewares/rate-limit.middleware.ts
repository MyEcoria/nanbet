import rateLimit from 'express-rate-limit';

function createLimiter(windowMs: number, limit: number, message: string) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
      success: false,
      error: 'RATE_LIMIT_EXCEEDED',
      message,
    },
  });
}

// Strict brute-force protection for /admin/* endpoints
export const adminRateLimiter = createLimiter(
  15 * 60 * 1000,
  15,
  'Too many admin requests. Please try again later.'
);

// Session initiation (prevents login_history flooding)
export const authInitiateRateLimiter = createLimiter(
  15 * 60 * 1000,
  20,
  'Too many authentication attempts. Please try again later.'
);

// Signature callback endpoint
export const authCallbackRateLimiter = createLimiter(
  15 * 60 * 1000,
  30,
  'Too many callback attempts. Please try again later.'
);

// SSE connection endpoint
export const sseRateLimiter = createLimiter(
  15 * 60 * 1000,
  30,
  'Too many SSE connection attempts. Please try again later.'
);

// Welcome wheel endpoint
export const spinWheelRateLimiter = createLimiter(
  15 * 60 * 1000,
  10,
  'Too many wheel spin attempts. Please try again later.'
);

// Withdrawal creation endpoint
export const withdrawalRateLimiter = createLimiter(
  15 * 60 * 1000,
  10,
  'Too many withdrawal requests. Please try again later.'
);

// General API rate limit
export const globalApiRateLimiter = createLimiter(
  60 * 1000,
  120,
  'Too many requests. Please slow down.'
);
