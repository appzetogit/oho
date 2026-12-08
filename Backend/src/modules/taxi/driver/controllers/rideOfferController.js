import { asyncHandler } from '../../../../utils/asyncHandler.js';
import { Ride } from '../../user/models/Ride.js';
import { RIDE_STATUS } from '../../constants/index.js';
import { resolveTransportDispatchConfig } from '../../services/transportSettingsService.js';
import {
  getSocketServer,
  markDriverRejectedFromDispatch,
  notifyRideAccepted,
  resolvePickupLegs,
} from '../../services/dispatchService.js';
import { Driver } from '../models/Driver.js';
import { acceptRideAssignment, getRideRoom } from '../../services/rideService.js';
import { estimateOfferEarnings } from '../../rideIncentives/services/incentiveService.js';
import { clientIpFromHeaders, recordAcceptSignals } from '../../services/rideRiskSignals.js';

/**
 * Offers this driver was dispatched but has not answered yet.
 *
 * The socket is the primary delivery path, but the server marks a driver as
 * notified at dispatch time and never re-emits `rideRequest` on reconnect — so
 * an offer sent into a dead socket is otherwise lost for good. The driver app
 * polls this after reconnecting and whenever a `ride_request` push lands.
 *
 * The payload deliberately mirrors the socket `rideRequest` event field for
 * field, because the app parses both through the same `RideRequest.fromJson`.
 */

const ok = (res, data, extra = {}) => res.json({ success: true, data, ...extra });

const asIdSet = (values = []) => new Set((values || []).map((value) => String(value)));

export const getPendingRideOffers = asyncHandler(async (req, res) => {
  const driverId = String(req.auth.sub);
  const dispatchConfig = await resolveTransportDispatchConfig();

  // An offer is only worth replaying while its dispatch is still plausibly
  // live. Beyond the whole search window the ride is either taken or about to
  // be closed as unmatched, and surfacing it would put a dead card on screen.
  const freshestDispatchAt = new Date(Date.now() - dispatchConfig.maxSearchSeconds * 1000);

  const rides = await Ride.find({
    status: RIDE_STATUS.SEARCHING,
    driverId: null,
    'dispatchTracking.notifiedDriverIds': driverId,
    'dispatchTracking.lastDispatchAttemptAt': { $gte: freshestDispatchAt },
  })
    .sort({ 'dispatchTracking.lastDispatchAttemptAt': -1 })
    .limit(5)
    .populate('userId', 'name phone countryCode')
    .lean();

  const liveRides = rides
    .filter((ride) => !asIdSet(ride?.dispatchTracking?.rejectedDriverIds).has(driverId));

  // A problem here must never lose the offer itself.
  const earnings = new Map(await Promise.all(liveRides.map(async (ride) => {
    const amounts = await estimateOfferEarnings(ride, [driverId]).catch(() => new Map());
    return [String(ride._id), amounts.get(driverId)];
  })));

  // How far this driver is from each pickup, by road — same as the socket
  // offer, so a card opened from the push shows the same numbers.
  const driver = liveRides.length
    ? await Driver.findById(driverId).select('location locationHeading locationHeadingAt').lean().catch(() => null)
    : null;
  const pickupLegs = new Map(await Promise.all(liveRides.map(async (ride) => {
    const legs = driver ? await resolvePickupLegs(ride, [driver]).catch(() => new Map()) : new Map();
    return [String(ride._id), legs.get(driverId) || null];
  })));

  const offers = liveRides
    .map((ride) => {
      const rider = ride.userId && typeof ride.userId === 'object' ? ride.userId : {};
      const lastDispatchAt = ride?.dispatchTracking?.lastDispatchAttemptAt
        ? new Date(ride.dispatchTracking.lastDispatchAttemptAt)
        : null;

      // How long the card should still count down for. Derived from when the
      // offer actually went out, so a driver who reconnects ten seconds late
      // sees five seconds left rather than a fresh full timer.
      const elapsedSeconds = lastDispatchAt
        ? Math.max(0, Math.round((Date.now() - lastDispatchAt.getTime()) / 1000))
        : 0;
      const expiresInSeconds = Math.max(
        1,
        dispatchConfig.retryWindowSeconds - elapsedSeconds,
      );

      return {
        rideId: String(ride._id),
        type: ride.serviceType || 'ride',
        serviceType: ride.serviceType || 'ride',
        userId: String(rider._id || ride.userId || ''),
        user: {
          id: String(rider._id || ride.userId || ''),
          name: rider.name || 'Customer',
          phone: rider.phone || '',
          countryCode: rider.countryCode || '',
        },
        pickupLocation: ride.pickupLocation,
        pickupAddress: ride.pickupAddress || '',
        dropLocation: ride.dropLocation,
        dropAddress: ride.dropAddress || '',
        stops: ride.stops || [],
        scheduledAt: ride.scheduledAt || null,
        estimatedDistanceMeters: ride.estimatedDistanceMeters || 0,
        estimatedDurationMinutes: ride.estimatedDurationMinutes || 0,
        pickupDistanceMeters: pickupLegs.get(String(ride._id))?.distanceMeters ?? null,
        pickupDurationMinutes: pickupLegs.get(String(ride._id))?.durationMinutes ?? null,
        pickupDistanceSource: pickupLegs.get(String(ride._id))?.source || null,
        vehicleTypeId: ride.vehicleTypeId ? String(ride.vehicleTypeId) : null,
        vehicleTypeIds: (ride.dispatchVehicleTypeIds || []).map(String),
        vehicleIconType: ride.vehicleIconType || '',
        vehicleIconUrl: ride.vehicleIconUrl || '',
        fare: ride.fare,
        companyIncentive: earnings.get(String(ride._id))?.companyIncentive || 0,
        estimatedCommission: earnings.get(String(ride._id))?.estimatedCommission || 0,
        baseFare: Number(ride.baseFare || ride.fare || 0),
        bookingMode: ride.bookingMode || 'normal',
        pricingNegotiationMode: ride.pricingNegotiationMode || 'none',
        biddingStatus: ride.biddingStatus || 'none',
        bidding: { enabled: ride.pricingNegotiationMode === 'driver_bid' },
        paymentMethod: ride.paymentMethod,
        parcel: ride.parcel || null,
        intercity: ride.intercity || null,
        maxAttempts: dispatchConfig.maxAttempts,
        acceptRejectDurationSeconds: dispatchConfig.retryWindowSeconds,
        expiresInSeconds,
        requestExpiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
      };
    });

  // Keyed `offers` to match what the driver app reads.
  ok(res, { offers });
});

