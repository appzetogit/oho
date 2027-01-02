import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError.js';
import { getOrLoadCachedValue, readCachedValue } from '../../../utils/cache.js';
import { normalizePoint, toPoint } from '../../../utils/geo.js';
import { RIDE_LIVE_STATUS, RIDE_STATUS } from '../constants/index.js';
import { AdminBusinessSetting } from '../admin/models/AdminBusinessSetting.js';
import { SetPrice } from '../admin/models/SetPrice.js';
import { Vehicle } from '../admin/models/Vehicle.js';
import { Driver } from '../driver/models/Driver.js';
import { WalletTransaction } from '../driver/models/WalletTransaction.js';
import { incrementDriverTodaySummaryForCompletedRide } from '../driver/services/driverTodaySummaryService.js';
import { payRideIncentive, promiseRideIncentive } from '../rideIncentives/services/incentiveService.js';
import { applyDriverWalletAdjustment, ensureDriverWalletCanAcceptRide, settleCompletedRideWallet } from '../driver/services/walletService.js';
import { sendRideInvoiceEmail } from './invoiceService.js';
import { assertNotSelfBooking } from './selfBookingGuard.js';
import { Delivery } from '../user/models/Delivery.js';
import { RideBid } from '../user/models/RideBid.js';
import { Ride } from '../user/models/Ride.js';
import { User } from '../user/models/User.js';
import { UserWallet } from '../user/models/UserWallet.js';
import { consumeUserSubscriptionRide, resolveApplicableUserSubscription } from '../user/services/subscriptionService.js';
import { reservePromoForRide } from './promoService.js';
import { getTipSettings } from './appSettingsService.js';
import { getBidRideSettings, resolveTransportDispatchConfig } from './transportSettingsService.js';
import { assessAcceptDistance } from './pickupDistance.js';
import { notifyRideLifecycle } from './rideNotificationService.js';
import { resolveServerCheckedFare } from './fareGuardService.js';
import { resolveNewRiderOffer } from '../rideIncentives/services/newRiderOfferService.js';
import {
  computeWaitingCharge,
  correctCompletedTripFare,
  haversineMeters,
  isRoundTripIntercity,
  odometerStepMeters,
} from './fareGuardRules.js';

const clearUserActiveRideIfPresent = async (user) => {
  if (!user?.currentRideId) {
    return;
  }

  const activeRide = await Ride.findById(user.currentRideId);

  if (!activeRide) {
    user.currentRideId = null;
    await user.save();
    return;
  }

  if ([RIDE_STATUS.COMPLETED, RIDE_STATUS.CANCELLED].includes(activeRide.status)) {
    user.currentRideId = null;
    await user.save();
    return;
  }

  activeRide.status = RIDE_STATUS.CANCELLED;
  activeRide.liveStatus = RIDE_LIVE_STATUS.CANCELLED;
  await activeRide.save();
  await syncDeliveryWithRide(activeRide);

  await Promise.all([
    activeRide.driverId ? Driver.findByIdAndUpdate(activeRide.driverId, { isOnRide: false }) : Promise.resolve(),
    User.findByIdAndUpdate(activeRide.userId, { currentRideId: null }),
  ]);

  user.currentRideId = null;
};

export const clearDriverActiveRideIfStale = async (driverOrId) => {
  const driver =
    typeof driverOrId === 'object' && driverOrId?._id
      ? driverOrId
      : await Driver.findById(driverOrId);

  if (!driver?.isOnRide) {
    return driver;
  }

  const activeRide = await Ride.findOne({
    driverId: driver._id,
    status: { $in: activeRideStatuses },
  }).select('_id status liveStatus');

  if (activeRide) {
    return driver;
  }

  driver.isOnRide = false;
  await driver.save();

  return driver;
};

const normalizeRidePaymentMethod = (paymentMethod) => (
  !paymentMethod || String(paymentMethod).trim().toLowerCase() === 'cash' ? 'cash' : 'online'
);

const normalizeServiceType = (serviceType) => {
  const normalized = String(serviceType || 'ride').trim().toLowerCase();
  return ['parcel', 'intercity'].includes(normalized) ? normalized : 'ride';
};

const ensureUserWallet = async (userId) => {
  if (!userId) {
    return;
  }

  await UserWallet.updateOne(
    { userId },
    { $setOnInsert: { userId, balance: 0, refundWallet: 0, transactions: [] } },
    { upsert: true },
  );
};

const getUserReferralProgramSettings = async () => {
  const setting = await AdminBusinessSetting.findOne({ scope: 'default' }).lean();
  const userReferral = setting?.referral?.user || {};

  return {
    enabled: Boolean(userReferral.enabled),
    type: String(userReferral.type || 'instant_referrer').trim().toLowerCase(),
    amount: Math.max(0, Number(userReferral.amount || 0) || 0),
    rideCount: Math.max(0, Number(userReferral.ride_count || 0) || 0),
  };
};

const getDriverReferralProgramSettings = async () => {
  const setting = await AdminBusinessSetting.findOne({ scope: 'default' }).lean();
  const driverReferral = setting?.referral?.driver || {};

  return {
    enabled: Boolean(driverReferral.enabled),
    type: String(driverReferral.type || 'instant_referrer').trim().toLowerCase(),
    amount: Math.max(0, Number(driverReferral.amount || 0) || 0),
    rideCount: Math.max(0, Number(driverReferral.ride_count || 0) || 0),
  };
};

const creditUserWalletByReference = async ({ userId, amount, title, referenceKey }) => {
  const normalizedAmount = Math.max(0, Number(amount || 0) || 0);
  const normalizedReferenceKey = String(referenceKey || '').trim();

  if (!userId || normalizedAmount <= 0 || !normalizedReferenceKey) {
    return 'skipped';
  }

  await ensureUserWallet(userId);

  const existingTransaction = await UserWallet.findOne({
    userId,
    'transactions.referenceKey': normalizedReferenceKey,
  })
    .select('_id')
    .lean();

  if (existingTransaction) {
    return 'existing';
  }

  await UserWallet.updateOne(
    { userId },
    {
      $inc: { balance: normalizedAmount },
      $push: {
        transactions: {
          $each: [
            {
              kind: 'credit',
              amount: normalizedAmount,
              title: String(title || 'Referral Reward').trim(),
              referenceKey: normalizedReferenceKey,
            },
          ],
          $slice: -50,
        },
      },
    },
  );

  return 'credited';
};

const creditDriverWalletByReference = async ({ driverId, amount, title, referenceKey, metadata = {} }) => {
  const normalizedAmount = Math.max(0, Number(amount || 0) || 0);
  const normalizedReferenceKey = String(referenceKey || '').trim();

  if (!driverId || normalizedAmount <= 0 || !normalizedReferenceKey) {
    return 'skipped';
  }

  const existingTransaction = await WalletTransaction.findOne({
    driverId,
    'metadata.referenceKey': normalizedReferenceKey,
  })
    .select('_id')
    .lean();

  if (existingTransaction) {
    return 'existing';
  }

  await applyDriverWalletAdjustment({
    driverId,
    amount: normalizedAmount,
    type: 'adjustment',
    description: String(title || 'Referral Reward').trim(),
    metadata: {
      ...metadata,
      referenceKey: normalizedReferenceKey,
      source: 'driver_referral',
    },
  });

  return 'credited';
};

const processCompletedRideReferralReward = async (ride) => {
  if (!ride?.userId) {
    return;
  }

  const referredUser = await User.findById(ride.userId)
    .select('phone referredBy referredRideCompletionCount referralRewardGrantedAt')
    .lean();

  if (!referredUser?.referredBy || referredUser?.referralRewardGrantedAt) {
    return;
  }

  const settings = await getUserReferralProgramSettings();
  const isConditionalProgram =
    settings.enabled &&
    ['conditional_referrer', 'conditional_referrer_new'].includes(settings.type);

  if (!isConditionalProgram) {
    return;
  }

  const completedRideCount = await Ride.countDocuments({
    userId: ride.userId,
    status: RIDE_STATUS.COMPLETED,
    serviceType: { $in: ['ride', 'intercity'] },
  });

  const requiredRideCount = Math.max(1, settings.rideCount || 1);

  await User.updateOne(
    { _id: ride.userId },
    { $set: { referredRideCompletionCount: completedRideCount } },
  );

  if (completedRideCount < requiredRideCount || settings.amount <= 0) {
    return;
  }

  const rewardBaseKey = `user-referral:completed:${String(ride.userId)}:${requiredRideCount}`;
  const referrerResult = await creditUserWalletByReference({
    userId: referredUser.referredBy,
    amount: settings.amount,
    title: `Referral reward after ${completedRideCount} completed rides by ${referredUser.phone || 'referred user'}`,
    referenceKey: `${rewardBaseKey}:referrer`,
  });

  let newUserResult = 'skipped';
  if (settings.type === 'conditional_referrer_new') {
    newUserResult = await creditUserWalletByReference({
      userId: ride.userId,
      amount: settings.amount,
      title: `Referral completion reward after ${completedRideCount} rides`,
      referenceKey: `${rewardBaseKey}:new-user`,
    });
  }

  const rewardSatisfied =
    ['credited', 'existing'].includes(referrerResult) &&
    (settings.type !== 'conditional_referrer_new' || ['credited', 'existing'].includes(newUserResult));

  if (rewardSatisfied) {
    await User.updateOne(
      { _id: ride.userId },
      { $set: { referralRewardGrantedAt: new Date(), referredRideCompletionCount: completedRideCount } },
    );
  }
};

const processCompletedDriverReferralReward = async (ride) => {
  if (!ride?.driverId) {
    return;
  }

  const referredDriver = await Driver.findById(ride.driverId)
    .select('phone referredBy referredRideCompletionCount referralRewardGrantedAt')
    .lean();

  if (!referredDriver?.referredBy || referredDriver?.referralRewardGrantedAt) {
    return;
  }

  const settings = await getDriverReferralProgramSettings();
  const isConditionalProgram =
    settings.enabled &&
    ['conditional_referrer', 'conditional_referrer_new'].includes(settings.type);

  if (!isConditionalProgram) {
    return;
  }

  const completedRideCount = await Ride.countDocuments({
    driverId: ride.driverId,
    status: RIDE_STATUS.COMPLETED,
  });

  const requiredRideCount = Math.max(1, settings.rideCount || 1);

  await Driver.updateOne(
    { _id: ride.driverId },
    { $set: { referredRideCompletionCount: completedRideCount } },
  );

  if (completedRideCount < requiredRideCount || settings.amount <= 0) {
    return;
  }

  const rewardBaseKey = `driver-referral:completed:${String(ride.driverId)}:${requiredRideCount}`;
  const referrerResult = await creditDriverWalletByReference({
    driverId: referredDriver.referredBy,
    amount: settings.amount,
    title: `Referral reward after ${completedRideCount} completed rides by ${referredDriver.phone || 'referred driver'}`,
    referenceKey: `${rewardBaseKey}:referrer`,
    metadata: {
      referredDriverId: String(ride.driverId),
      completedRideCount,
    },
  });

  let newDriverResult = 'skipped';
  if (settings.type === 'conditional_referrer_new') {
    newDriverResult = await creditDriverWalletByReference({
      driverId: ride.driverId,
      amount: settings.amount,
      title: `Referral completion reward after ${completedRideCount} rides`,
      referenceKey: `${rewardBaseKey}:new-driver`,
      metadata: {
        referrerDriverId: String(referredDriver.referredBy),
        completedRideCount,
      },
    });
  }

  const rewardSatisfied =
    ['credited', 'existing'].includes(referrerResult) &&
    (settings.type !== 'conditional_referrer_new' || ['credited', 'existing'].includes(newDriverResult));

  if (rewardSatisfied) {
    await Driver.updateOne(
      { _id: ride.driverId },
      { $set: { referralRewardGrantedAt: new Date(), referredRideCompletionCount: completedRideCount } },
    );
  }
};

const normalizeAddress = (value = '') => String(value || '').trim();
const generateRideOtp = () => String(Math.floor(1000 + Math.random() * 9000));
const DEFAULT_BID_STEP_AMOUNT = 10;
const DEFAULT_MAX_BID_STEPS = 5;

const normalizeParcelPayload = (parcel = {}) => ({
  category: String(parcel.category || '').trim(),
  weight: String(parcel.weight || '').trim(),
  description: String(parcel.description || '').trim(),
  deliveryCategory: String(parcel.deliveryCategory || parcel.delivery_category || '').trim().toLowerCase(),
  goodsTypeFor: String(parcel.goodsTypeFor || parcel.goods_type_for || '').trim(),
  deliveryScope: String(parcel.deliveryScope || (parcel.isOutstation ? 'outstation' : 'city')).trim().toLowerCase() === 'outstation'
    ? 'outstation'
    : 'city',
  isOutstation: Boolean(parcel.isOutstation || String(parcel.deliveryScope || '').trim().toLowerCase() === 'outstation'),
  senderName: String(parcel.senderName || '').trim(),
  senderMobile: String(parcel.senderMobile || '').trim(),
  receiverName: String(parcel.receiverName || '').trim(),
  receiverMobile: String(parcel.receiverMobile || '').trim(),
  photos: (Array.isArray(parcel.photos) ? parcel.photos : []).map((url) => String(url || '').trim()).filter(Boolean).slice(0, 2),
  instructions: String(parcel.instructions || '').trim().slice(0, 500),
  pickupProof: { url: String(parcel.pickupProof?.url || ''), at: parcel.pickupProof?.at || null },
  deliveryProof: { url: String(parcel.deliveryProof?.url || ''), at: parcel.deliveryProof?.at || null },
});

