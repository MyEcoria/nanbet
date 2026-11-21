import { Router } from 'express';
import {
  createWithdrawal,
  getWithdrawal,
  getWithdrawals,
} from '../controllers/withdrawal.controller';
import { verifyToken } from '../middlewares/auth.middleware';
import { checkMaintenance } from '../middlewares/maintenance.middleware';
import { withdrawalRateLimiter } from '../middlewares/rate-limit.middleware';

const router = Router();

router.use(verifyToken);

// Apply rate limiting and maintenance check to withdrawal creation
router.post('/', withdrawalRateLimiter, checkMaintenance, createWithdrawal);

// Allow viewing withdrawals even during maintenance
router.get('/', getWithdrawals);
router.get('/:id', getWithdrawal);

export default router;
