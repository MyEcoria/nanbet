import { Router } from 'express';
import {
  activateMaintenance,
  cancelScheduledMaintenance,
  checkAllDepositAddresses,
  deactivateMaintenance,
  getFailedWithdrawals,
  getMaintenanceStatus,
  getManualReviewWithdrawals,
  scheduleMaintenance,
} from '../controllers/admin.controller';
import { verifyAdminKey } from '../middlewares/admin.middleware';
import { adminRateLimiter } from '../middlewares/rate-limit.middleware';

const router = Router();

// Strict rate-limiting before key verification to prevent brute-force
router.use(adminRateLimiter);
router.use(verifyAdminKey);

// Maintenance management routes
router.get('/maintenance/status', getMaintenanceStatus);
router.post('/maintenance/activate', activateMaintenance);
router.post('/maintenance/deactivate', deactivateMaintenance);
router.post('/maintenance/schedule', scheduleMaintenance);
router.post('/maintenance/cancel', cancelScheduledMaintenance);

// Withdrawal management routes
router.get('/withdrawals/failed', getFailedWithdrawals);
router.get('/withdrawals/manual-review', getManualReviewWithdrawals);

// Deposit address scanning route
router.get('/check-addresses', checkAllDepositAddresses);

export default router;