const normalizeIntercityPayload = (intercity = {}) => ({
  bookingId: String(intercity.bookingId || '').trim(),
  fromCity: String(intercity.fromCity || '').trim(),
  toCity: String(intercity.toCity || '').trim(),
  tripType: String(intercity.tripType || '').trim(),
  travelDate: String(intercity.travelDate || intercity.date || '').trim(),
  passengers: Math.max(Number(intercity.passengers || 1), 1),
  distance: Math.max(Number(intercity.distance || 0), 0),
  vehicleName: String(intercity.vehicleName || '').trim(),
});

const normalizeScheduledAt = (value) => {
  if (!value) {
    return null;
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

export const DRIVER_SCHEDULE_LOCK_WINDOW_MS = 30 * 60 * 1000;
const DRIVER_SCHEDULE_MIN_DURATION_MINUTES = 30;
const DRIVER_SCHEDULE_TURNOVER_BUFFER_MS = 15 * 60 * 1000;

const getScheduledRideTimestamp = (ride = {}) => {
  const scheduledAt = ride?.scheduledAt ? new Date(ride.scheduledAt) : null;
  const time = scheduledAt?.getTime?.() || NaN;
  return Number.isFinite(time) ? time : NaN;
};

export const isRideScheduledForFuture = (ride = {}, referenceTime = new Date()) => {
  const scheduledTime = getScheduledRideTimestamp(ride);
  return Number.isFinite(scheduledTime) && scheduledTime > new Date(referenceTime).getTime();
};

const getScheduledRideCommitmentWindow = (ride = {}) => {
  const scheduledTime = getScheduledRideTimestamp(ride);

  if (!Number.isFinite(scheduledTime)) {
    return null;
  }

  const durationMinutes = Math.max(
    DRIVER_SCHEDULE_MIN_DURATION_MINUTES,
    Number(ride?.estimatedDurationMinutes || 0),
  );

  return {
    startTime: scheduledTime - DRIVER_SCHEDULE_LOCK_WINDOW_MS,
    endTime:
      scheduledTime +
      (durationMinutes * 60 * 1000) +
      DRIVER_SCHEDULE_TURNOVER_BUFFER_MS,
  };
};

const doRideCommitmentWindowsOverlap = (firstWindow, secondWindow) => (
  Boolean(firstWindow)
  && Boolean(secondWindow)
  && firstWindow.startTime < secondWindow.endTime
  && secondWindow.startTime < firstWindow.endTime
);

export const findDriverConflictingScheduledRide = async ({
  driverId,
  ride,
  excludeRideId = null,
  session = null,
} = {}) => {
  const normalizedDriverId = String(driverId || '').trim();
  const targetWindow = getScheduledRideCommitmentWindow(ride);

  if (!normalizedDriverId || !targetWindow) {
    return null;
  }

  const query = {
    driverId: normalizedDriverId,
    scheduledAt: { $ne: null },
    status: { $in: [RIDE_STATUS.SEARCHING, RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING] },
    liveStatus: { $nin: [RIDE_LIVE_STATUS.CANCELLED, RIDE_LIVE_STATUS.COMPLETED] },
  };

  if (excludeRideId) {
    query._id = { $ne: excludeRideId };
  }

  const ridesQuery = Ride.find(query)
    .select('_id scheduledAt estimatedDurationMinutes status liveStatus')
    .sort({ scheduledAt: 1 })
    .lean();

  if (session) {
    ridesQuery.session(session);
  }

  const rides = await ridesQuery;

  return rides.find((candidateRide) =>
    doRideCommitmentWindowsOverlap(
      targetWindow,
      getScheduledRideCommitmentWindow(candidateRide),
    )) || null;
};

export const getDriverIdsBlockedByUpcomingScheduledRides = async (
  driverIds = [],
  { referenceTime = new Date(), lockWindowMs = DRIVER_SCHEDULE_LOCK_WINDOW_MS, session = null } = {},
) => {
  const normalizedDriverIds = [...new Set((Array.isArray(driverIds) ? driverIds : [driverIds])
    .map((id) => String(id || '').trim())
    .filter(Boolean))];

  if (normalizedDriverIds.length === 0) {
    return new Set();
  }

  const windowStart = new Date(referenceTime);
  const windowEnd = new Date(windowStart.getTime() + Math.max(0, Number(lockWindowMs) || 0));
  const query = {
    driverId: { $in: normalizedDriverIds },
    scheduledAt: {
      $ne: null,
      $gte: windowStart,
      $lte: windowEnd,
    },
    status: { $in: [RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING] },
    liveStatus: { $nin: [RIDE_LIVE_STATUS.CANCELLED, RIDE_LIVE_STATUS.COMPLETED] },
  };

  const ridesQuery = Ride.find(query).select('driverId').lean();
  if (session) {
    ridesQuery.session(session);
  }

  const rides = await ridesQuery;
  return new Set(
    rides
      .map((ride) => String(ride?.driverId || '').trim())
      .filter(Boolean),
  );
};

const normalizeVehicleTypeIds = (vehicleTypeIds = [], vehicleTypeId = null) => {
  const values = Array.isArray(vehicleTypeIds) ? vehicleTypeIds : [vehicleTypeIds];

  if (vehicleTypeId) {
    values.push(vehicleTypeId);
  }

  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
};

const normalizeVehicleKey = (value = '') => String(value || '').trim().toLowerCase();

const normalizeVehicleKeys = (vehicles = []) => {
  const keys = vehicles.flatMap((vehicle) => [
    vehicle?.name,
    vehicle?.vehicle_type,
    vehicle?.icon_types,
    String(vehicle?.name || '').replace(/\s+/g, '_'),
    String(vehicle?.icon_types || '').replace(/\s+/g, '_'),
  ]);

  return [...new Set(keys.map(normalizeVehicleKey).filter(Boolean))];
};

const normalizeBidStepAmount = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? Math.round(amount) : DEFAULT_BID_STEP_AMOUNT;
};

const clampPercentage = (value, fallback = 0) => {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }

  return Math.max(0, Math.min(100, numericValue));
};

const toPositiveNumber = (value, fallback) => {
  const numericValue = Number(value);
  return Number.isFinite(numericValue) && numericValue > 0 ? numericValue : fallback;
};

const alignBidAmountToStep = ({ baseFare, amount, bidStepAmount, direction = 'up' }) => {
  const safeBaseFare = Math.max(0, Math.round(Number(baseFare || 0)));
  const safeStep = normalizeBidStepAmount(bidStepAmount);
  const safeAmount = Math.max(0, Math.round(Number(amount || 0)));
  const delta = safeAmount - safeBaseFare;

  if (delta === 0) {
    return safeBaseFare;
  }

  const absoluteDelta = Math.abs(delta);
  const rawSteps = absoluteDelta / safeStep;
  const normalizedSteps = direction === 'down'
    ? Math.floor(rawSteps)
    : direction === 'nearest'
      ? Math.round(rawSteps)
      : Math.ceil(rawSteps);

  const signedDelta = Math.sign(delta) * Math.max(0, normalizedSteps) * safeStep;
  return Math.max(0, safeBaseFare + signedDelta);
};

const resolveBidRideRange = ({ baseFare, bidStepAmount, settings = {} }) => {
  const safeBaseFare = Math.max(0, Math.round(Number(baseFare || 0)));
  const safeStep = normalizeBidStepAmount(bidStepAmount);
  const driverLowPercentage = clampPercentage(settings?.bidding_low_percentage, 10);
  const driverHighPercentage = clampPercentage(settings?.bidding_high_percentage, 20);
  const userLowPercentage = clampPercentage(settings?.user_bidding_low_percentage, 10);
  const userHighPercentage = clampPercentage(settings?.user_bidding_high_percentage, 20);

  const normalizedUserLowPercentage = Math.min(userLowPercentage, userHighPercentage);
  const normalizedUserHighPercentage = Math.max(userLowPercentage, userHighPercentage);
  const normalizedDriverLowPercentage = Math.min(driverLowPercentage, driverHighPercentage);
  const normalizedDriverHighPercentage = Math.max(driverLowPercentage, driverHighPercentage);

  const driverBidFloorFare = alignBidAmountToStep({
    baseFare: safeBaseFare,
    amount: safeBaseFare * (1 - (normalizedDriverLowPercentage / 100)),
    bidStepAmount: safeStep,
    direction: 'down',
  });
  const driverBidCeilingFare = alignBidAmountToStep({
    baseFare: safeBaseFare,
    amount: safeBaseFare * (1 + (normalizedDriverHighPercentage / 100)),
    bidStepAmount: safeStep,
    direction: 'up',
  });
  const userBidFloorFare = alignBidAmountToStep({
    baseFare: safeBaseFare,
    amount: safeBaseFare * (1 + (normalizedUserLowPercentage / 100)),
    bidStepAmount: safeStep,
    direction: 'up',
  });
  const userBidCeilingFare = alignBidAmountToStep({
    baseFare: safeBaseFare,
    amount: safeBaseFare * (1 + (normalizedUserHighPercentage / 100)),
    bidStepAmount: safeStep,
    direction: 'up',
  });

  return {
    safeBaseFare,
    safeStep,
    driverBidFloorFare: Math.min(driverBidFloorFare, safeBaseFare),
    driverBidCeilingFare: Math.max(driverBidCeilingFare, safeBaseFare),
    userBidFloorFare: Math.max(userBidFloorFare, safeBaseFare),
    userBidCeilingFare: Math.max(userBidCeilingFare, safeBaseFare),
  };
};

const clampBidAmountWithinRange = ({ amount, minFare, maxFare, baseFare, bidStepAmount }) => {
  const safeBaseFare = Math.max(0, Math.round(Number(baseFare || 0)));
  const safeMinFare = Math.max(0, Math.round(Number(minFare ?? safeBaseFare)));
  const safeMaxFare = Math.max(safeMinFare, Math.round(Number(maxFare ?? safeMinFare)));
  const safeRequestedFare = Number.isFinite(Number(amount))
    ? Math.round(Number(amount))
    : safeMinFare;
  const clampedFare = Math.min(safeMaxFare, Math.max(safeMinFare, safeRequestedFare));

  return alignBidAmountToStep({
    baseFare: safeBaseFare,
    amount: clampedFare,
    bidStepAmount,
    direction: 'nearest',
  });
};

const normalizeRideBidAmount = ({ ride, bidFare }) => {
  const safeBidFare = Math.round(Number(bidFare || 0));
  const baseFare = Math.max(0, Math.round(Number(ride?.baseFare || ride?.fare || 0)));
  const bidStepAmount = normalizeBidStepAmount(ride?.bidStepAmount);
  const bidFloorFare = Math.max(0, Math.round(Number(ride?.bidFloorFare ?? baseFare)));
  const userMaxBidFare = Math.max(bidFloorFare, Math.round(Number(ride?.userMaxBidFare || baseFare)));

  if (!Number.isFinite(safeBidFare) || safeBidFare < bidFloorFare) {
    throw new ApiError(400, 'Bid fare is below the minimum allowed floor');
  }

  if (safeBidFare > userMaxBidFare) {
    throw new ApiError(400, 'Bid fare exceeds rider ceiling');
  }

  const delta = safeBidFare - baseFare;
  if (Math.abs(delta) % bidStepAmount !== 0) {
    throw new ApiError(400, `Bid fare must increase in Rs ${bidStepAmount} steps`);
  }

  return {
    bidFare: safeBidFare,
    incrementAmount: delta,
  };
};

const serializeRideBid = (bid) => ({
  id: String(bid._id),
  rideId: String(bid.rideId?._id || bid.rideId),
  driverId: String(bid.driverId?._id || bid.driverId),
  bidFare: Number(bid.bidFare || 0),
  incrementAmount: Number(bid.incrementAmount || 0),
  status: String(bid.status || 'pending'),
  createdAt: bid.createdAt || null,
  updatedAt: bid.updatedAt || null,
  driver: bid.driverId && typeof bid.driverId === 'object'
    ? {
        id: String(bid.driverId._id),
        name: bid.driverId.name || '',
        phone: bid.driverId.phone || '',
        profileImage: bid.driverId.profileImage || '',
        vehicleType: bid.driverId.vehicleType || '',
        vehicleNumber: bid.driverId.vehicleNumber || '',
        vehicleColor: bid.driverId.vehicleColor || '',
        vehicleMake: bid.driverId.vehicleMake || '',
        vehicleModel: bid.driverId.vehicleModel || '',
        rating: bid.driverId.rating || '',
      }
    : null,
});

