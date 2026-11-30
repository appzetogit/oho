import { appliesToDriver, parsePhones, phoneListProblem } from '../../milestones/services/milestoneRules.js';

/**
 * The rules for the company's per-ride top-up, with no database, so they can be
 * tested on their own. The rider's fare isn't involved: this is money the
 * company adds to the driver's wallet on top of what the rider paid.
 *
 *   Bike ₹20 a ride:   { amount_per_ride: 20, amount_per_km: 0, max_per_ride: 0 }
 *   Auto ₹5 + ₹3/km:   { amount_per_ride: 5, amount_per_km: 3, max_per_ride: 40 }
 */

const money = (value) => Math.max(0, Math.round((Number(value) || 0) * 100) / 100);

export const normalizeIncentiveSettings = (raw = {}) => ({
  enabled: Boolean(raw.enabled),
  rates: (Array.isArray(raw.rates) ? raw.rates : [])
    .filter((rate) => rate?.vehicleTypeId)
    .map((rate) => ({
      vehicleTypeId: String(rate.vehicleTypeId),
      amount_per_ride: money(rate.amount_per_ride),
      amount_per_km: money(rate.amount_per_km),
      max_per_ride: money(rate.max_per_ride),
    })),
  max_rides_per_driver_per_day: Math.floor(Math.max(0, Number(raw.max_rides_per_driver_per_day ?? 10) || 0)),
  min_distance_km: Math.max(0, Number(raw.min_distance_km ?? 1) || 0),
  only_driver_phones: parsePhones(raw.only_driver_phones),
  // Fake-ride guards. Drivers were booking rides from a second number (or
  // their own) and ending them on the spot to collect the per-ride amount.
  // Each can be switched off with 0.
  min_trip_minutes: Math.max(0, Number(raw.min_trip_minutes ?? 2) || 0),
  min_driven_share: Math.min(1, Math.max(0, Number(raw.min_driven_share ?? 0.3) || 0)),
  max_per_rider_per_driver_per_day: Math.floor(Math.max(0, Number(raw.max_per_rider_per_driver_per_day ?? 2) || 0)),
  // A rider account younger than this earns any one driver the incentive only
  // once. Fake accounts made for a friend or a second phone are reused with the
  // same driver; a genuine new customer rarely rides the same driver twice in
  // their first days. (A plain "no incentive for new accounts" rule was
  // measured on live data and would have blocked a third of genuine rides.)
  new_rider_days: Math.max(0, Number(raw.new_rider_days ?? 3) || 0),
  // Incentives paid in the last this-many days cannot be withdrawn yet, so a
  // fake ride spotted after the fact can still be taken back. They count
  // towards the balance for everything else (commission, going online).
  incentive_hold_days: Math.max(0, Number(raw.incentive_hold_days ?? 2) || 0),
  // A ride whose fraud score (rideRiskScore) reaches this earns nothing. 0 = off.
  max_risk_score: Math.max(0, Number(raw.max_risk_score ?? 60) || 0),
  // This many strikes within fraud_strike_window_days suspends a driver's
  // incentives until an admin clears them. 0 = never suspend.
  max_fraud_strikes: Math.floor(Math.max(0, Number(raw.max_fraud_strikes ?? 3) || 0)),
  fraud_strike_window_days: Math.max(1, Number(raw.fraud_strike_window_days ?? 30) || 30),
});

/**
 * Refusals that count as a strike: strong evidence of a deliberately fake
 * ride. Weaker ones (a GPS gap, a quick trip, a repeat rider) do not, so an
 * honest driver with a bad phone is never suspended for it.
 */
const STRIKE_REASON_PREFIXES = [
  'driver booked the ride from their own number',
  'fake GPS app was used on this ride',
  'high fraud risk',
];
export const isStrikeReason = (reason) =>
  STRIKE_REASON_PREFIXES.some((prefix) => String(reason || '').startsWith(prefix));

