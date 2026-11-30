// node --test src/modules/taxi/rideIncentives/__tests__/incentiveRules.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decideIncentive,
  fakeRideReason,
  incentiveAmount,
  incentiveHoldStart,
  incentiveSettingsProblem,
  isStrikeReason,
  normalizeIncentiveSettings,
  rideRiskScore,
  strikeSuspensionReason,
  withdrawableBalance,
} from '../services/incentiveRules.js';

const BIKE = 'bike-id';
const settings = (extra = {}) => normalizeIncentiveSettings({
  enabled: true,
  rates: [{ vehicleTypeId: BIKE, amount_per_ride: 20 }],
  ...extra,
});
const driver = { phone: '9000000001', approve: true, status: 'approved', deletedAt: null };
const ride = { serviceType: 'ride', vehicleTypeId: BIKE, estimatedDistanceMeters: 3000 };

test('flat amount per ride ignores distance', () => {
  assert.equal(incentiveAmount({ amount_per_ride: 20, amount_per_km: 0, max_per_ride: 0 }, 3000), 20);
  assert.equal(incentiveAmount({ amount_per_ride: 20, amount_per_km: 0, max_per_ride: 0 }, 30000), 20);
});

test('per km, and flat plus per km, respect the ceiling', () => {
  assert.equal(incentiveAmount({ amount_per_ride: 0, amount_per_km: 8, max_per_ride: 0 }, 2500), 20);
  assert.equal(incentiveAmount({ amount_per_ride: 5, amount_per_km: 3, max_per_ride: 0 }, 2000), 11);
  assert.equal(incentiveAmount({ amount_per_ride: 0, amount_per_km: 8, max_per_ride: 30 }, 10000), 30);
  assert.equal(incentiveAmount(undefined, 2000), 0);
});

test('defaults are the agreed limits', () => {
  const s = normalizeIncentiveSettings({});
  assert.equal(s.enabled, false);
  assert.equal(s.max_rides_per_driver_per_day, 10);
  assert.equal(s.min_distance_km, 1);
});

test('a qualifying ride pays', () => {
  assert.deepEqual(decideIncentive({ settings: settings(), ride, driver }), { pay: true, amount: 20, reason: '' });
});

test('rides that do not qualify say why', () => {
  const reason = (args) => decideIncentive({ settings: settings(), ride, driver, ...args }).reason;
  assert.equal(reason({ ride: { ...ride, estimatedDistanceMeters: 999 } }), 'ride too short');
  assert.equal(decideIncentive({ settings: settings(), ride: { ...ride, estimatedDistanceMeters: 1000 }, driver }).pay, true);
  assert.equal(reason({ paidToday: 10 }), 'daily limit reached');
  assert.equal(decideIncentive({ settings: settings(), ride, driver, paidToday: 9 }).pay, true);
  assert.equal(reason({ ride: { ...ride, vehicleTypeId: 'auto-id' } }), 'no amount set for this vehicle');
  assert.equal(reason({ ride: { ...ride, serviceType: 'parcel' } }), 'not a normal ride');
  assert.equal(reason({ driver: { ...driver, approve: false } }), 'driver not approved');
  assert.equal(reason({ driver: { ...driver, deletedAt: new Date() } }), 'driver not approved');
});

test('limits can be turned off with 0', () => {
  const open = settings({ max_rides_per_driver_per_day: 0, min_distance_km: 0 });
  assert.equal(decideIncentive({ settings: open, ride: { ...ride, estimatedDistanceMeters: 10 }, driver, paidToday: 999 }).pay, true);
});

test('test list limits who earns', () => {
  const only = settings({ only_driver_phones: '9000000002' });
  assert.equal(decideIncentive({ settings: only, ride, driver }).reason, 'driver not on the test list');
  assert.equal(decideIncentive({ settings: only, ride, driver: { ...driver, phone: '9000000002' } }).pay, true);
});

const realTrip = {
  ...ride,
  tripDistanceMeters: 2800,
  startedAt: new Date('2026-11-30T10:00:00Z'),
  completedAt: new Date('2026-11-30T10:09:00Z'),
};

test('a real trip is not flagged', () => {
  assert.equal(fakeRideReason({ settings: settings(), ride: realTrip, driver, riderPhone: '9000000099' }), '');
});