export const normalizeAllowedRidePaymentMethods = (paymentTypes = []) => {
  const rawItems = Array.isArray(paymentTypes)
    ? paymentTypes
    : typeof paymentTypes === 'string'
      ? paymentTypes.split(',')
      : [];

  const normalized = rawItems
    .map((item) => String(item || '').trim().toLowerCase())
    .filter(Boolean)
    .map((item) => (item === 'cash' ? 'cash' : item === 'online' || item === 'wallet' ? 'online' : null))
    .filter(Boolean);

  const unique = [...new Set(normalized)];
  return unique.length ? unique : ['cash', 'online'];
};

const SET_PRICE_CACHE_TTL_MS = 30_000;

export const resolveSetPriceForRide = async ({ zoneId = null, serviceLocationId = null, transportType = 'taxi', vehicleTypeId = null }) => {
  if (!vehicleTypeId) {
    return null;
  }

  const normalizedTransportType = String(transportType || 'taxi').trim().toLowerCase() || 'taxi';
  const filters = [
    ...(zoneId
      ? [
          {
            vehicle_type: vehicleTypeId,
            active: 1,
            status: 'active',
            zone_id: zoneId,
            transport_type: normalizedTransportType,
          },
          {
            vehicle_type: vehicleTypeId,
            active: 1,
            status: 'active',
            zone_id: zoneId,
            transport_type: 'both',
          },
        ]
      : []),
    ...(serviceLocationId
      ? [
          {
            vehicle_type: vehicleTypeId,
            active: 1,
            status: 'active',
            service_location_id: serviceLocationId,
            transport_type: normalizedTransportType,
          },
          {
            vehicle_type: vehicleTypeId,
            active: 1,
            status: 'active',
            service_location_id: serviceLocationId,
            transport_type: 'both',
          },
        ]
      : []),
    {
      vehicle_type: vehicleTypeId,
      active: 1,
      status: 'active',
      transport_type: normalizedTransportType,
    },
    {
      vehicle_type: vehicleTypeId,
      active: 1,
      status: 'active',
      transport_type: 'both',
    },
  ];

  const cacheKey = [
    'cache:set_price',
    String(zoneId || 'none'),
    String(serviceLocationId || 'none'),
    normalizedTransportType,
    String(vehicleTypeId),
  ].join(':');

  return getOrLoadCachedValue(
    cacheKey,
    {
      ttlMs: SET_PRICE_CACHE_TTL_MS,
      load: async () => {
        for (const filter of filters) {
          const match = await SetPrice.findOne(filter).sort({ updatedAt: -1, createdAt: -1 }).lean();
          if (match) {
            return match;
          }
        }

        return null;
      },
    },
  );
};

export const getAllowedRidePaymentMethodsForPricing = async ({ zoneId = null, serviceLocationId = null, transportType = 'taxi', vehicleTypeId = null }) => {
  const pricingRule = await resolveSetPriceForRide({ zoneId, serviceLocationId, transportType, vehicleTypeId });

  return {
    pricingRule,
    allowedPaymentMethods: normalizeAllowedRidePaymentMethods(pricingRule?.payment_type),
  };
};

const normalizeRideTransportType = (value = 'taxi') => {
  const normalized = String(value || 'taxi').trim().toLowerCase() || 'taxi';

  if (normalized === 'both' || normalized === 'all') {
    return 'taxi';
  }

  return normalized;
};

const buildDriverVehicleAcceptFilter = async (ride) => {
  const vehicleTypeIds = normalizeVehicleTypeIds(ride.dispatchVehicleTypeIds || [], ride.vehicleTypeId);

  if (vehicleTypeIds.length === 0) {
    const fallbackKeys = [
      ride?.vehicleIconType,
      ride?.vehicleType,
      String(ride?.vehicleIconType || '').replace(/\s+/g, '_'),
      String(ride?.vehicleType || '').replace(/\s+/g, '_'),
    ]
      .map(normalizeVehicleKey)
      .filter(Boolean);
    const clauses = [
      ...([...(new Set(fallbackKeys))].length
        ? [
            { vehicleType: { $in: [...(new Set(fallbackKeys))] } },
            { vehicleIconType: { $in: [...(new Set(fallbackKeys))] } },
          ]
        : []),
    ];

    return clauses.length > 1 ? { $or: clauses } : clauses[0] || {};
  }

  return { vehicleTypeId: { $in: vehicleTypeIds } };
};

const syncDeliveryWithRide = async (ride) => {
  if (!ride || (ride.serviceType || 'ride') !== 'parcel') {
    return null;
  }

  const payload = {
    rideId: ride._id,
    userId: ride.userId,
    driverId: ride.driverId || null,
    vehicleTypeId: ride.vehicleTypeId || null,
    vehicleIconType: ride.vehicleIconType || '',
    vehicleIconUrl: ride.vehicleIconUrl || '',
    status: ride.status,
    liveStatus: ride.liveStatus,
    pickupLocation: ride.pickupLocation,
    pickupAddress: normalizeAddress(ride.pickupAddress),
    dropLocation: ride.dropLocation,
    dropAddress: normalizeAddress(ride.dropAddress),
    fare: ride.fare,
    paymentMethod: ride.paymentMethod,
    parcel: normalizeParcelPayload(ride.parcel),
    acceptedAt: ride.acceptedAt || null,
    startedAt: ride.startedAt || null,
    completedAt: ride.completedAt || null,
  };

  if (ride.deliveryId) {
    return Delivery.findByIdAndUpdate(ride.deliveryId, payload, { returnDocument: 'after' });
  }

  const delivery = await Delivery.create(payload);
  ride.deliveryId = delivery._id;
  await ride.save();
  return delivery;
};