/** Why this driver's incentives are suspended, or '' if they are not. */
export const strikeSuspensionReason = (settings, strikeCount) =>
  settings.max_fraud_strikes > 0 && strikeCount >= settings.max_fraud_strikes
    ? `incentives suspended: ${strikeCount} fraud strikes in ${settings.fraud_strike_window_days} days`
    : '';

/**
 * Soft fraud signals, each worth points. None is proof alone: mobile networks
 * share public addresses between strangers, and auto drivers wait at stands
 * where riders walk up and book. Together they mark the pattern of a driver
 * booking themselves from a second phone at home.
 */
export const RISK_WEIGHTS = Object.freeze({
  // Rider and driver have paid with (or get paid to) the same UPI ID: almost
  // certainly one person, so this alone reaches the default threshold.
  same_payment_account: 60,
  same_network: 50, // booked and accepted from the same internet connection
  driver_at_pickup: 25, // driver was already at the pickup when they accepted
  new_rider_account: 15, // rider account younger than new_rider_days
  rider_only_uses_this_driver: 20, // 2+ rides, every one with this driver
});
const DRIVER_AT_PICKUP_METERS = 40;

export const rideRiskScore = ({
  settings,
  ride,
  riderCreatedAt = null,
  riderCompletedRides = 0,
  riderDistinctDrivers = 0,
  sharedPaymentAccount = false,
}) => {
  const signals = [];
  const fraud = ride?.fraudSignals || {};

  if (sharedPaymentAccount) signals.push('same_payment_account');
  if (fraud.bookingNetwork && fraud.bookingNetwork === fraud.acceptNetwork) signals.push('same_network');
  if (Number.isFinite(fraud.acceptDistanceMeters) && fraud.acceptDistanceMeters <= DRIVER_AT_PICKUP_METERS) {
    signals.push('driver_at_pickup');
  }
  if (settings.new_rider_days > 0 && riderCreatedAt && ride?.completedAt
    && new Date(ride.completedAt) - new Date(riderCreatedAt) < settings.new_rider_days * 24 * 60 * 60 * 1000) {
    signals.push('new_rider_account');
  }
  if (riderCompletedRides >= 2 && riderDistinctDrivers === 1) signals.push('rider_only_uses_this_driver');

  return { score: signals.reduce((sum, key) => sum + RISK_WEIGHTS[key], 0), signals };
};

/** Start of the hold window: incentives paid after this are not withdrawable. */
export const incentiveHoldStart = (holdDays, now = new Date()) =>
  holdDays > 0 ? new Date(now.getTime() - holdDays * 24 * 60 * 60 * 1000) : null;

/** What may be withdrawn now: the balance less incentives still on hold. */
export const withdrawableBalance = (balance, heldIncentive) =>
  Math.max(0, Math.round(((Number(balance) || 0) - Math.max(0, Number(heldIncentive) || 0)) * 100) / 100);

// Below this, tracked distance is GPS noise rather than a trip.
const MIN_DRIVEN_METERS = 200;
const lastTenDigits = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

/**
 * Why this ride looks fake, or '' if it doesn't. Checked for every ride,
 * including ones whose incentive was promised on the offer: a promise is for a
 * real trip, not for any ride that reaches "completed".
 *
 *   riderPhone       phone of the account that booked the ride
 *   riderCreatedAt   when that account was created
 *   pairPaidToday    incentives already paid today for this rider + driver
 *   pairPaidEver     incentives ever paid for this rider + driver
 */