test('fake-ride guards say why', () => {
  const reason = (args) => fakeRideReason({ settings: settings(), ride: realTrip, driver, riderPhone: '9000000099', ...args });
  // Booked from the driver's own number, with or without country code.
  assert.equal(reason({ riderPhone: '+91 90000 00001' }), 'driver booked the ride from their own number');
  // Started and ended within a minute.
  assert.equal(reason({ ride: { ...realTrip, completedAt: new Date('2026-11-30T10:01:00Z') } }), 'trip ended too quickly');
  // Never moved: the pattern in the live data (0 km driven, booked 2.7 km).
  assert.equal(reason({ ride: { ...realTrip, tripDistanceMeters: 0 } }), 'vehicle did not travel the trip');
  // 30% of 3 km is 900 m.
  assert.equal(reason({ ride: { ...realTrip, tripDistanceMeters: 899 } }), 'vehicle did not travel the trip');
  assert.equal(reason({ ride: { ...realTrip, tripDistanceMeters: 900 } }), '');
  // A tiny booked distance still needs 200 m on the ground.
  assert.equal(reason({ ride: { ...realTrip, estimatedDistanceMeters: 100, tripDistanceMeters: 150 } }), 'vehicle did not travel the trip');
  // Third paid ride today between the same rider and driver.
  assert.equal(reason({ pairPaidToday: 2 }), 'same rider and driver too often today');
  assert.equal(reason({ pairPaidToday: 1 }), '');
});

test('fake-ride guards can be turned off with 0', () => {
  const off = settings({ min_trip_minutes: 0, min_driven_share: 0, max_per_rider_per_driver_per_day: 0 });
  const fake = { ...realTrip, tripDistanceMeters: 0, completedAt: realTrip.startedAt };
  assert.equal(fakeRideReason({ settings: off, ride: fake, driver, riderPhone: '9000000099', pairPaidToday: 50 }), '');
  // Booking your own ride is never allowed.
  assert.equal(fakeRideReason({ settings: off, ride: fake, driver, riderPhone: '9000000001' }), 'driver booked the ride from their own number');
});

test('a ride where the app reported fake GPS earns nothing, even with guards off', () => {
  const off = settings({ min_trip_minutes: 0, min_driven_share: 0, max_per_rider_per_driver_per_day: 0, new_rider_days: 0 });
  assert.equal(
    fakeRideReason({ settings: off, ride: { ...realTrip, mockLocationSeenAt: new Date() }, driver, riderPhone: '9000000099' }),
    'fake GPS app was used on this ride',
  );
});

test('a new rider account earns a driver the incentive only once', () => {
  const day = 24 * 60 * 60 * 1000;
  const reason = (args) => fakeRideReason({ settings: settings(), ride: realTrip, driver, riderPhone: '9000000099', ...args });
  const oneDayOld = new Date(realTrip.completedAt.getTime() - day);
  // First ride together: fine, a new customer is welcome.
  assert.equal(reason({ riderCreatedAt: oneDayOld, pairPaidEver: 0 }), '');
  // Same fresh account back with the same driver: refused.
  assert.equal(reason({ riderCreatedAt: oneDayOld, pairPaidEver: 1, pairPaidToday: 1 }), 'new rider account reused with the same driver');
  // Once the account is 3 days old, repeats are normal.
  const fourDaysOld = new Date(realTrip.completedAt.getTime() - 4 * day);
  assert.equal(reason({ riderCreatedAt: fourDaysOld, pairPaidEver: 5 }), '');
  // Switched off with 0.
  assert.equal(fakeRideReason({
    settings: settings({ new_rider_days: 0 }), ride: realTrip, driver, riderPhone: '9000000099', riderCreatedAt: oneDayOld, pairPaidEver: 3,
  }), '');
});

test('recent incentives are held back from withdrawal', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  assert.equal(normalizeIncentiveSettings({}).incentive_hold_days, 2);
  assert.equal(incentiveHoldStart(2, now).toISOString(), '2026-11-28T12:00:00.000Z');
  assert.equal(incentiveHoldStart(0, now), null);
  // ₹320 balance with ₹228 of this week's incentives on hold.
  assert.equal(withdrawableBalance(320, 228), 92);
  // Spent below the held amount (commission came off it): nothing to withdraw.
  assert.equal(withdrawableBalance(100, 228), 0);
  assert.equal(withdrawableBalance(150, 0), 150);
});