export const createRideRecord = async ({
  userId,
  pickupCoords,
  dropCoords,
  pickupAddress,
  dropAddress,
  stops,
  fare,
  estimatedDistanceMeters,
  estimatedDurationMinutes,
  vehicleTypeId,
  vehicleTypeIds,
  vehicleIconType,
  vehicleIconUrl,
  paymentMethod,
  serviceType,
  parcel,
  intercity,
  promo_code,
  zone_id,
  service_location_id,
  transport_type,
  scheduledAt,
  bookingMode,
  userMaxBidFare,
  bidStepAmount,
}) => {
  const user = await User.findById(userId);

  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  await clearUserActiveRideIfPresent(user);

  let safeFare = Number(fare);
  let safeEstimatedDistanceMeters = Math.max(0, Number(estimatedDistanceMeters || 0));
  let safeEstimatedDurationMinutes = Math.max(0, Number(estimatedDurationMinutes || 0));

  if (!Number.isFinite(safeFare) || safeFare < 0) {
    throw new ApiError(400, 'fare must be a positive number or zero');
  }

  const dispatchVehicleTypeIds = normalizeVehicleTypeIds(vehicleTypeIds, vehicleTypeId);

  if (dispatchVehicleTypeIds.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    throw new ApiError(400, 'vehicleTypeId is invalid');
  }

  const primaryVehicleTypeId = dispatchVehicleTypeIds[0] || null;
  const primaryVehicle = primaryVehicleTypeId
    ? await Vehicle.findById(primaryVehicleTypeId).select('icon map_icon image dispatch_type admin_commission_type_from_driver admin_commission_from_driver admin_commission_type_for_owner admin_commission_for_owner').lean()
    : null;
  const resolvedVehicleIconUrl = String(
    vehicleIconUrl || primaryVehicle?.image || primaryVehicle?.map_icon || primaryVehicle?.icon || '',
  ).trim();
  const normalizedTransportType = normalizeRideTransportType(transport_type);
  const resolvedZoneId =
    zone_id && mongoose.Types.ObjectId.isValid(zone_id)
      ? new mongoose.Types.ObjectId(zone_id)
      : null;
  const resolvedServiceLocationId =
    service_location_id && mongoose.Types.ObjectId.isValid(service_location_id)
      ? new mongoose.Types.ObjectId(service_location_id)
      : null;
  const { pricingRule, allowedPaymentMethods } = await getAllowedRidePaymentMethodsForPricing({
    zoneId: resolvedZoneId,
    serviceLocationId: resolvedServiceLocationId,
    transportType: normalizedTransportType,
    vehicleTypeId: primaryVehicleTypeId,
  });
  const normalizedPaymentMethod = normalizeRidePaymentMethod(paymentMethod);
  const resolvedRequestedPaymentMethod = allowedPaymentMethods.includes(normalizedPaymentMethod)
    ? normalizedPaymentMethod
    : (allowedPaymentMethods[0] || 'cash');
  const supportsBidding = ['bidding', 'both'].includes(String(primaryVehicle?.dispatch_type || '').trim().toLowerCase());
  const requestedBookingMode = String(bookingMode || '').trim().toLowerCase();
  const normalizedServiceType = normalizeServiceType(serviceType);

  // The fare is exactly the admin price list for the road distance, worked out
  // here, before anything else (bidding range, promo, subscription) reads it.
  // The app's own number is kept only when the ride cannot be priced at all.
  let bookingPriceHikeMultiplier = 1;
  if (normalizedServiceType === 'ride' && pricingRule) {
    const serverChecked = await resolveServerCheckedFare({
      rule: pricingRule,
      pickupCoords,
      dropCoords,
      stops,
      roundTrip: isRoundTripIntercity(intercity),
      clientFare: safeFare,
      clientDistanceMeters: safeEstimatedDistanceMeters,
      clientDurationMinutes: safeEstimatedDurationMinutes,
    });
    if (serverChecked) {
      safeFare = serverChecked.fare;
      safeEstimatedDistanceMeters = serverChecked.distanceMeters;
      safeEstimatedDurationMinutes = serverChecked.durationMinutes;
      bookingPriceHikeMultiplier = serverChecked.priceHikeMultiplier;
    }
  }

  const bidRideSettings = await getBidRideSettings();
  const fareIncreaseWaitMinutes = toPositiveNumber(
    bidRideSettings.user_fare_increase_wait_minutes,
    2,
  );
  const isOutstationBiddingFlow = normalizedServiceType === 'intercity';
  const pricingNegotiationMode =
    supportsBidding && requestedBookingMode === 'bidding'
      ? isOutstationBiddingFlow
        ? 'driver_bid'
        : 'user_increment_only'
      : 'none';
  const effectiveBookingMode = pricingNegotiationMode === 'driver_bid' ? 'bidding' : 'normal';
  const configuredBidStepAmount = pricingNegotiationMode !== 'none'
    ? normalizeBidStepAmount(
        isOutstationBiddingFlow
          ? bidRideSettings.bidding_amount_increase_or_decrease
          : bidRideSettings.user_bidding_amount_increase_or_decrease,
      )
    : normalizeBidStepAmount(bidStepAmount);
  const effectiveBidStepAmount = configuredBidStepAmount || normalizeBidStepAmount(bidStepAmount);
  const bidRideRange = resolveBidRideRange({
    baseFare: safeFare,
    bidStepAmount: effectiveBidStepAmount,
    settings: bidRideSettings,
  });
  const effectiveUserMaxBidFare = pricingNegotiationMode === 'driver_bid'
    ? clampBidAmountWithinRange({
        amount: userMaxBidFare,
        minFare: bidRideRange.userBidFloorFare,
        maxFare: Math.min(bidRideRange.userBidCeilingFare, bidRideRange.driverBidCeilingFare),
        baseFare: safeFare,
        bidStepAmount: effectiveBidStepAmount,
      })
    : pricingNegotiationMode === 'user_increment_only'
      ? clampBidAmountWithinRange({
          amount: safeFare,
          minFare: bidRideRange.userBidFloorFare,
          maxFare: bidRideRange.userBidCeilingFare,
          baseFare: safeFare,
          bidStepAmount: effectiveBidStepAmount,
        })
      : safeFare;
  const effectiveBidFloorFare = pricingNegotiationMode === 'driver_bid'
    ? bidRideRange.driverBidFloorFare
    : pricingNegotiationMode === 'user_increment_only'
      ? bidRideRange.userBidFloorFare
      : safeFare;
  const effectiveBidCeilingMaxFare = pricingNegotiationMode === 'driver_bid'
    ? Math.min(bidRideRange.userBidCeilingFare, bidRideRange.driverBidCeilingFare)
    : pricingNegotiationMode === 'user_increment_only'
      ? bidRideRange.userBidCeilingFare
      : safeFare;
  const effectiveStartingFare = pricingNegotiationMode === 'user_increment_only'
    ? effectiveUserMaxBidFare
    : safeFare;
  const nextFareIncreaseAt = pricingNegotiationMode === 'user_increment_only'
    ? new Date(Date.now() + fareIncreaseWaitMinutes * 60 * 1000)
    : null;
  const parcelCommissionFallback =
    normalizedServiceType === 'parcel'
      ? {
          admin_commission_type_from_driver: Number(primaryVehicle?.admin_commission_type_from_driver ?? 1),
          admin_commission_from_driver: Number(primaryVehicle?.admin_commission_from_driver ?? 0),
          admin_commission_type_for_owner: Number(primaryVehicle?.admin_commission_type_for_owner ?? 1),
          admin_commission_for_owner: Number(primaryVehicle?.admin_commission_for_owner ?? 0),
        }
      : null;
  const pricingSnapshot = {
    setPriceId: pricingRule?._id || null,
    admin_commission_type_from_driver: Number(pricingRule?.admin_commission_type_from_driver ?? parcelCommissionFallback?.admin_commission_type_from_driver ?? 1),
    admin_commission_from_driver: Number(pricingRule?.admin_commission_from_driver ?? parcelCommissionFallback?.admin_commission_from_driver ?? 0),
    admin_commission_type_for_owner: Number(pricingRule?.admin_commission_type_for_owner ?? parcelCommissionFallback?.admin_commission_type_for_owner ?? 1),
    admin_commission_for_owner: Number(pricingRule?.admin_commission_for_owner ?? parcelCommissionFallback?.admin_commission_for_owner ?? 0),
    waiting_charge: Number(pricingRule?.waiting_charge ?? 0),
    free_waiting_before: Number(pricingRule?.free_waiting_before ?? 0),
    free_waiting_after: Number(pricingRule?.free_waiting_after ?? 0),
    allowed_payment_methods: allowedPaymentMethods,
    resolvedAt: pricingRule ? new Date() : null,
    priceHikeMultiplier: bookingPriceHikeMultiplier,
  };

  const promoCode = typeof promo_code === 'string' ? promo_code.trim() : '';
  const normalizedScheduledAt = normalizeScheduledAt(scheduledAt);
  const applicableSubscription = primaryVehicleTypeId
    ? await resolveApplicableUserSubscription({
        userId,
        vehicleTypeId: primaryVehicleTypeId,
      })
    : null;
  const isSubscriptionCovered = Boolean(applicableSubscription?._id);
  const subscriptionBenefitType = String(applicableSubscription?.benefit_type || '').trim().toLowerCase() === 'unlimited'
    ? 'unlimited'
    : 'limited';
  const subscriptionRideLimit = Math.max(0, Number(applicableSubscription?.ride_limit || 0));
  const subscriptionRidesUsed = Math.max(0, Number(applicableSubscription?.rides_used || 0));
  const subscriptionRidesRemaining = subscriptionBenefitType === 'unlimited'
    ? null
    : Math.max(0, subscriptionRideLimit - subscriptionRidesUsed);
  const effectiveDriverPaymentCollection = isSubscriptionCovered
    ? {
        provider: 'subscription',
        providerId: String(applicableSubscription._id),
        providerOrderId: '',
        providerPaymentId: '',
        providerMode: 'subscription_wallet',
        source: 'user_subscription',
        status: 'paid',
        amount: safeFare,
        currency: 'INR',
        linkUrl: '',
        paidAt: new Date(),
        updatedAt: new Date(),
      }
    : undefined;
  const effectivePaymentMethod = isSubscriptionCovered ? 'online' : resolvedRequestedPaymentMethod;
  const effectiveSubscriptionUsage = isSubscriptionCovered
    ? {
        covered: true,
        subscriptionId: applicableSubscription._id,
        planId: applicableSubscription.planId || null,
        planName: applicableSubscription.name || '',
        vehicleTypeId: applicableSubscription.vehicle_type_id || primaryVehicleTypeId,
        benefitType: subscriptionBenefitType,
        fareCovered: safeFare,
        ridesUsedBefore: subscriptionRidesUsed,
        ridesRemainingBefore: subscriptionRidesRemaining,
      }
    : undefined;

  if (scheduledAt && !normalizedScheduledAt) {
    throw new ApiError(400, 'scheduledAt is invalid');
  }

  if (isSubscriptionCovered && promoCode) {
    throw new ApiError(400, 'Promo codes cannot be combined with subscription rides');
  }

  // New-customer offer: the first few rides on a phone number cost a fixed low
  // price. The driver is still paid the normal fare (settleCompletedRideWallet).
  const newRiderOffer = await resolveNewRiderOffer({
    userId,
    normalFare: safeFare,
    vehicleTypeId: primaryVehicleTypeId ? String(primaryVehicleTypeId) : '',
    serviceType: normalizedServiceType,
    negotiation: pricingNegotiationMode,
    hasPromo: Boolean(promoCode),
    hasSubscription: isSubscriptionCovered,
  });

  if (!promoCode) {
    const ride = await Ride.create({
      userId,
      vehicleTypeId: primaryVehicleTypeId,
      dispatchVehicleTypeIds,
      vehicleIconType: vehicleIconType || '',
      vehicleIconUrl: resolvedVehicleIconUrl,
      serviceType: normalizedServiceType,
      pickupLocation: toPoint(pickupCoords, 'pickup'),
      pickupAddress: normalizeAddress(pickupAddress),
      dropLocation: toPoint(dropCoords, 'drop'),
      dropAddress: normalizeAddress(dropAddress),
      fare: newRiderOffer ? newRiderOffer.price : effectiveStartingFare,
      baseFare: safeFare,
      newRiderOffer: newRiderOffer ? { ...newRiderOffer, applied: true } : undefined,
      bookingMode: effectiveBookingMode,
      pricingNegotiationMode,
      biddingStatus: pricingNegotiationMode === 'driver_bid' ? 'open' : 'none',
      bidStepAmount: effectiveBidStepAmount,
      bidFloorFare: effectiveBidFloorFare,
      userMaxBidFare: effectiveUserMaxBidFare,
      bidCeilingMaxFare: effectiveBidCeilingMaxFare,
      fareIncreaseWaitMinutes: pricingNegotiationMode === 'user_increment_only' ? fareIncreaseWaitMinutes : 0,
      nextFareIncreaseAt,
      estimatedDistanceMeters: safeEstimatedDistanceMeters,
      estimatedDurationMinutes: safeEstimatedDurationMinutes,
      paymentMethod: effectivePaymentMethod,
      driverPaymentCollection: effectiveDriverPaymentCollection,
      subscriptionUsage: effectiveSubscriptionUsage,
      otp: generateRideOtp(),
      service_location_id: resolvedServiceLocationId,
      transport_type: normalizedTransportType,
      pricingSnapshot,
      parcel: normalizeParcelPayload(parcel),
      intercity: normalizeIntercityPayload(intercity),
      scheduledAt: normalizedScheduledAt,
      status: RIDE_STATUS.SEARCHING,
      liveStatus: RIDE_LIVE_STATUS.SEARCHING,
    });

    user.currentRideId = ride._id;
    await user.save();
    await syncDeliveryWithRide(ride);

    return ride;
  }

  // A promo is reserved before the ride exists, and the ride is created with
  // the discount already applied. No transaction: production is a standalone
  // MongoDB, which cannot start one, so a promo booking used to fail every time.
  // reservePromoForRide undoes its own writes if it fails part-way, and
  // release() hands the promo back if anything after it fails.
  const rideId = new mongoose.Types.ObjectId();
  const promoReservation = await reservePromoForRide({
    rideId,
    userId,
    code: promoCode,
    fare: safeFare,
    service_location_id,
    transport_type: transport_type || 'taxi',
  });

  let ride = null;
  try {
    ride = await Ride.create({
      _id: rideId,
      userId,
      vehicleTypeId: primaryVehicleTypeId,
      dispatchVehicleTypeIds,
      vehicleIconType: vehicleIconType || '',
      vehicleIconUrl: resolvedVehicleIconUrl,
      serviceType: normalizedServiceType,
      pickupLocation: toPoint(pickupCoords, 'pickup'),
      pickupAddress: normalizeAddress(pickupAddress),
      dropLocation: toPoint(dropCoords, 'drop'),
      dropAddress: normalizeAddress(dropAddress),
      fare: promoReservation.breakdown.fare_after_discount,
      baseFare: safeFare,
      bookingMode: effectiveBookingMode,
      pricingNegotiationMode,
      biddingStatus: pricingNegotiationMode === 'driver_bid' ? 'open' : 'none',
      bidStepAmount: effectiveBidStepAmount,
      bidFloorFare: effectiveBidFloorFare,
      userMaxBidFare: effectiveUserMaxBidFare,
      bidCeilingMaxFare: effectiveBidCeilingMaxFare,
      fareIncreaseWaitMinutes: pricingNegotiationMode === 'user_increment_only' ? fareIncreaseWaitMinutes : 0,
      nextFareIncreaseAt,
      estimatedDistanceMeters: safeEstimatedDistanceMeters,
      estimatedDurationMinutes: safeEstimatedDurationMinutes,
      paymentMethod: effectivePaymentMethod,
      driverPaymentCollection: effectiveDriverPaymentCollection,
      subscriptionUsage: effectiveSubscriptionUsage,
      otp: generateRideOtp(),
      service_location_id: resolvedServiceLocationId,
      transport_type: normalizedTransportType,
      pricingSnapshot,
      parcel: normalizeParcelPayload(parcel),
      intercity: normalizeIntercityPayload(intercity),
      scheduledAt: normalizedScheduledAt,
      status: RIDE_STATUS.SEARCHING,
      liveStatus: RIDE_LIVE_STATUS.SEARCHING,
      promo: promoReservation.ridePromo,
    });

    user.currentRideId = ride._id;
    await user.save();
  } catch (error) {
    if (ride) {
      await Ride.deleteOne({ _id: ride._id }).catch(() => null);
    }
    await promoReservation.release().catch(() => null);
    throw error;
  }

  await syncDeliveryWithRide(ride);
  return ride;
};

/// Where the socket relay parks the driver's true latest position.
///
/// Mongo only receives a fix once the persist throttle allows it (12 m moved,
/// or 4 s elapsed), so a REST read straight off the document can be several
/// seconds behind the live feed.
export const driverLocationCacheKey = (rideId) => `ride:driverloc:${String(rideId)}`;

/// Matches the client's own live-fix TTL: past this the driver app has most
/// likely stopped sending and the persisted position is the honest answer.
export const DRIVER_LOCATION_CACHE_TTL_MS = 30_000;

/// Overlays the cached fix when it is newer than the persisted one.
///
/// In memory only - nothing is saved here. Best-effort throughout: if the
/// cache is unreachable the persisted position is still perfectly usable, just
/// a little older.
const applyCachedDriverLocation = async (ride) => {
  try {
    const cached = await readCachedValue(driverLocationCacheKey(ride._id));
    if (!cached || !Array.isArray(cached.coordinates) || cached.coordinates.length < 2) {
      return;
    }

    const cachedAt = Date.parse(cached.updatedAt || '');
    if (!Number.isFinite(cachedAt)) return;

    const persistedAt = Date.parse(ride.lastDriverLocation?.updatedAt || '') || 0;
    if (cachedAt <= persistedAt) return;

    ride.lastDriverLocation = {
      type: 'Point',
      coordinates: cached.coordinates,
      heading: cached.heading ?? null,
      speed: cached.speed ?? null,
      updatedAt: new Date(cachedAt),
    };
  } catch {
    // Ignored on purpose - see the note above.
  }
};

export const getRideDetails = async (rideId) => {
  const ride = await Ride.findById(rideId)
    .populate('deliveryId')
    .populate('userId', 'name phone')
    .populate('driverId', 'name phone profileImage vehicleType vehicleIconType vehicleNumber vehicleColor vehicleMake vehicleModel vehicleImage rating');

  if (!ride) {
    throw new ApiError(404, 'Ride not found');
  }

  await applyCachedDriverLocation(ride);

  return ride;
};

export const getRideRoom = (rideId) => `ride_${rideId}`;

const activeRideStatuses = [RIDE_STATUS.SEARCHING, RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING];

const populateRideRealtime = async (rideId) =>
  Ride.findById(rideId)
    .populate('deliveryId')
    .populate('userId', 'name phone')
    .populate('driverId', 'name phone profileImage vehicleType vehicleIconType vehicleNumber vehicleColor vehicleMake vehicleModel vehicleImage rating');