export const fakeRideReason = ({
  settings,
  ride,
  driver,
  riderPhone = '',
  riderCreatedAt = null,
  pairPaidToday = 0,
  pairPaidEver = 0,
  riderCompletedRides = 0,
  riderDistinctDrivers = 0,
  sharedPaymentAccount = false,
}) => {
  const driverDigits = lastTenDigits(driver?.phone);
  if (driverDigits.length === 10 && driverDigits === lastTenDigits(riderPhone)) {
    return 'driver booked the ride from their own number';
  }

  // Android told the driver app its position came from a fake-GPS app.
  if (ride.mockLocationSeenAt) {
    return 'fake GPS app was used on this ride';
  }

  // Ended away from the drop point (the rider got off early). The trip is
  // real and still completes, but it is also the way round the drop-point
  // check, so it never earns the incentive. Not a strike.
  if (ride.endedEarlyAt) {
    return 'trip ended before the drop point';
  }

  if (settings.min_trip_minutes > 0 && ride.startedAt && ride.completedAt) {
    const minutes = (new Date(ride.completedAt) - new Date(ride.startedAt)) / 60000;
    if (minutes < settings.min_trip_minutes) return 'trip ended too quickly';
  }

  if (settings.min_driven_share > 0) {
    const booked = Math.max(0, Number(ride.estimatedDistanceMeters) || 0);
    const driven = Math.max(0, Number(ride.tripDistanceMeters) || 0);
    const needed = Math.max(MIN_DRIVEN_METERS, booked * settings.min_driven_share);
    if (driven < needed) return 'vehicle did not travel the trip';
  }

  if (settings.max_per_rider_per_driver_per_day > 0 && pairPaidToday >= settings.max_per_rider_per_driver_per_day) {
    return 'same rider and driver too often today';
  }

  if (settings.new_rider_days > 0 && riderCreatedAt && ride.completedAt && pairPaidEver >= 1) {
    const accountAgeMs = new Date(ride.completedAt) - new Date(riderCreatedAt);
    if (accountAgeMs < settings.new_rider_days * 24 * 60 * 60 * 1000) {
      return 'new rider account reused with the same driver';
    }
  }

  if (settings.max_risk_score > 0) {
    const risk = rideRiskScore({
      settings, ride, riderCreatedAt, riderCompletedRides, riderDistinctDrivers, sharedPaymentAccount,
    });
    if (risk.score >= settings.max_risk_score) {
      return `high fraud risk (${risk.score}: ${risk.signals.join(', ')})`;
    }
  }

  return '';
};

/** Why these settings can't be saved, or '' if they're fine. */
export const incentiveSettingsProblem = (settings, rawPhones) => {
  const phones = phoneListProblem('Only these drivers', rawPhones);
  if (phones) return phones;
  if (settings.enabled && !settings.rates.some((rate) => rate.amount_per_ride > 0 || rate.amount_per_km > 0)) {
    return 'Set an amount for at least one vehicle before switching this on';
  }
  return '';
};

export const incentiveAmount = (rate, distanceMeters) => {
  if (!rate) return 0;
  const km = Math.max(0, Number(distanceMeters) || 0) / 1000;
  const amount = rate.amount_per_ride + rate.amount_per_km * km;
  return money(rate.max_per_ride > 0 ? Math.min(amount, rate.max_per_ride) : amount);
};

/**
 * Should this completed ride earn the top-up? `paidToday` is how many this
 * driver has already had today. `reason` is what the admin sees when it doesn't.
 */
export const decideIncentive = ({ settings, ride, driver, paidToday = 0 }) => {
  const skip = (reason) => ({ pay: false, amount: 0, reason });

  if (String(ride.serviceType || 'ride') !== 'ride') return skip('not a normal ride');
  if (driver?.approve !== true || driver?.status !== 'approved' || driver?.deletedAt) return skip('driver not approved');
  if (!appliesToDriver(settings, driver.phone)) return skip('driver not on the test list');

  const rate = settings.rates.find((item) => item.vehicleTypeId === String(ride.vehicleTypeId || ''));
  const amount = incentiveAmount(rate, ride.estimatedDistanceMeters);
  if (amount <= 0) return skip('no amount set for this vehicle');

  if (settings.min_distance_km > 0
    && (Number(ride.estimatedDistanceMeters) || 0) < settings.min_distance_km * 1000) {
    return skip('ride too short');
  }
  if (settings.max_rides_per_driver_per_day > 0 && paidToday >= settings.max_rides_per_driver_per_day) {
    return skip('daily limit reached');
  }

  return { pay: true, amount, reason: '' };
};