/**
 * Answers from the full-screen offer card, which posts straight from native
 * code so they work with the app closed (no socket, no Dart engine). These
 * routes did not exist, so every card answer was a 404: a "Decline" never
 * reached dispatch and the ride stayed parked on that driver.
 */
export const rejectRideOffer = asyncHandler(async (req, res) => {
  const rideId = String(req.params.rideId || '');
  await markDriverRejectedFromDispatch(rideId, req.auth.sub);
  getSocketServer()?.to(getRideRoom(rideId)).emit('driverRejectedRide', {
    rideId,
    driverId: req.auth.sub,
  });
  ok(res, { rideId });
});

/// A driver refused at accept for being too far is treated as having
/// declined, so the ride goes straight to the next driver instead of waiting
/// out this driver's offer window. Always rethrows.
export const passOnIfTooFar = async (error, rideId, driverId) => {
  if (error?.details?.code === 'DRIVER_TOO_FAR') {
    await markDriverRejectedFromDispatch(String(rideId), driverId).catch(() => null);
  }
  throw error;
};

export const acceptRideOffer = asyncHandler(async (req, res) => {
  // Same service the socket `acceptRide` uses: first accept wins, later ones
  // get a 409 the card logs and the app recovers from on open.
  const ride = await acceptRideAssignment({ rideId: req.params.rideId, driverId: req.auth.sub })
    .catch((error) => passOnIfTooFar(error, req.params.rideId, req.auth.sub));
  // For the incentive fraud score. Not awaited: it never throws.
  recordAcceptSignals(ride._id, req.auth.sub, clientIpFromHeaders(req.headers, req.ip));
  await notifyRideAccepted(ride);
  ok(res, {
    rideId: String(ride._id),
    status: ride.status,
    liveStatus: ride.liveStatus,
    acceptedAt: ride.acceptedAt,
  });
});