export const serializeRideRealtime = (ride) => ({
  rideId: String(ride._id),
  room: getRideRoom(ride._id),
  deliveryId: ride.deliveryId?._id ? String(ride.deliveryId._id) : ride.deliveryId ? String(ride.deliveryId) : null,
  type: ride.serviceType || 'ride',
  serviceType: ride.serviceType || 'ride',
  status: ride.status,
  liveStatus: ride.liveStatus,
  fare: ride.fare,
  baseFare: Number(ride.baseFare || ride.fare || 0),
  // Rider pays `price` (already in `fare`); the driver is paid as for `normalFare`.
  newRiderOffer: ride.newRiderOffer?.applied
    ? {
        price: Number(ride.newRiderOffer.price || 0),
        normalFare: Number(ride.newRiderOffer.normalFare || 0),
        rideNumber: Number(ride.newRiderOffer.rideNumber || 0),
        ridesPerCustomer: Number(ride.newRiderOffer.ridesPerCustomer || 0),
      }
    : null,
  bookingMode: ride.bookingMode || 'normal',
  pricingNegotiationMode: ride.pricingNegotiationMode || 'none',
  biddingStatus: ride.biddingStatus || 'none',
  bidStepAmount: Number(ride.bidStepAmount || DEFAULT_BID_STEP_AMOUNT),
  bidFloorFare: Number(ride.bidFloorFare ?? ride.baseFare ?? ride.fare ?? 0),
  userMaxBidFare: Number(ride.userMaxBidFare || ride.fare || 0),
  bidCeilingMaxFare: Number(ride.bidCeilingMaxFare || ride.userMaxBidFare || ride.fare || 0),
  fareIncreaseWaitMinutes: Number(ride.fareIncreaseWaitMinutes || 0),
  nextFareIncreaseAt: ride.nextFareIncreaseAt || null,
  acceptedBidId: ride.acceptedBidId ? String(ride.acceptedBidId) : null,
  estimatedDistanceMeters: ride.estimatedDistanceMeters || 0,
  estimatedDurationMinutes: ride.estimatedDurationMinutes || 0,
  paymentMethod: ride.paymentMethod,
  subscriptionUsage: ride.subscriptionUsage?.covered
    ? {
        covered: true,
        subscriptionId: ride.subscriptionUsage.subscriptionId ? String(ride.subscriptionUsage.subscriptionId) : '',
        planId: ride.subscriptionUsage.planId ? String(ride.subscriptionUsage.planId) : '',
        planName: ride.subscriptionUsage.planName || '',
        vehicleTypeId: ride.subscriptionUsage.vehicleTypeId ? String(ride.subscriptionUsage.vehicleTypeId) : '',
        benefitType: ride.subscriptionUsage.benefitType || '',
        fareCovered: Number(ride.subscriptionUsage.fareCovered || 0),
        ridesUsedBefore: Number(ride.subscriptionUsage.ridesUsedBefore || 0),
        ridesRemainingBefore: ride.subscriptionUsage.ridesRemainingBefore === null
          ? null
          : Number(ride.subscriptionUsage.ridesRemainingBefore || 0),
        ridesUsedAfter: ride.subscriptionUsage.ridesUsedAfter === null
          ? null
          : Number(ride.subscriptionUsage.ridesUsedAfter || 0),
        ridesRemainingAfter: ride.subscriptionUsage.ridesRemainingAfter === null
          ? null
          : Number(ride.subscriptionUsage.ridesRemainingAfter || 0),
      }
    : null,
  driverPaymentCollection: ride.driverPaymentCollection
    ? {
        provider: ride.driverPaymentCollection.provider || '',
        providerId: ride.driverPaymentCollection.providerId || '',
        providerOrderId: ride.driverPaymentCollection.providerOrderId || '',
        providerPaymentId: ride.driverPaymentCollection.providerPaymentId || '',
        providerMode: ride.driverPaymentCollection.providerMode || '',
        source: ride.driverPaymentCollection.source || '',
        status: ride.driverPaymentCollection.status || 'pending',
        amount: Number(ride.driverPaymentCollection.amount || 0),
        currency: ride.driverPaymentCollection.currency || 'INR',
        linkUrl: ride.driverPaymentCollection.linkUrl || '',
        paidAt: ride.driverPaymentCollection.paidAt || null,
        updatedAt: ride.driverPaymentCollection.updatedAt || null,
      }
    : null,
  otp: ride.otp || '',
  parcel: ride.deliveryId?.parcel || ride.parcel || null,
  intercity: ride.intercity || null,
  commissionAmount: ride.commissionAmount,
  driverEarnings: ride.driverEarnings,
  companyIncentive: ride.companyIncentive || 0,
  promo: ride.promo?.code ? ride.promo : null,
  pricingSnapshot: ride.pricingSnapshot
    ? {
        setPriceId: ride.pricingSnapshot.setPriceId || null,
        admin_commission_type_from_driver: Number(ride.pricingSnapshot.admin_commission_type_from_driver ?? 1),
        admin_commission_from_driver: Number(ride.pricingSnapshot.admin_commission_from_driver ?? 0),
        admin_commission_type_for_owner: Number(ride.pricingSnapshot.admin_commission_type_for_owner ?? 1),
        admin_commission_for_owner: Number(ride.pricingSnapshot.admin_commission_for_owner ?? 0),
        waiting_charge: Number(ride.pricingSnapshot.waiting_charge ?? 0),
        free_waiting_before: Number(ride.pricingSnapshot.free_waiting_before ?? 0),
        free_waiting_after: Number(ride.pricingSnapshot.free_waiting_after ?? 0),
        allowed_payment_methods: normalizeAllowedRidePaymentMethods(ride.pricingSnapshot.allowed_payment_methods),
        resolvedAt: ride.pricingSnapshot.resolvedAt || null,
      }
    : null,
  vehicleIconType: ride.vehicleIconType || '',
  vehicleIconUrl: ride.vehicleIconUrl || '',
  pickupLocation: ride.pickupLocation,
  pickupAddress: ride.pickupAddress || '',
  dropLocation: ride.dropLocation,
  dropAddress: ride.dropAddress || '',
  scheduledAt: ride.scheduledAt || null,
  acceptedAt: ride.acceptedAt,
  arrivedAt: ride.arrivedAt,
  startedAt: ride.startedAt,
  completedAt: ride.completedAt,
  feedback: ride.feedback || null,
  lastDriverLocation: ride.lastDriverLocation?.coordinates?.length
    ? {
        type: ride.lastDriverLocation.type,
        coordinates: ride.lastDriverLocation.coordinates,
        heading: ride.lastDriverLocation.heading,
        speed: ride.lastDriverLocation.speed,
        updatedAt: ride.lastDriverLocation.updatedAt,
      }
    : null,
  user: ride.userId,
  driver: ride.driverId,
  messages: (ride.messages || []).slice(-30).map((message) => ({
    id: String(message._id),
    senderRole: message.senderRole,
    senderId: String(message.senderId),
    message: message.message,
    sentAt: message.sentAt,
  })),
});

export const ensureRideParticipantAccess = async ({ rideId, role, entityId }) => {
  const ride = await Ride.findById(rideId).select('userId driverId status liveStatus');

  if (!ride) {
    throw new ApiError(404, 'Ride not found');
  }

  const actorId = String(entityId);
  const isUser = role === 'user' && String(ride.userId) === actorId;
  const isDriver = role === 'driver' && ride.driverId && String(ride.driverId) === actorId;

  if (!isUser && !isDriver) {
    throw new ApiError(403, 'You are not allowed to access this ride room');
  }

  return ride;
};

export const getActiveRideForIdentity = async ({ role, entityId }) => {
  if (role === 'user') {
    const user = await User.findById(entityId).select('currentRideId');

    if (!user?.currentRideId) {
      return null;
    }

    return populateRideRealtime(user.currentRideId);
  }

  if (role === 'driver') {
    const rides = await Ride.find({
      driverId: entityId,
      status: { $in: activeRideStatuses },
    })
      .sort({ updatedAt: -1 })
      .populate('userId', 'name phone')
      .populate('driverId', 'name phone profileImage vehicleType vehicleIconType vehicleNumber vehicleColor vehicleMake vehicleModel vehicleImage rating');

    return rides.find((ride) => !isRideScheduledForFuture(ride)) || null;
  }

  return null;
};

export const listRideHistoryForIdentity = async ({ role, entityId, limit = 50, page = 1, category = 'all' }) => {
  if (!['user', 'driver'].includes(role)) {
    throw new ApiError(403, 'Only riders and drivers can access ride history');
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const safePage = Math.max(Number(page) || 1, 1);
  const query = role === 'driver' ? { driverId: entityId } : { userId: entityId };
  const normalizedCategory = String(category || 'all').trim().toLowerCase();

  if (normalizedCategory === 'rides') {
    query.serviceType = 'ride';
    query.scheduledAt = null;
  } else if (normalizedCategory === 'parcels') {
    query.serviceType = 'parcel';
    query.scheduledAt = null;
    query['parcel.isOutstation'] = { $ne: true };
    query['parcel.deliveryScope'] = { $ne: 'outstation' };
  } else if (normalizedCategory === 'outstation') {
    query.scheduledAt = null;
    query.$or = [
      { serviceType: 'intercity' },
      {
        serviceType: 'parcel',
        $or: [
          { 'parcel.isOutstation': true },
          { 'parcel.deliveryScope': 'outstation' },
        ],
      },
    ];
  } else if (normalizedCategory === 'scheduled') {
    query.scheduledAt = { $ne: null };
  }

  const counterpartPath = role === 'driver' ? 'userId' : 'driverId';
  const counterpartSelect =
    role === 'driver'
      ? 'name phone profileImage'
      : 'name phone profileImage vehicleType vehicleIconType vehicleNumber vehicleColor vehicleMake vehicleModel vehicleImage rating';

  const ridesQuery = Ride.find(query)
    .select([
      '_id',
      'deliveryId',
      'serviceType',
      'status',
      'liveStatus',
      'fare',
      'baseFare',
      'bookingMode',
      'biddingStatus',
      'bidStepAmount',
      'userMaxBidFare',
      'acceptedBidId',
      'estimatedDistanceMeters',
      'estimatedDurationMinutes',
      'paymentMethod',
      'otp',
      'parcel',
      'intercity',
      'pricingSnapshot',
      'commissionAmount',
      'driverEarnings',
      'companyIncentive',
      'vehicleIconType',
      'vehicleIconUrl',
      'pickupLocation',
      'pickupAddress',
      'dropLocation',
      'dropAddress',
      'scheduledAt',
      'acceptedAt',
      'arrivedAt',
      'startedAt',
      'completedAt',
      'feedback',
      'createdAt',
      'updatedAt',
      'userId',
      'driverId',
    ].join(' '))
    .sort({ createdAt: -1 })
    .skip((safePage - 1) * safeLimit)
    .limit(safeLimit)
    .populate(counterpartPath, counterpartSelect)
    .lean();

  if (role === 'user') {
    ridesQuery.populate('deliveryId', 'parcel');
  }

  const [rides, total] = await Promise.all([
    ridesQuery,
    Ride.countDocuments(query),
  ]);

  return {
    results: rides.map((ride) => ({
    rideId: String(ride._id),
    deliveryId: ride.deliveryId?._id ? String(ride.deliveryId._id) : ride.deliveryId ? String(ride.deliveryId) : null,
    type: ride.serviceType || 'ride',
    serviceType: ride.serviceType || 'ride',
    status: ride.status,
    liveStatus: ride.liveStatus,
    fare: ride.fare,
    baseFare: Number(ride.baseFare || ride.fare || 0),
    bookingMode: ride.bookingMode || 'normal',
    biddingStatus: ride.biddingStatus || 'none',
    bidStepAmount: Number(ride.bidStepAmount || DEFAULT_BID_STEP_AMOUNT),
    bidFloorFare: Number(ride.bidFloorFare ?? ride.baseFare ?? ride.fare ?? 0),
    userMaxBidFare: Number(ride.userMaxBidFare || ride.fare || 0),
    bidCeilingMaxFare: Number(ride.bidCeilingMaxFare || ride.userMaxBidFare || ride.fare || 0),
    acceptedBidId: ride.acceptedBidId ? String(ride.acceptedBidId) : null,
    estimatedDistanceMeters: ride.estimatedDistanceMeters || 0,
    estimatedDurationMinutes: ride.estimatedDurationMinutes || 0,
    paymentMethod: ride.paymentMethod,
    otp: ride.otp || '',
    parcel: ride.deliveryId?.parcel || ride.parcel || null,
    intercity: ride.intercity || null,
    pricingSnapshot: ride.pricingSnapshot || null,
    commissionAmount: ride.commissionAmount,
    driverEarnings: ride.driverEarnings,
  companyIncentive: ride.companyIncentive || 0,
    vehicleIconType: ride.vehicleIconType,
    // Keep history responses light; giant data URLs can stall the activity screen.
    vehicleIconUrl: String(ride.vehicleIconUrl || '').startsWith('data:') ? '' : (ride.vehicleIconUrl || ''),
    pickupLocation: ride.pickupLocation,
    pickupAddress: ride.pickupAddress || '',
    dropLocation: ride.dropLocation,
    dropAddress: ride.dropAddress || '',
    scheduledAt: ride.scheduledAt || null,
    acceptedAt: ride.acceptedAt,
    arrivedAt: ride.arrivedAt,
    startedAt: ride.startedAt,
    completedAt: ride.completedAt,
    feedback: ride.feedback || null,
    createdAt: ride.createdAt,
    updatedAt: ride.updatedAt,
    user: role === 'driver' ? (ride.userId || null) : null,
    driver: role === 'user' ? (ride.driverId || null) : null,
    })),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      hasNextPage: safePage * safeLimit < total,
      hasPrevPage: safePage > 1,
    },
  };
};

