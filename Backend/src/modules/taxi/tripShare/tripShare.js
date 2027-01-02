import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Router } from 'express';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../utils/ApiError.js';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { RIDE_STATUS } from '../constants/index.js';
import { authenticate } from '../middlewares/authMiddleware.js';
import { getRideDetails } from '../services/rideService.js';
import { Ride } from '../user/models/Ride.js';
import { tripShareView } from './tripShareView.js';

/**
 * "Share my trip": a link the rider sends to family, which opens a web page
 * with the driver's live position. One link per trip. It stops showing
 * anything when the trip ends or the rider stops sharing.
 *
 * The random token is the document's _id, so looking one up needs no extra
 * index (production runs with autoIndex off).
 */
const tripShareSchema = new mongoose.Schema(
  {
    _id: { type: String },
    rideId: { type: mongoose.Schema.Types.ObjectId, ref: 'TaxiRide', required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'TaxiUser', required: true },
  },
  { timestamps: true },
);
const TripShare = mongoose.models.TaxiTripShare || mongoose.model('TaxiTripShare', tripShareSchema, 'taxi_trip_shares');

const linkFor = (token) =>
  `${String(env.publicFrontendUrl || 'https://ohoride.in').replace(/\/+$/, '')}/track/${token}`;

const findMyRide = async (rideId, userId) => {
  if (!mongoose.Types.ObjectId.isValid(String(rideId))) throw new ApiError(400, 'Invalid ride id');
  const ride = await Ride.findOne({ _id: rideId, userId }).select('status driverId').lean();
  if (!ride) throw new ApiError(404, 'Ride not found');
  return ride;
};

export const tripShareRouter = Router();

tripShareRouter.post('/rides/:rideId/share', authenticate(['user']), asyncHandler(async (req, res) => {
  const userId = req.auth.sub;
  const ride = await findMyRide(req.params.rideId, userId);
  if (!ride.driverId || ![RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING].includes(ride.status)) {
    throw new ApiError(409, 'You can share a trip once a driver has accepted it, until it ends.');
  }
  const existing = await TripShare.findOne({ rideId: ride._id }).select('_id').lean();
  const token = existing?._id || crypto.randomBytes(18).toString('base64url');
  if (!existing) await TripShare.create({ _id: token, rideId: ride._id, userId });
  res.status(201).json({ success: true, data: { url: linkFor(token) } });
}));

// The rider changed their mind: every link for this trip stops working.
tripShareRouter.delete('/rides/:rideId/share', authenticate(['user']), asyncHandler(async (req, res) => {
  const ride = await findMyRide(req.params.rideId, req.auth.sub);
  await TripShare.deleteMany({ rideId: ride._id });
  res.json({ success: true, data: { sharing: false } });
}));

// Public: whoever the rider sent the link to has no account.
tripShareRouter.get('/common/shared-trips/:token', asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const share = await TripShare.findById(String(req.params.token)).select('rideId').lean();
  if (!share) throw new ApiError(404, 'This link is not valid, or the rider stopped sharing.');
  res.json({ success: true, data: tripShareView(await getRideDetails(share.rideId)) });
}));