test('fraud score adds up soft signals; one alone never blocks', () => {
  const day = 24 * 60 * 60 * 1000;
  const s = settings();
  const score = (ride, extra = {}) => rideRiskScore({ settings: s, ride: { ...realTrip, ...ride }, ...extra });
  const homeWifi = { bookingNetwork: '49.36.10.20', acceptNetwork: '49.36.10.20' };

  assert.deepEqual(score({}), { score: 0, signals: [] });
  // Same connection alone (could be a shared mobile network): 50, below 60.
  assert.equal(score({ fraudSignals: homeWifi }).score, 50);
  assert.equal(fakeRideReason({ settings: s, ride: { ...realTrip, fraudSignals: homeWifi }, driver, riderPhone: '9000000099' }), '');
  // Driver waiting at a stand where a regular rider walks up: 25, fine.
  assert.equal(score({ fraudSignals: { acceptDistanceMeters: 15 } }).score, 25);
  // The self-booking pattern: same Wi-Fi + driver already at the "pickup".
  const atHome = { ...homeWifi, acceptDistanceMeters: 10 };
  assert.deepEqual(score({ fraudSignals: atHome }), { score: 75, signals: ['same_network', 'driver_at_pickup'] });
  assert.match(
    fakeRideReason({ settings: s, ride: { ...realTrip, fraudSignals: atHome }, driver, riderPhone: '9000000099' }),
    /^high fraud risk \(75: same_network, driver_at_pickup\)$/,
  );
  // Fresh account that only ever rides this one driver, met at the pickup.
  const fresh = new Date(realTrip.completedAt.getTime() - day);
  assert.equal(score({ fraudSignals: { acceptDistanceMeters: 5 } }, {
    riderCreatedAt: fresh, riderCompletedRides: 3, riderDistinctDrivers: 1,
  }).score, 60);
  // Different networks never count, nor do missing ones.
  assert.equal(score({ fraudSignals: { bookingNetwork: '1.2.3.4', acceptNetwork: '5.6.7.8' } }).score, 0);
  assert.equal(score({ fraudSignals: { bookingNetwork: '', acceptNetwork: '' } }).score, 0);
  // Switched off with 0.
  assert.equal(fakeRideReason({ settings: settings({ max_risk_score: 0 }), ride: { ...realTrip, fraudSignals: atHome }, driver, riderPhone: '9000000099' }), '');
});

test('a rider and driver sharing a UPI ID is enough on its own', () => {
  const s = settings();
  assert.deepEqual(rideRiskScore({ settings: s, ride: realTrip, sharedPaymentAccount: true }), {
    score: 60, signals: ['same_payment_account'],
  });
  assert.equal(
    fakeRideReason({ settings: s, ride: realTrip, driver, riderPhone: '9000000099', sharedPaymentAccount: true }),
    'high fraud risk (60: same_payment_account)',
  );
});

test('a trip ended before the drop point earns nothing, but is not a strike', () => {
  const off = settings({ min_trip_minutes: 0, min_driven_share: 0, max_per_rider_per_driver_per_day: 0, new_rider_days: 0, max_risk_score: 0 });
  const reason = fakeRideReason({ settings: off, ride: { ...realTrip, endedEarlyAt: new Date() }, driver, riderPhone: '9000000099' });
  assert.equal(reason, 'trip ended before the drop point');
  assert.equal(isStrikeReason(reason), false);
  // The admin close of the stuck ride used this wording; also not a strike.
  assert.equal(isStrikeReason('trip ended before the drop point (closed by admin)'), false);
});

test('only strong fraud evidence counts as a strike', () => {
  assert.equal(isStrikeReason('driver booked the ride from their own number'), true);
  assert.equal(isStrikeReason('fake GPS app was used on this ride'), true);
  assert.equal(isStrikeReason('high fraud risk (75: same_network, driver_at_pickup)'), true);
  // Could be an honest driver with a bad phone or a short trip.
  assert.equal(isStrikeReason('vehicle did not travel the trip'), false);
  assert.equal(isStrikeReason('trip ended too quickly'), false);
  assert.equal(isStrikeReason('same rider and driver too often today'), false);
  assert.equal(isStrikeReason(''), false);
});

test('three strikes in the window suspends incentives', () => {
  const s = settings();
  assert.equal(s.max_fraud_strikes, 3);
  assert.equal(strikeSuspensionReason(s, 2), '');
  assert.equal(strikeSuspensionReason(s, 3), 'incentives suspended: 3 fraud strikes in 30 days');
  assert.equal(strikeSuspensionReason(settings({ max_fraud_strikes: 0 }), 50), '');
});

test('fake-ride guard defaults', () => {
  const s = normalizeIncentiveSettings({});
  assert.equal(s.min_trip_minutes, 2);
  assert.equal(s.min_driven_share, 0.3);
  assert.equal(s.max_per_rider_per_driver_per_day, 2);
  assert.equal(s.new_rider_days, 3);
});

test('bad settings are refused', () => {
  assert.match(incentiveSettingsProblem(normalizeIncentiveSettings({ enabled: true }), ''), /at least one vehicle/);
  assert.equal(incentiveSettingsProblem(normalizeIncentiveSettings({ enabled: false }), ''), '');
  assert.match(incentiveSettingsProblem(settings(), '900000'), /invalid phone number/);
  assert.equal(incentiveSettingsProblem(settings(), '9000000001'), '');
});