export const acceptRideAssignment = async ({ rideId, driverId }) => {
  // Written without a transaction on purpose.
  //
  // This deployment runs a standalone mongod, which rejects transactions
  // outright ("Transaction numbers are only allowed on a replica set member or
  // mongos") — so the previous version could never accept a ride here at all.
  //
  // The atomicity that actually matters is narrow: exactly one driver may win a
  // ride, and one driver may hold only one ride. Both are single-document
  // conditions, and a conditional findOneAndUpdate is atomic on a single
  // document without any transaction. The validations below are ordinary reads
  // because re-reading them inside a transaction bought nothing the two claims
  // below do not already guarantee.
  const ride = await Ride.findOne({
    _id: rideId,
    status: RIDE_STATUS.SEARCHING,
    driverId: null,
  });

  if (!ride) {
    throw new ApiError(409, 'Ride is no longer available for acceptance');
  }

  if (ride.bookingMode === 'bidding') {
    throw new ApiError(409, 'Bidding rides must be won through bid acceptance');
  }

  const driverVehicleFilter = await buildDriverVehicleAcceptFilter(ride);
  const driverFilter = {
    _id: driverId,
    isOnline: true,
    isOnRide: false,
    // Matching only offers rides to approved drivers; accepting must agree. The
    // wallet is checked just below against the live minimum, not the stored
    // flag, which can be out of date.
    approve: true,
    deletedAt: null,
    ...driverVehicleFilter,
  };

  const driver = await Driver.findOne(driverFilter);

  if (!driver) {
    throw new ApiError(409, 'Driver is unavailable to accept this ride');
  }

  await assertNotSelfBooking(ride, driver);

  const blockedDriverIds = await getDriverIdsBlockedByUpcomingScheduledRides([driverId]);
  if (blockedDriverIds.has(String(driverId))) {
    throw new ApiError(409, 'Driver is blocked from new rides within 30 minutes of a scheduled trip');
  }

  const conflictingScheduledRide = await findDriverConflictingScheduledRide({
    driverId,
    ride,
    excludeRideId: ride._id,
  });
  if (conflictingScheduledRide) {
    throw new ApiError(409, 'Driver already has another scheduled trip in a similar time range');
  }

  // Fleet drivers are paid through their owner, as at go-online and in matching.
  if (!driver.owner_id) {
    await ensureDriverWalletCanAcceptRide(driver);
  }

  // Dispatch picks drivers on the last position their phone sent, which can be
  // hours old; the offer wakes the phone and it sends the real one just before
  // the driver taps accept. A driver who turns out to be far away is refused
  // here, and the caller passes the ride on, instead of the rider waiting for
  // someone 45 km off. A trip booked for later is exempt: there is time to
  // get there.
  if (!isRideScheduledForFuture(ride)) {
    const dispatchConfig = await resolveTransportDispatchConfig().catch(() => null);
    const radiusMeters = dispatchConfig
      ? Math.max(1000, Number(dispatchConfig.baseDistanceMeters || dispatchConfig.maxDistanceMeters) || 0)
      : null;
    const check = await assessAcceptDistance({ ride, driver, radiusMeters }).catch(() => null);
    if (check?.tooFar) {
      console.log(
        `[dispatch] ride ${String(ride._id)}: refused accept from driver ${String(driverId)},`
          + ` ${check.distanceMeters}m (${check.source}) from pickup, limit ${check.limitMeters}m`,
      );
      const km = (check.distanceMeters / 1000).toFixed(1);
      throw new ApiError(
        409,
        `You are ${km} km from this pickup, too far to take this ride. It has been passed to a nearer driver.`,
        { code: 'DRIVER_TOO_FAR', distanceMeters: check.distanceMeters, limitMeters: check.limitMeters },
      );
    }
  }

  // A trip booked for later does not occupy the driver now — they keep taking
  // rides until it is due.
  const occupyDriver = !isRideScheduledForFuture(ride);

  // Claim the driver first. The filter still requires isOnRide:false, so two
  // rides landing on the same driver at once cannot both succeed.
  const claimedDriver = await Driver.findOneAndUpdate(
    driverFilter,
    { $set: { isOnRide: occupyDriver } },
    { new: true },
  );

  if (!claimedDriver) {
    throw new ApiError(409, 'Driver is unavailable to accept this ride');
  }

  // Then claim the ride. Same idea: the filter pins it to an unassigned,
  // still-searching ride, so the second driver to arrive gets no document back.
  const acceptedRide = await Ride.findOneAndUpdate(
    { _id: rideId, status: RIDE_STATUS.SEARCHING, driverId: null },
    {
      $set: {
        driverId: claimedDriver._id,
        status: RIDE_STATUS.ACCEPTED,
        liveStatus: RIDE_LIVE_STATUS.ACCEPTED,
        acceptedAt: new Date(),
      },
    },
    { new: true },
  );

  if (!acceptedRide) {
    // Someone else won the race between the two claims. Release this driver so
    // they keep receiving offers instead of being stuck marked as on a trip.
    if (occupyDriver) {
      await Driver.updateOne(
        { _id: claimedDriver._id, isOnRide: true },
        { $set: { isOnRide: false } },
      ).catch(() => null);
    }
    throw new ApiError(409, 'Ride is no longer available for acceptance');
  }

  await syncDeliveryWithRide(acceptedRide);

  // Must never stop the driver getting the ride. Without a promise the ride is
  // simply judged by the rules when it completes.
  await promiseRideIncentive(acceptedRide, claimedDriver._id).catch((error) => {
    console.error('[ride-incentive] could not record promise for ride', String(acceptedRide._id), error);
  });

  return acceptedRide;
};

const rideStatusConfig = {
  [RIDE_LIVE_STATUS.ACCEPTED]: {
    persistedStatus: RIDE_STATUS.ACCEPTED,
    allowedCurrent: [RIDE_LIVE_STATUS.ACCEPTED, RIDE_LIVE_STATUS.ARRIVING],
  },
  [RIDE_LIVE_STATUS.ARRIVING]: {
    persistedStatus: RIDE_STATUS.ACCEPTED,
    allowedCurrent: [RIDE_LIVE_STATUS.ACCEPTED, RIDE_LIVE_STATUS.ARRIVING],
  },
  [RIDE_LIVE_STATUS.STARTED]: {
    persistedStatus: RIDE_STATUS.ONGOING,
    allowedCurrent: [RIDE_LIVE_STATUS.ACCEPTED, RIDE_LIVE_STATUS.ARRIVING, RIDE_LIVE_STATUS.STARTED],
  },
  [RIDE_LIVE_STATUS.ARRIVED]: {
    persistedStatus: RIDE_STATUS.ONGOING,
    allowedCurrent: [RIDE_LIVE_STATUS.STARTED, RIDE_LIVE_STATUS.ARRIVED],
  },
  [RIDE_LIVE_STATUS.COMPLETED]: {
    persistedStatus: RIDE_STATUS.COMPLETED,
    // Used to also allow ACCEPTED and ARRIVING, so a driver could book himself
    // from a second phone, accept, and "complete" without ever starting the
    // trip — collecting the per-ride incentive while sitting at home.
    allowedCurrent: [RIDE_LIVE_STATUS.STARTED, RIDE_LIVE_STATUS.ARRIVED],
  },
};

// A ride can only be closed out near its drop point (the Rapido rule). The
// driver app already checks ~100 m on screen; the server allows more slack for
// GPS drift. Set RIDE_DROP_COMPLETION_RADIUS_METERS=0 to switch the check off.
const DROP_COMPLETION_RADIUS_METERS = (() => {
  const configured = Number(process.env.RIDE_DROP_COMPLETION_RADIUS_METERS);
  return process.env.RIDE_DROP_COMPLETION_RADIUS_METERS !== undefined && Number.isFinite(configured) && configured >= 0
    ? configured
    : 250;
})();
// A location older than this says nothing about where the driver is now.
const DROP_LOCATION_MAX_AGE_MS = 2 * 60 * 1000;

/** The driver's current position: the one sent with the request, else a recent live fix. */
const currentDriverCoordinates = (ride, reportedCoordinates) => {
  if (reportedCoordinates) {
    try {
      return normalizePoint(reportedCoordinates, 'coordinates');
    } catch {
      // Fall back to the live fix below.
    }
  }
  const last = ride.lastDriverLocation;
  const lastAt = last?.updatedAt ? new Date(last.updatedAt).getTime() : 0;
  if (Array.isArray(last?.coordinates) && last.coordinates.length === 2 && Date.now() - lastAt <= DROP_LOCATION_MAX_AGE_MS) {
    return [...last.coordinates];
  }
  return null;
};

/** Metres from the drop point, or null when it cannot be told. */
const distanceFromDrop = (ride, reportedCoordinates) => {
  const drop = ride.dropLocation?.coordinates;
  const here = currentDriverCoordinates(ride, reportedCoordinates);
  if (!here || !Array.isArray(drop) || drop.length !== 2) return null;
  const distance = haversineMeters(here, [...drop]);
  return Number.isFinite(distance) ? Math.round(distance) : null;
};

const assertDriverNearDrop = (ride, reportedCoordinates) => {
  if (DROP_COMPLETION_RADIUS_METERS <= 0) return;
  // Website bookings carry a placeholder point (the form has no map), so their
  // drop coordinates cannot be checked against.
  if (ride.bookingSource === 'website') return;

  const drop = ride.dropLocation?.coordinates;
  if (!Array.isArray(drop) || drop.length !== 2) return;

  if (!currentDriverCoordinates(ride, reportedCoordinates)) {
    throw new ApiError(
      409,
      'Your live location is not reaching us. Turn on GPS and try again at the drop point.',
      { code: 'LOCATION_UNAVAILABLE', canEndEarly: true },
    );
  }

  const distance = distanceFromDrop(ride, reportedCoordinates);
  if (distance === null) return;
  if (distance > DROP_COMPLETION_RADIUS_METERS) {
    // A rider getting off early is normal: the app can then end the trip
    // early (endEarly), which completes it without the ride incentive.
    throw new ApiError(
      409,
      `You are ${distance} m from the drop point. Reach the drop location, or end the trip early if the rider got off.`,
      { code: 'AWAY_FROM_DROP', distanceMeters: distance, canEndEarly: true },
    );
  }
};

