import { Router } from 'express';
import { authenticate } from '../../middlewares/authMiddleware.js';
import { asyncHandler } from '../../../../utils/asyncHandler.js';
import {
  clearDriverStrikes,
  getIncentiveAdminView,
  listIncentivePayouts,
  reverseIncentivePayout,
  reverseRecentDriverIncentives,
  updateIncentiveSettings,
} from '../services/incentiveService.js';

/**
 * Admin controls for the company's per-ride top-up for drivers.
 *
 * Mounted ahead of the admin router, like coins and payouts, so no catch-all
 * there can swallow the path, and it checks the admin login itself.
 */
export const rideIncentivesRouter = Router();

const admin = authenticate(['admin']);

rideIncentivesRouter.get('/admin/ride-incentives/settings', admin, asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await getIncentiveAdminView() });
}));

rideIncentivesRouter.put('/admin/ride-incentives/settings', admin, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await updateIncentiveSettings(req.body || {}, req.auth?.sub) });
}));

rideIncentivesRouter.get('/admin/ride-incentives/payouts', admin, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await listIncentivePayouts(req.query || {}) });
}));

// Take one paid incentive back from the driver's wallet as a fake ride.
rideIncentivesRouter.post('/admin/ride-incentives/payouts/:payoutId/reverse', admin, asyncHandler(async (req, res) => {
  res.json({
    success: true,
    data: await reverseIncentivePayout({ payoutId: req.params.payoutId, adminId: req.auth?.sub, reason: req.body?.reason }),
  });
}));

// Take back everything a driver was paid in the last `days` days (default 7).
rideIncentivesRouter.post('/admin/ride-incentives/drivers/:driverId/reverse-recent', admin, asyncHandler(async (req, res) => {
  res.json({
    success: true,
    data: await reverseRecentDriverIncentives({
      driverId: req.params.driverId,
      days: req.body?.days,
      adminId: req.auth?.sub,
      reason: req.body?.reason,
    }),
  });
}));

// Pardon a driver: their strikes stop counting and any suspension lifts.
rideIncentivesRouter.post('/admin/ride-incentives/drivers/:driverId/clear-strikes', admin, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await clearDriverStrikes(req.params.driverId) });
}));
