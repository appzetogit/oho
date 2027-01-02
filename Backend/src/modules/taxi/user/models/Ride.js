import mongoose from 'mongoose';
import { RIDE_LIVE_STATUS, RIDE_STATUS } from '../../constants/index.js';

const rideMessageSchema = new mongoose.Schema(
  {
    senderRole: {
      type: String,
      enum: ['user', 'driver'],
      required: true,
    },
    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    message: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1000,
    },
    sentAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: true },
);

const rideSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiUser',
      required: true,
    },
    driverId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiDriver',
      default: null,
    },
    vehicleTypeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiVehicle',
      default: null,
    },
    dispatchVehicleTypeIds: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'TaxiVehicle',
        },
      ],
      default: [],
    },
    dispatchTracking: {
      notifiedDriverIds: {
        type: [String],
        default: [],
      },
      rejectedDriverIds: {
        type: [String],
        default: [],
      },
      lastDispatchAttemptAt: {
        type: Date,
        default: null,
      },
    },
    vehicleIconType: {
      type: String,
      default: '',
      trim: true,
    },
    vehicleIconUrl: {
      type: String,
      default: '',
      trim: true,
    },
    deliveryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Delivery',
      default: null,
    },
    // Where the booking originated. Website enquiries are leads with no real
    // coordinates, so dispatch must skip them — see dispatchService.
    bookingSource: {
      type: String,
      enum: ['app', 'website', 'admin'],
      default: 'app',
      trim: true,
    },
    serviceType: {
      type: String,
      enum: ['ride', 'parcel', 'intercity'],
      default: 'ride',
      lowercase: true,
      trim: true,
    },
    intercity: {
      bookingId: {
        type: String,
        default: '',
        trim: true,
      },
      fromCity: {
        type: String,
        default: '',
        trim: true,
      },
      toCity: {
        type: String,
        default: '',
        trim: true,
      },
      tripType: {
        type: String,
        default: '',
        trim: true,
      },
      travelDate: {
        type: String,
        default: '',
        trim: true,
      },
      passengers: {
        type: Number,
        default: 1,
        min: 1,
      },
      distance: {
        type: Number,
        default: 0,
        min: 0,
      },
      vehicleName: {
        type: String,
        default: '',
        trim: true,
      },
    },
    parcel: {
      photos: {
        type: [String],
        default: [],
      },
      instructions: {
        type: String,
        default: '',
        trim: true,
      },
      // Photos the driver takes at pickup and at hand-over.
      pickupProof: {
        url: { type: String, default: '' },
        at: { type: Date, default: null },
      },
      deliveryProof: {
        url: { type: String, default: '' },
        at: { type: Date, default: null },
      },
      category: {
        type: String,
        default: '',
        trim: true,
      },
      weight: {
        type: String,
        default: '',
        trim: true,
      },
      description: {
        type: String,
        default: '',
        trim: true,
      },
      deliveryCategory: {
        type: String,
        default: '',
        trim: true,
      },
      goodsTypeFor: {
        type: String,
        default: '',
        trim: true,
      },
      deliveryScope: {
        type: String,
        enum: ['city', 'outstation'],
        default: 'city',
        lowercase: true,
        trim: true,
      },
      isOutstation: {
        type: Boolean,
        default: false,
      },
      senderName: {
        type: String,
        default: '',
        trim: true,
      },
      senderMobile: {
        type: String,
        default: '',
        trim: true,
      },
      receiverName: {
        type: String,
        default: '',
        trim: true,
      },
      receiverMobile: {
        type: String,
        default: '',
        trim: true,
      },
    },
    scheduledAt: {
      type: Date,
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: Object.values(RIDE_STATUS),
      default: RIDE_STATUS.SEARCHING,
    },
    liveStatus: {
      type: String,
      enum: Object.values(RIDE_LIVE_STATUS),
      default: RIDE_LIVE_STATUS.SEARCHING,
    },
    pickupLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number],
        required: true,
      },
    },
    pickupAddress: {
      type: String,
      default: '',
      trim: true,
    },
    dropLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number],
        required: true,
      },
    },
    dropAddress: {
      type: String,
      default: '',
      trim: true,
    },
    fare: {
      type: Number,
      required: true,
      min: 0,
    },
    baseFare: {
      type: Number,
      default: 0,
      min: 0,
    },
    bookingMode: {
      type: String,
      enum: ['normal', 'bidding'],
      default: 'normal',
      lowercase: true,
      trim: true,
    },
    pricingNegotiationMode: {
      type: String,
      enum: ['none', 'driver_bid', 'user_increment_only'],
      default: 'none',
      lowercase: true,
      trim: true,
    },
    biddingStatus: {
      type: String,
      enum: ['none', 'open', 'accepted', 'expired', 'cancelled'],
      default: 'none',
      lowercase: true,
      trim: true,
    },
    bidStepAmount: {
      type: Number,
      default: 10,
      min: 1,
    },
    bidFloorFare: {
      type: Number,
      default: 0,
      min: 0,
    },
    userMaxBidFare: {
      type: Number,
      default: 0,
      min: 0,
    },
    bidCeilingMaxFare: {
      type: Number,
      default: 0,
      min: 0,
    },
    fareIncreaseWaitMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
    nextFareIncreaseAt: {
      type: Date,
      default: null,
    },
    acceptedBidId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiRideBid',
      default: null,
    },
    estimatedDistanceMeters: {
      type: Number,
      default: 0,
      min: 0,
    },
    estimatedDurationMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Distance actually driven while the trip was running, from the driver's
    // live location fixes. Feeds the end-of-trip fare check.
    tripDistanceMeters: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Set only when the fare was raised at completion because the trip ran well
    // beyond its booked distance. Kept so support can explain the change.
    fareAdjustment: {
      type: new mongoose.Schema(
        {
          originalFare: { type: Number, default: null },
          bookedDistanceMeters: { type: Number, default: null },
          trackedDistanceMeters: { type: Number, default: null },
          billedDistanceMeters: { type: Number, default: null },
          reason: { type: String, default: '' },
          adjustedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: undefined,
    },
    // Metres from the pickup when the driver tapped "arrived" (null when their
    // live location was not recent). Waiting is not charged beyond 500 m.
    arrivalDistanceMeters: {
      type: Number,
      default: null,
    },
    // First time the driver app reported its GPS fix as coming from a fake-GPS
    // (mock location) app during this ride. Such a ride earns no incentive.
    mockLocationSeenAt: {
      type: Date,
      default: null,
    },
    // Set when the trip was ended before reaching the drop point: the rider
    // got off early. Such a trip completes normally but earns no incentive.
    endedEarlyAt: {
      type: Date,
      default: null,
    },
    endedEarlyBy: {
      type: String, // 'driver', or 'admin:<adminId>'
      default: '',
    },
    endedEarlyDistanceMeters: {
      type: Number, // how far from the drop point, when known
      default: null,
    },
    // Inputs to the incentive fraud score (services/rideRiskSignals.js).
    // Networks are IPv4 addresses or IPv6 /64 prefixes, never full IPv6.
    fraudSignals: {
      type: new mongoose.Schema(
        {
          bookingNetwork: { type: String, default: '' },
          acceptNetwork: { type: String, default: '' },
          // Driver's distance from the pickup at the moment they accepted.
          acceptDistanceMeters: { type: Number, default: null },
        },
        { _id: false },
      ),
      default: undefined,
    },
    // Waiting charge at pickup added to the fare at completion, if any.
    waitingCharge: {
      type: new mongoose.Schema(
        {
          waitedMinutes: { type: Number, default: 0 },
          freeMinutes: { type: Number, default: 0 },
          billableMinutes: { type: Number, default: 0 },
          ratePerMinute: { type: Number, default: 0 },
          amount: { type: Number, default: 0 },
          chargedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: undefined,
    },
    paymentMethod: {
      type: String,
      enum: ['cash', 'online'],
      default: 'cash',
      lowercase: true,
      trim: true,
    },
    otp: {
      type: String,
      trim: true,
      minlength: 4,
      maxlength: 4,
    },
    driverPaymentCollection: {
      provider: {
        type: String,
        default: '',
        trim: true,
      },
      providerId: {
        type: String,
        default: '',
        trim: true,
      },
      providerOrderId: {
        type: String,
        default: '',
        trim: true,
      },
      providerPaymentId: {
        type: String,
        default: '',
        trim: true,
      },
      providerMode: {
        type: String,
        default: '',
        trim: true,
      },
      source: {
        type: String,
        default: '',
        trim: true,
      },
      status: {
        type: String,
        enum: ['pending', 'created', 'active', 'issued', 'closed', 'paid', 'captured', 'completed', 'expired', 'cancelled', 'failed'],
        default: 'pending',
      },
      amount: {
        type: Number,
        default: 0,
        min: 0,
      },
      currency: {
        type: String,
        default: 'INR',
        trim: true,
      },
      linkUrl: {
        type: String,
        default: '',
        trim: true,
      },
      paidAt: {
        type: Date,
        default: null,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
    },
    subscriptionUsage: {
      covered: {
        type: Boolean,
        default: false,
      },
      subscriptionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiUserSubscription',
        default: null,
      },
      planId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiSubscriptionPlan',
        default: null,
      },
      planName: {
        type: String,
        default: '',
        trim: true,
      },
      vehicleTypeId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiVehicle',
        default: null,
      },
      benefitType: {
        type: String,
        enum: ['limited', 'unlimited', ''],
        default: '',
      },
      fareCovered: {
        type: Number,
        default: 0,
        min: 0,
      },
      ridesUsedBefore: {
        type: Number,
        default: 0,
        min: 0,
      },
      ridesRemainingBefore: {
        type: Number,
        default: null,
        min: 0,
      },
      ridesUsedAfter: {
        type: Number,
        default: null,
        min: 0,
      },
      ridesRemainingAfter: {
        type: Number,
        default: null,
        min: 0,
      },
    },
    service_location_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiServiceLocation',
      default: null,
    },
    transport_type: {
      type: String,
      enum: ['taxi', 'delivery', 'intercity', 'all'],
      default: 'taxi',
      trim: true,
    },
    pricingSnapshot: {
      setPriceId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiSetPrice',
        default: null,
      },
      admin_commission_type_from_driver: {
        type: Number,
        default: 1,
      },
      admin_commission_from_driver: {
        type: Number,
        default: 0,
      },
      admin_commission_type_for_owner: {
        type: Number,
        default: 1,
      },
      admin_commission_for_owner: {
        type: Number,
        default: 0,
      },
      waiting_charge: {
        type: Number,
        default: 0,
        min: 0,
      },
      free_waiting_before: {
        type: Number,
        default: 0,
        min: 0,
      },
      free_waiting_after: {
        type: Number,
        default: 0,
        min: 0,
      },
      allowed_payment_methods: {
        type: [String],
        default: ['cash', 'online'],
      },
      resolvedAt: {
        type: Date,
        default: null,
      },
      // Price hike in force when the ride was booked, so a trip repriced at
      // completion uses the same rates the booking did.
      priceHikeMultiplier: {
        type: Number,
        default: 1,
      },
    },
    commissionAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    driverEarnings: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Added to the driver's wallet by the company, on top of the fare.
    companyIncentive: {
      type: Number,
      default: 0,
      min: 0,
    },
    // What the driver was shown when they accepted. Paid as promised, even if
    // the admin changes the settings before the ride ends.
    promisedIncentive: {
      type: Number,
      default: 0,
      min: 0,
    },
    walletSettledAt: {
      type: Date,
      default: null,
    },
    // New-customer offer (rideIncentives/services/newRiderOfferService.js): the
    // rider pays `price`, the driver is paid as for `normalFare`, and OHO
    // credits the gap (`topUp`) to the driver's wallet at settlement.
    newRiderOffer: {
      type: new mongoose.Schema(
        {
          applied: { type: Boolean, default: false },
          price: { type: Number, default: 0 },
          normalFare: { type: Number, default: 0 },
          rideNumber: { type: Number, default: 0 },
          ridesPerCustomer: { type: Number, default: 0 },
          topUp: { type: Number, default: 0 },
          topUpWithheldReason: { type: String, default: '' },
        },
        { _id: false },
      ),
      default: undefined,
    },
    promo: {
      code: {
        type: String,
        default: '',
        trim: true,
        uppercase: true,
      },
      promo_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiPromoCode',
        default: null,
      },
      discount_amount: {
        type: Number,
        default: 0,
        min: 0,
      },
      fare_before_discount: {
        type: Number,
        default: 0,
        min: 0,
      },
      fare_after_discount: {
        type: Number,
        default: 0,
        min: 0,
      },
      service_location_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TaxiServiceLocation',
        default: null,
      },
      transport_type: {
        type: String,
        enum: ['taxi', 'delivery', 'intercity', 'all'],
        default: 'taxi',
        trim: true,
      },
      applied_at: {
        type: Date,
        default: null,
      },
    },
    lastDriverLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number],
        default: undefined,
      },
      heading: {
        type: Number,
        default: null,
      },
      speed: {
        type: Number,
        default: null,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
    },
    messages: {
      type: [rideMessageSchema],
      default: [],
    },
    acceptedAt: {
      type: Date,
      default: null,
    },
    arrivedAt: {
      type: Date,
      default: null,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    // The other lifecycle timestamps were declared but this one was not, so
    // every cancellation time written to it — including the migrated ones — was
    // silently dropped by strict mode.
    cancelledAt: {
      type: Date,
      default: null,
    },
    // Why the ride was cancelled. The label is stored alongside the id so the
    // record still reads correctly if the reason is later reworded or removed
    // from the catalog. Migrated rides carry the label only.
    cancellationReason: {
      type: String,
      default: '',
      trim: true,
    },
    cancellationReasonId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiCancellationReason',
      default: null,
    },
    // Free text for the catch-all reason, which is otherwise unactionable.
    cancellationNote: {
      type: String,
      default: '',
      trim: true,
    },
    cancelledBy: {
      type: String,
      enum: ['user', 'driver', 'admin', 'system', ''],
      default: '',
    },
    // What was actually charged for this cancellation. SetPrice holds the rate;
    // this records the fee that was levied on a particular ride.
    cancellationFee: {
      amount: {
        type: Number,
        default: 0,
        min: 0,
      },
      chargedTo: {
        type: String,
        enum: ['user', 'driver', ''],
        default: '',
      },
      isPaid: {
        type: Boolean,
        default: false,
      },
    },
    feedback: {
      rating: {
        type: Number,
        default: null,
        min: 1,
        max: 5,
      },
      comment: {
        type: String,
        default: '',
        trim: true,
        maxlength: 500,
      },
      tipAmount: {
        type: Number,
        default: 0,
        min: 0,
      },
      tipPaymentId: {
        type: String,
        default: '',
        trim: true,
      },
      tipOrderId: {
        type: String,
        default: '',
        trim: true,
      },
      tipPaidAt: {
        type: Date,
        default: null,
      },
      submittedAt: {
        type: Date,
        default: null,
      },
    },
  },
  { timestamps: true },
);

rideSchema.index({ userId: 1, createdAt: -1 });
rideSchema.index({ driverId: 1, createdAt: -1 });
rideSchema.index({ status: 1, liveStatus: 1, scheduledAt: 1, createdAt: -1 });
rideSchema.index({ driverId: 1, scheduledAt: 1, status: 1, liveStatus: 1 });

export const Ride = mongoose.models.TaxiRide || mongoose.model('TaxiRide', rideSchema);