export const updateRideLifecycle = async ({
  rideId,
  driverId,
  nextStatus,
  paymentMethod,
  otp,
  coordinates = null,
  mockLocation = false,
  // The rider got off before the drop point. Skips the drop-point check; the
  // trip completes normally but earns no incentive. Only for completing.
  endEarly = false,
  // Who ended it early, when an admin closes the ride ('admin:<id>').
  endedEarlyBy = 'driver',
}) => {
  const config = rideStatusConfig[nextStatus];

  if (!config) {
    throw new ApiError(400, 'Unsupported ride status');
  }

  const ride = await Ride.findOne({ _id: rideId, driverId });

  if (!ride) {
    throw new ApiError(404, 'Assigned ride not found');
  }

  // The driver app reports when Android says its GPS fix is fake. Recorded
  // straight away, so it sticks even if this request is then refused.
  if (mockLocation === true && !ride.mockLocationSeenAt) {
    ride.mockLocationSeenAt = new Date();
    await Ride.updateOne({ _id: ride._id, mockLocationSeenAt: null }, { $set: { mockLocationSeenAt: ride.mockLocationSeenAt } });
    console.warn(`[fake-gps] driver ${String(driverId)} reported a mock location on ride ${String(ride._id)} (${nextStatus})`);
  }

  if (!config.allowedCurrent.includes(ride.liveStatus)) {
    throw new ApiError(409, `Ride cannot move from ${ride.liveStatus} to ${nextStatus}`);
  }

  // "Arrived at destination" and "complete" both need the driver at the drop,
  // unless the trip is being ended early because the rider got off.
  if (endEarly === true && nextStatus === RIDE_LIVE_STATUS.COMPLETED) {
    ride.endedEarlyAt = new Date();
    ride.endedEarlyBy = String(endedEarlyBy || 'driver');
    ride.endedEarlyDistanceMeters = distanceFromDrop(ride, coordinates);
  } else if (nextStatus === RIDE_LIVE_STATUS.ARRIVED || nextStatus === RIDE_LIVE_STATUS.COMPLETED) {
    assertDriverNearDrop(ride, coordinates);
  }

  // The trip may only start with the PIN shown in the rider's app. Before this
  // check the driver app's PIN field was decorative: any 4 digits started it.
  if (nextStatus === RIDE_LIVE_STATUS.STARTED) {
    const expectedOtp = String(ride.otp || '').trim();
    const givenOtp = String(otp ?? '').trim();
    if (expectedOtp && givenOtp !== expectedOtp) {
      throw new ApiError(400, givenOtp ? 'Incorrect PIN. Ask the rider for the PIN shown in their app.' : 'Ride PIN is required to start the trip');
    }
  }

  ride.liveStatus = nextStatus;
  ride.status = config.persistedStatus;

  if (nextStatus === RIDE_LIVE_STATUS.ACCEPTED) {
    ride.arrivedAt = null;
  }

  if (nextStatus === RIDE_LIVE_STATUS.ARRIVING && !ride.arrivedAt) {
    ride.arrivedAt = new Date();

    // How far from the pickup the driver was when they tapped "arrived", from
    // their live location if it is recent. Waiting is only charged for an
    // arrival at the pickup, not for a tap made on the way.
    const fix = ride.lastDriverLocation;
    const fixAgeMs = fix?.updatedAt ? Date.now() - new Date(fix.updatedAt).getTime() : Infinity;
    const arrivalDistance = fixAgeMs <= 3 * 60 * 1000
      ? haversineMeters(fix?.coordinates || [], ride.pickupLocation?.coordinates || [])
      : null;
    ride.arrivalDistanceMeters = arrivalDistance === null ? null : Math.round(arrivalDistance);
  }

  if (nextStatus === RIDE_LIVE_STATUS.STARTED && !ride.startedAt) {
    ride.startedAt = new Date();
  }

  // A scheduled trip is accepted without occupying the driver; once it starts
  // they are busy, or they'd keep getting offers mid-trip.
  if (nextStatus === RIDE_LIVE_STATUS.STARTED) {
    await Driver.updateOne({ _id: ride.driverId }, { $set: { isOnRide: true } });
  }

  if (paymentMethod !== undefined && paymentMethod !== null && String(paymentMethod).trim()) {
    ride.paymentMethod = normalizeRidePaymentMethod(paymentMethod);
  }

  if (nextStatus === RIDE_LIVE_STATUS.COMPLETED) {
    ride.completedAt = new Date();

    // A trip that ran well beyond its booked distance is billed for the distance
    // driven, before the wallet, commission and invoice read the fare. Best
    // effort: a problem here must never stop a ride completing.
    try {
      const rule = ride.pricingSnapshot?.setPriceId
        ? await SetPrice.findById(ride.pricingSnapshot.setPriceId).lean()
        : null;
      // On a new-customer offer ride the rider's price is fixed; a long trip
      // raises the normal fare the driver is paid on instead.
      const offer = ride.newRiderOffer?.applied ? ride.newRiderOffer : null;
      const correction = correctCompletedTripFare({
        ride: offer ? { ...ride.toObject(), fare: offer.normalFare } : ride,
        rule,
      });
      if (correction && offer) {
        ride.fareAdjustment = {
          originalFare: offer.normalFare,
          bookedDistanceMeters: ride.estimatedDistanceMeters,
          trackedDistanceMeters: ride.tripDistanceMeters,
          billedDistanceMeters: correction.billedDistanceMeters,
          reason: 'trip_longer_than_booked',
          adjustedAt: new Date(),
        };
        ride.newRiderOffer.normalFare = correction.fare;
      } else if (correction) {
        ride.fareAdjustment = {
          originalFare: ride.fare,
          bookedDistanceMeters: ride.estimatedDistanceMeters,
          trackedDistanceMeters: ride.tripDistanceMeters,
          billedDistanceMeters: correction.billedDistanceMeters,
          reason: 'trip_longer_than_booked',
          adjustedAt: new Date(),
        };
        console.info('[fare-guard] trip fare raised', {
          rideId: String(ride._id),
          from: ride.fare,
          to: correction.fare,
          bookedMeters: ride.estimatedDistanceMeters,
          trackedMeters: ride.tripDistanceMeters,
        });
        ride.fare = correction.fare;
      }

      // Waiting at pickup, from the admin price row, paid with the fare so it
      // reaches the driver through the normal wallet settlement.
      const waiting = computeWaitingCharge({ ride, rule });
      if (waiting) {
        ride.waitingCharge = { ...waiting, chargedAt: new Date() };
        console.info('[fare-guard] waiting charge added', {
          rideId: String(ride._id),
          fare: ride.fare,
          waiting: waiting.amount,
          billableMinutes: waiting.billableMinutes,
        });
        ride.fare = Math.round((Number(ride.fare) + waiting.amount) * 100) / 100;
      }
    } catch (error) {
      console.warn('[fare-guard] trip repricing skipped:', error?.message || error);
    }
  }

  await ride.save();
  await syncDeliveryWithRide(ride);

  let walletUpdate = null;

  if (nextStatus === RIDE_LIVE_STATUS.COMPLETED) {
    await Promise.all([
      User.findByIdAndUpdate(ride.userId, { currentRideId: null }),
      Driver.findByIdAndUpdate(driverId, { isOnRide: false }),
    ]);

    walletUpdate = await settleCompletedRideWallet({ rideId: ride._id });
    // A problem here must never stop a ride completing. The sweep retries a ride
    // that was never attempted, and a failed one is shown to admins.
    const companyIncentive = await payRideIncentive(ride._id).catch((error) => {
      console.error('[ride-incentive] could not pay ride', String(ride._id), error);
      return 0;
    });
    await consumeUserSubscriptionRide({ ride });
    const settledRide = await Ride.findById(ride._id).select('completedAt driverEarnings estimatedDistanceMeters');

    await incrementDriverTodaySummaryForCompletedRide({
      driverId,
      completedAt: settledRide?.completedAt || ride.completedAt,
      driverEarnings: Number(settledRide?.driverEarnings || 0) + companyIncentive,
      distanceMeters: settledRide?.estimatedDistanceMeters,
    });

    await processCompletedRideReferralReward(ride);
    await processCompletedDriverReferralReward(ride);

    // Deliberately not awaited: the driver's "complete ride" tap should not wait
    // on an SMTP round trip, and a mail failure must not fail the completion.
    // sendRideInvoiceEmail resolves with {sent:false, reason} rather than throwing.
    sendRideInvoiceEmail({ rideId: ride._id }).then((result) => {
      if (!result.sent && result.reason !== 'no-customer-email') {
        console.warn('[invoice] not sent for ride', String(ride._id), '-', result.reason);
      }
    });
  }

  const populatedRide = await populateRideRealtime(ride._id);
  populatedRide.$locals.walletUpdate = walletUpdate;

  /// Push the status change to both phones.
  ///
  /// Every transition funnels through here (REST `updateRideStatus` and the
  /// socket handler both call this), so one call covers both paths. Not
  /// awaited, for the same reason the invoice mail above is not: the driver
  /// tapping "arrived" should not wait on FCM, and a push failure must never
  /// undo a transition that is already saved.
  notifyRideLifecycle(populatedRide, nextStatus).catch((error) => {
    console.error('[push] ride lifecycle notification failed', nextStatus, error);
  });

  return populatedRide;
};

export const appendRideMessage = async ({ rideId, role, senderId, message }) => {
  const trimmedMessage = String(message || '').trim();

  if (!trimmedMessage) {
    throw new ApiError(400, 'Message is required');
  }

  if (!['user', 'driver'].includes(role)) {
    throw new ApiError(403, 'Only rider and driver can send ride messages');
  }

  await ensureRideParticipantAccess({ rideId, role, entityId: senderId });

  const ride = await Ride.findById(rideId);

  if (!ride) {
    throw new ApiError(404, 'Ride not found');
  }

  ride.messages.push({
    senderRole: role,
    senderId,
    message: trimmedMessage,
  });

  if (ride.messages.length > 200) {
    ride.messages = ride.messages.slice(-200);
  }

  await ride.save();

  const latestMessage = ride.messages[ride.messages.length - 1];

  return {
    id: String(latestMessage._id),
    rideId: String(ride._id),
    senderRole: latestMessage.senderRole,
    senderId: String(latestMessage.senderId),
    message: latestMessage.message,
    sentAt: latestMessage.sentAt,
  };
};

export const updateRideDriverLocation = async ({ rideId, driverId, coordinates, heading = null, speed = null }) => {
  const normalizedCoords = normalizePoint(coordinates, 'coordinates');
  const nextDriverLocation = {
    type: 'Point',
    coordinates: normalizedCoords,
    heading: Number.isFinite(Number(heading)) ? Number(heading) : null,
    speed: Number.isFinite(Number(speed)) ? Number(speed) : null,
    updatedAt: new Date(),
  };
  // 'before' so the previous fix comes back from the same atomic write: the
  // step between the two feeds the trip odometer without a second read.
  const previous = await Ride.findOneAndUpdate(
    { _id: rideId, driverId },
    {
      $set: {
        lastDriverLocation: nextDriverLocation,
      },
    },
    {
      returnDocument: 'before',
      projection: {
        _id: 1,
        liveStatus: 1,
        startedAt: 1,
        lastDriverLocation: 1,
      },
    },
  ).lean();

  if (!previous) {
    throw new ApiError(404, 'Assigned ride not found');
  }

  // Trip odometer: distance actually driven while the trip is running, used to
  // reprice a trip that ran far beyond its booked distance. Counts only fixes
  // taken after the trip started. Best effort: never fails a location update.
  const previousFixAt = previous.lastDriverLocation?.updatedAt;
  if (
    previous.liveStatus === RIDE_LIVE_STATUS.STARTED
    && previous.startedAt
    && previousFixAt
    && new Date(previousFixAt) >= new Date(previous.startedAt)
  ) {
    const step = odometerStepMeters({
      previousCoordinates: previous.lastDriverLocation?.coordinates,
      previousAt: previousFixAt,
      nextCoordinates: normalizedCoords,
      nextAt: nextDriverLocation.updatedAt,
    });
    if (step > 0) {
      await Ride.updateOne(
        { _id: previous._id, liveStatus: RIDE_LIVE_STATUS.STARTED },
        { $inc: { tripDistanceMeters: Math.round(step) } },
      ).catch((error) => {
        console.warn('[fare-guard] odometer update skipped:', error?.message || error);
      });
    }
  }

  return {
    rideId: String(previous._id),
    coordinates: normalizedCoords,
    heading: nextDriverLocation.heading,
    speed: nextDriverLocation.speed,
    updatedAt: nextDriverLocation.updatedAt,
  };
};

export const listRideBidsForUser = async ({ rideId, userId }) => {
  const ride = await Ride.findOne({ _id: rideId, userId }).select(
    '_id userId status liveStatus fare baseFare bookingMode pricingNegotiationMode biddingStatus bidStepAmount bidFloorFare userMaxBidFare bidCeilingMaxFare fareIncreaseWaitMinutes nextFareIncreaseAt acceptedBidId',
  );

  if (!ride) {
    throw new ApiError(404, 'Ride not found');
  }

  const bids = await RideBid.find({ rideId: ride._id })
    .populate('driverId', 'name phone profileImage vehicleType vehicleNumber vehicleColor vehicleMake vehicleModel rating')
    .sort({ bidFare: 1, createdAt: 1 });

  return {
    ride: serializeRideRealtime(ride),
    bids: bids.map(serializeRideBid),
  };
};

export const submitRideBid = async ({ rideId, driverId, bidFare }) => {
  const ride = await Ride.findById(rideId).select(
    '_id userId driverId vehicleTypeId dispatchVehicleTypeIds status liveStatus fare baseFare bookingMode pricingNegotiationMode biddingStatus bidStepAmount bidFloorFare userMaxBidFare bidCeilingMaxFare',
  );

  if (!ride) {
    throw new ApiError(404, 'Ride not found');
  }

  if (ride.status !== RIDE_STATUS.SEARCHING || ride.liveStatus !== RIDE_LIVE_STATUS.SEARCHING) {
    throw new ApiError(409, 'Ride is no longer open for bidding');
  }

  if (ride.pricingNegotiationMode !== 'driver_bid' || ride.bookingMode !== 'bidding' || ride.biddingStatus !== 'open') {
    throw new ApiError(409, 'Ride is not open for bidding');
  }

  const driverVehicleFilter = await buildDriverVehicleAcceptFilter(ride);
  const driver = await Driver.findOne({
    _id: driverId,
    isOnline: true,
    isOnRide: false,
    'wallet.isBlocked': { $ne: true },
    ...driverVehicleFilter,
  }).select('name phone profileImage vehicleType vehicleNumber vehicleColor vehicleMake vehicleModel rating');

  if (!driver) {
    throw new ApiError(409, 'Driver is unavailable to bid on this ride');
  }

  const blockedDriverIds = await getDriverIdsBlockedByUpcomingScheduledRides([driverId]);
  if (blockedDriverIds.has(String(driverId))) {
    throw new ApiError(409, 'Driver is blocked from new rides within 30 minutes of a scheduled trip');
  }

  const conflictingScheduledRide = await findDriverConflictingScheduledRide({
    driverId,
    ride,
  });
  if (conflictingScheduledRide) {
    throw new ApiError(409, 'Driver already has another scheduled trip in a similar time range');
  }

  const normalizedBid = normalizeRideBidAmount({ ride, bidFare });

  const bid = await RideBid.findOneAndUpdate(
    { rideId: ride._id, driverId },
    {
      rideId: ride._id,
      userId: ride.userId,
      driverId,
      bidFare: normalizedBid.bidFare,
      incrementAmount: normalizedBid.incrementAmount,
      status: 'pending',
    },
    {
      upsert: true,
      returnDocument: 'after',
      setDefaultsOnInsert: true,
    },
  ).populate('driverId', 'name phone profileImage vehicleType vehicleNumber vehicleColor vehicleMake vehicleModel rating');

  return {
    ride: serializeRideRealtime(ride),
    bid: serializeRideBid(bid),
  };
};

