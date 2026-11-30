import mongoose from 'mongoose';

/**
 * The company's per-ride top-up for drivers. A single document, edited from the
 * admin panel, and off until an admin switches it on.
 *
 * `startsAt` is stamped every time it's switched on, and only rides completed
 * after it earn, so turning it on never pays for rides from before.
 */
const rideIncentiveSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'ride_incentive', unique: true },
    enabled: { type: Boolean, default: false },
    rates: {
      type: [
        new mongoose.Schema(
          {
            vehicleTypeId: { type: String, required: true },
            amount_per_ride: { type: Number, default: 0, min: 0 },
            amount_per_km: { type: Number, default: 0, min: 0 },
            max_per_ride: { type: Number, default: 0, min: 0 },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    max_rides_per_driver_per_day: { type: Number, default: 10, min: 0 },
    min_distance_km: { type: Number, default: 1, min: 0 },
    only_driver_phones: { type: [String], default: [] },
    // Fake-ride guards (see fakeRideReason). 0 switches each one off.
    min_trip_minutes: { type: Number, default: 2, min: 0 },
    min_driven_share: { type: Number, default: 0.3, min: 0, max: 1 },
    max_per_rider_per_driver_per_day: { type: Number, default: 2, min: 0 },
    new_rider_days: { type: Number, default: 3, min: 0 },
    incentive_hold_days: { type: Number, default: 2, min: 0 },
    max_risk_score: { type: Number, default: 60, min: 0 },
    max_fraud_strikes: { type: Number, default: 3, min: 0 },
    fraud_strike_window_days: { type: Number, default: 30, min: 1 },
    startsAt: { type: Date, default: null },
    updatedBy: { type: String, default: '' },
  },
  { timestamps: true },
);

export const RideIncentiveSettings = mongoose.models.TaxiRideIncentiveSettings
  || mongoose.model('TaxiRideIncentiveSettings', rideIncentiveSettingsSchema);
