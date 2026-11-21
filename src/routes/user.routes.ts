import { Router } from 'express';
import { spinWheel } from '../controllers/nanchat.controller';
import {
  callback,
  events,
  getMaintenanceStatus,
  getMe,
  initiate,
} from '../controllers/user.controller';
import { verifyToken } from '../middlewares/auth.middleware';
import {
  authCallbackRateLimiter,
  authInitiateRateLimiter,
  spinWheelRateLimiter,
  sseRateLimiter,
} from '../middlewares/rate-limit.middleware';
import { verifyTurnstile } from '../middlewares/turnstile.middleware';

const router = Router();

router.post('/initiate', authInitiateRateLimiter, initiate);
router.get('/events/:sessionId', sseRateLimiter, events);
router.post('/callback', authCallbackRateLimiter, callback);
router.get('/me', verifyToken, getMe);
router.get('/maintenance', getMaintenanceStatus);
router.post('/spin-wheel', spinWheelRateLimiter, verifyToken, verifyTurnstile, spinWheel);

export default router;