export const increaseRideBidCeiling = async ({ rideId, userId, incrementSteps = 1 }) => {
  const ride = await Ride.findOne({
    _id: rideId,
    userId,
    status: RIDE_STATUS.SEARCHING,
    liveStatus: RIDE_LIVE_STATUS.SEARCHING,
  });

  if (!ride) {
    throw new ApiError(404, 'Active ride not found');
  }

  const safeSteps = Math.max(1, Math.round(Number(incrementSteps || 1)));
  const safeStepAmount = normalizeBidStepAmount(ride.bidStepAmount);
  if (ride.pricingNegotiationMode === 'driver_bid') {
    if (ride.bookingMode !== 'bidding' || ride.biddingStatus !== 'open') {
      throw new ApiError(409, 'Ride is not open for bid increases');
    }

    const nextUserMaxBidFare = Math.max(
      Number(ride.baseFare || ride.fare || 0),
      Number(ride.userMaxBidFare || ride.fare || 0) + (safeSteps * safeStepAmount),
    );
    const updatedRide = await Ride.findOneAndUpdate(
      {
        _id: rideId,
        userId,
        status: RIDE_STATUS.SEARCHING,
        liveStatus: RIDE_LIVE_STATUS.SEARCHING,
        bookingMode: 'bidding',
        biddingStatus: 'open',
        pricingNegotiationMode: 'driver_bid',
      },
      {
        $set: {
          userMaxBidFare: nextUserMaxBidFare,
        },
      },
      {
        returnDocument: 'after',
        runValidators: true,
      },
    );

    if (!updatedRide) {
      throw new ApiError(409, 'Ride is not open for bid increases');
    }

    return serializeRideRealtime(updatedRide);
  }

  if (ride.pricingNegotiationMode !== 'user_increment_only') {
    throw new ApiError(409, 'Ride is not open for fare increases');
  }

  const nextFareIncreaseAt = ride.nextFareIncreaseAt ? new Date(ride.nextFareIncreaseAt) : null;
  if (nextFareIncreaseAt && nextFareIncreaseAt.getTime() > Date.now()) {
    throw new ApiError(409, 'Fare can be increased after the waiting time completes');
  }

  const currentFare = Math.max(0, Number(ride.fare || ride.baseFare || 0));
  const maxAllowedFare = Math.max(currentFare, Number(ride.bidCeilingMaxFare || ride.userMaxBidFare || currentFare));
  if (currentFare >= maxAllowedFare) {
    throw new ApiError(409, 'Fare is already at the configured ceiling');
  }

  const nextFare = Math.min(maxAllowedFare, currentFare + (safeSteps * safeStepAmount));
  const waitMinutes = Math.max(0, Math.round(Number(ride.fareIncreaseWaitMinutes || 0)));
  const updatedRide = await Ride.findOneAndUpdate(
    {
      _id: rideId,
      userId,
      status: RIDE_STATUS.SEARCHING,
      liveStatus: RIDE_LIVE_STATUS.SEARCHING,
      pricingNegotiationMode: 'user_increment_only',
    },
    {
      $set: {
        fare: nextFare,
        userMaxBidFare: nextFare,
        nextFareIncreaseAt: waitMinutes > 0 ? new Date(Date.now() + waitMinutes * 60 * 1000) : null,
      },
    },
    {
      returnDocument: 'after',
      runValidators: true,
    },
  );

  if (!updatedRide) {
    throw new ApiError(409, 'Ride is not open for fare increases');
  }

  return serializeRideRealtime(updatedRide);
};

/// How long a normal city ride must have been searching before the rider is
/// offered to raise their fare. Mirrors the rider app's reveal delay, with a
/// little slack for clock skew between phone and server.
const NORMAL_RIDE_FARE_INCREASE_AFTER_MS = 55 * 1000;

/// Opens fare-raising on a city ride booked at the normal fare once nobody
/// has taken it for a minute - the same rider-raises-fare flow a ride booked
/// in bidding mode gets from the start. Only for vehicle types an admin set
/// to 'bidding' or 'both'. Idempotent: a ride already open for raises is
/// returned as is.
export const enableRideFareIncrease = async ({ rideId, userId }) => {
  const ride = await Ride.findOne({
    _id: rideId,
    userId,
    status: RIDE_STATUS.SEARCHING,
    liveStatus: RIDE_LIVE_STATUS.SEARCHING,
  });

  if (!ride) {
    throw new ApiError(404, 'Active ride not found');
  }

  if (ride.pricingNegotiationMode === 'user_increment_only') {
    return serializeRideRealtime(ride);
  }

  if (ride.pricingNegotiationMode === 'driver_bid' || String(ride.serviceType || 'ride') === 'intercity') {
    throw new ApiError(409, 'This ride uses driver offers instead of fare increases');
  }

  const searchingForMs = Date.now() - new Date(ride.createdAt || Date.now()).getTime();
  if (searchingForMs < NORMAL_RIDE_FARE_INCREASE_AFTER_MS) {
    throw new ApiError(409, 'Fare can be increased once the search has run for a minute');
  }

  const vehicle = ride.vehicleTypeId
    ? await Vehicle.findById(ride.vehicleTypeId).select('dispatch_type').lean()
    : null;
  const supportsBidding = ['bidding', 'both'].includes(String(vehicle?.dispatch_type || '').trim().toLowerCase());
  if (!supportsBidding) {
    throw new ApiError(409, 'Fare increases are not enabled for this vehicle type');
  }

  const currentFare = Math.max(0, Number(ride.fare || 0));
  if (currentFare <= 0) {
    throw new ApiError(409, 'Fare increases are not available for this ride');
  }

  const bidRideSettings = await getBidRideSettings();
  const stepAmount = normalizeBidStepAmount(bidRideSettings.user_bidding_amount_increase_or_decrease);
  const range = resolveBidRideRange({
    baseFare: Number(ride.baseFare || currentFare),
    bidStepAmount: stepAmount,
    settings: bidRideSettings,
  });
  const ceiling = Math.max(currentFare, range.userBidCeilingFare);
  if (ceiling <= currentFare) {
    throw new ApiError(409, 'Fare is already at the configured ceiling');
  }

  const waitMinutes = toPositiveNumber(bidRideSettings.user_fare_increase_wait_minutes, 2);
  const updatedRide = await Ride.findOneAndUpdate(
    {
      _id: rideId,
      userId,
      status: RIDE_STATUS.SEARCHING,
      liveStatus: RIDE_LIVE_STATUS.SEARCHING,
      pricingNegotiationMode: { $in: [null, 'none'] },
    },
    {
      $set: {
        pricingNegotiationMode: 'user_increment_only',
        baseFare: Number(ride.baseFare || currentFare),
        bidStepAmount: stepAmount,
        bidFloorFare: currentFare,
        userMaxBidFare: currentFare,
        bidCeilingMaxFare: ceiling,
        fareIncreaseWaitMinutes: waitMinutes,
        // The minute of searching was the wait - the first raise is allowed now.
        nextFareIncreaseAt: null,
      },
    },
    { returnDocument: 'after', runValidators: true },
  );

  if (!updatedRide) {
    // Raced with another enable or with dispatch finishing; return what is there.
    const latest = await Ride.findById(rideId);
    if (latest?.pricingNegotiationMode === 'user_increment_only') return serializeRideRealtime(latest);
    throw new ApiError(409, 'Ride is no longer searching');
  }

  return serializeRideRealtime(updatedRide);
};

export const acceptRideBidAssignment = async ({ rideId, bidId, userId }) => {
  // Written without a transaction for the same reason as acceptRideAssignment:
  // production is a standalone mongod, which rejects transactions outright, so
  // no rider could ever accept a bid.
  //
  // Three single-document claims replace it, in the order that keeps a lost race
  // cheap to undo: the driver (still free), then the ride (still open for
  // bids), then the bid (still pending). Each filter carries its precondition,
  // so only one request can win each claim; whoever loses releases what it
  // already took.
  const rideFilter = {
    _id: rideId,
    userId,
    status: RIDE_STATUS.SEARCHING,
    liveStatus: RIDE_LIVE_STATUS.SEARCHING,
    bookingMode: 'bidding',
    biddingStatus: 'open',
    driverId: null,
  };

  const ride = await Ride.findOne(rideFilter);
  if (!ride) {
    throw new ApiError(409, 'Ride is no longer available for bid acceptance');
  }

  const bid = await RideBid.findOne({
    _id: bidId,
    rideId: ride._id,
    status: 'pending',
  });
  if (!bid) {
    throw new ApiError(404, 'Bid not found');
  }

  const driverVehicleFilter = await buildDriverVehicleAcceptFilter(ride);
  const driverFilter = {
    _id: bid.driverId,
    isOnline: true,
    isOnRide: false,
    // Matching only offers rides to approved drivers; accepting must agree. The
    // wallet is checked just below against the live minimum, not the stored
    // flag, which can be out of date.
    approve: true,
    deletedAt: null,
    ...driverVehicleFilter,
  };

  const driver = await Driver.findOne(driverFilter);
  if (!driver) {
    throw new ApiError(409, 'Driver is unavailable to accept this bid');
  }

  await assertNotSelfBooking(ride, driver);

  const blockedDriverIds = await getDriverIdsBlockedByUpcomingScheduledRides([String(bid.driverId || '')]);
  if (blockedDriverIds.has(String(bid.driverId || ''))) {
    throw new ApiError(409, 'Driver is blocked from new rides within 30 minutes of a scheduled trip');
  }

  const conflictingScheduledRide = await findDriverConflictingScheduledRide({
    driverId: String(bid.driverId || ''),
    ride,
    excludeRideId: ride._id,
  });
  if (conflictingScheduledRide) {
    throw new ApiError(409, 'Driver already has another scheduled trip in a similar time range');
  }

  // Fleet drivers are paid through their owner, as at go-online and in matching.
  if (!driver.owner_id) {
    await ensureDriverWalletCanAcceptRide(driver);
  }

  // A trip booked for later does not occupy the driver now.
  const occupyDriver = !isRideScheduledForFuture(ride);

  const claimedDriver = await Driver.findOneAndUpdate(
    driverFilter,
    { $set: { isOnRide: occupyDriver } },
    { returnDocument: 'after' },
  );
  if (!claimedDriver) {
    throw new ApiError(409, 'Driver is unavailable to accept this bid');
  }

  const releaseDriver = async () => {
    if (occupyDriver) {
      await Driver.updateOne(
        { _id: claimedDriver._id, isOnRide: true },
        { $set: { isOnRide: false } },
      ).catch(() => null);
    }
  };

  const acceptedRide = await Ride.findOneAndUpdate(
    rideFilter,
    {
      $set: {
        driverId: claimedDriver._id,
        fare: Number(bid.bidFare || ride.fare || 0),
        acceptedBidId: bid._id,
        status: RIDE_STATUS.ACCEPTED,
        liveStatus: RIDE_LIVE_STATUS.ACCEPTED,
        biddingStatus: 'accepted',
        acceptedAt: new Date(),
      },
    },
    { returnDocument: 'after' },
  );
  if (!acceptedRide) {
    await releaseDriver();
    throw new ApiError(409, 'Ride is no longer available for bid acceptance');
  }

  const acceptedBid = await RideBid.findOneAndUpdate(
    { _id: bid._id, rideId: ride._id, status: 'pending' },
    { $set: { status: 'accepted' } },
    { returnDocument: 'after' },
  );
  if (!acceptedBid) {
    // The bid was withdrawn between the read and now: reopen the ride exactly
    // as it was, and free the driver.
    await Ride.updateOne(
      { _id: ride._id, driverId: claimedDriver._id, acceptedBidId: bid._id },
      {
        $set: {
          driverId: null,
          fare: ride.fare,
          acceptedBidId: ride.acceptedBidId ?? null,
          status: RIDE_STATUS.SEARCHING,
          liveStatus: RIDE_LIVE_STATUS.SEARCHING,
          biddingStatus: 'open',
          acceptedAt: ride.acceptedAt ?? null,
        },
      },
    ).catch(() => null);
    await releaseDriver();
    throw new ApiError(404, 'Bid not found');
  }

  await RideBid.updateMany(
    {
      rideId: ride._id,
      _id: { $ne: bid._id },
      status: 'pending',
    },
    { status: 'rejected' },
  );

  await syncDeliveryWithRide(acceptedRide);

  return acceptedRide;
};

export const submitRideFeedback = async ({ rideId, userId, rating, comment = '', tipAmount = 0 }) => {
  const numericRating = Number(rating);
  const numericTip = Number(tipAmount || 0);

  if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
    throw new ApiError(400, 'rating must be an integer between 1 and 5');
  }

  if (!Number.isFinite(numericTip) || numericTip < 0) {
    throw new ApiError(400, 'tipAmount must be zero or greater');
  }

  const tipSettings = await getTipSettings();
  const tipsEnabled = String(tipSettings.enable_tips || '1') === '1';
  const minimumTipAmount = Number(tipSettings.min_tip_amount || 0);

  if (!tipsEnabled && numericTip > 0) {
    throw new ApiError(400, 'Tips are currently disabled');
  }

  if (
    tipsEnabled &&
    numericTip > 0 &&
    Number.isFinite(minimumTipAmount) &&
    minimumTipAmount > 0 &&
    numericTip < minimumTipAmount
  ) {
    throw new ApiError(400, `tipAmount must be at least ${minimumTipAmount}`);
  }

  const ride = await Ride.findOne({
    _id: rideId,
    userId,
    status: RIDE_STATUS.COMPLETED,
  });

  if (!ride) {
    throw new ApiError(404, 'Completed ride not found');
  }

  if (!ride.driverId) {
    throw new ApiError(409, 'Ride has no assigned driver');
  }

  if (ride.feedback?.submittedAt) {
    throw new ApiError(409, 'Feedback already submitted for this ride');
  }

  const driver = await Driver.findById(ride.driverId);

  if (!driver) {
    throw new ApiError(404, 'Driver not found');
  }

  ride.feedback = {
    rating: numericRating,
    comment: String(comment || '').trim(),
    tipAmount: numericTip,
    submittedAt: new Date(),
  };

  driver.ratingCount = Number(driver.ratingCount || 0) + 1;
  driver.totalRatingScore = Number(driver.totalRatingScore || 0) + numericRating;
  driver.rating = Number((driver.totalRatingScore / driver.ratingCount).toFixed(1));

  await Promise.all([ride.save(), driver.save()]);

  return populateRideRealtime(ride._id);
};
