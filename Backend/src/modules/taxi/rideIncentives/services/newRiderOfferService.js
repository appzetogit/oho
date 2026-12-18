import { ApiError } from '../../../../utils/ApiError.js';
import { Vehicle } from '../../admin/models/Vehicle.js';
import { Ride } from '../../user/models/Ride.js';
import { User } from '../../user/models/User.js';
import { NewRiderOfferSettings } from '../models/NewRiderOfferSettings.js';
import { newRiderOfferForRide, normalizeNewRiderOfferSettings } from './newRiderOfferRules.js';

const getSettings = async () =>
  (await NewRiderOfferSettings.findOne({ key: 'new_rider_offer' }).lean())
  || { enabled: false, offer_price: 9, rides_per_customer: 3, vehicle_type_ids: [] };

/**
 * Rides already completed on this rider's phone number. Counted across every
 * account with that number, so deleting the account and signing up again with
 * the same number does not restart the offer. Cancelled rides don't count.
 */
export const countCompletedRidesForPhone = async (userId) => {
  const user = await User.findById(userId).select('phone').lean();
  const phone = String(user?.phone || '').trim();
  const userIds = phone
    ? (await User.find({ phone }).select('_id').lean()).map((row) => row._id)
    : [userId];
  return Ride.countDocuments({ userId: { $in: userIds }, status: 'completed', serviceType: 'ride' });
};

/** The offer for a booking being made now, or null. Never throws: a booking must not fail over it. */
export const resolveNewRiderOffer = async ({ userId, ...ride }) => {
  try {
    const settings = normalizeNewRiderOfferSettings(await getSettings());
    if (!settings.enabled) return null;
    const completedRides = await countCompletedRidesForPhone(userId);
    return newRiderOfferForRide({ settings, completedRides, ...ride });
  } catch (error) {
    console.warn('[new-rider-offer] skipped:', error?.message || error);
    return null;
  }
};

/** For the rider app: is the offer on for me, at what price, and how many rides are left. */
export const getRiderOfferStatus = async (userId) => {
  const settings = normalizeNewRiderOfferSettings(await getSettings());
  if (!settings.enabled) return { active: false };
  const completedRides = await countCompletedRidesForPhone(userId);
  const ridesLeft = Math.max(0, settings.rides_per_customer - completedRides);
  return {
    active: ridesLeft > 0,
    price: settings.offer_price,
    ridesPerCustomer: settings.rides_per_customer,
    ridesLeft,
    vehicleTypeIds: settings.vehicle_type_ids,
  };
};

export const getNewRiderOfferAdminView = async () => {
  const [settings, vehicles, offerRides] = await Promise.all([
    getSettings(),
    Vehicle.find({ active: true, transport_type: { $in: ['taxi', 'both'] } }).select('name').sort({ name: 1 }).lean(),
    Ride.aggregate([
      { $match: { 'newRiderOffer.applied': true, status: 'completed' } },
      { $group: { _id: null, rides: { $sum: 1 }, topUp: { $sum: { $ifNull: ['$newRiderOffer.topUp', 0] } } } },
    ]),
  ]);
  return {
    settings: normalizeNewRiderOfferSettings(settings),
    vehicles: vehicles.map((item) => ({ id: String(item._id), name: item.name })),
    summary: { completedOfferRides: offerRides[0]?.rides || 0, totalTopUp: offerRides[0]?.topUp || 0 },
  };
};

export const updateNewRiderOfferSettings = async (payload = {}, adminId = '') => {
  const current = await getSettings();
  const next = normalizeNewRiderOfferSettings({ ...current, ...payload });
  if (next.enabled && !(next.offer_price >= 0)) {
    throw new ApiError(400, 'Set an offer price before switching the offer on');
  }
  const saved = await NewRiderOfferSettings.findOneAndUpdate(
    { key: 'new_rider_offer' },
    { $set: { ...next, updatedBy: String(adminId || '') } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ).lean();
  return normalizeNewRiderOfferSettings(saved);
};
