// node --test src/modules/taxi/rideIncentives/__tests__/newRiderOfferRules.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  newRiderOfferForRide,
  newRiderOfferTopUp,
  normalizeNewRiderOfferSettings,
} from '../services/newRiderOfferRules.js';

const BIKE = 'bike-id';
const on = (extra = {}) => normalizeNewRiderOfferSettings({ enabled: true, offer_price: 9, rides_per_customer: 3, ...extra });
const booking = (extra = {}) => ({ settings: on(), completedRides: 0, normalFare: 40, vehicleTypeId: BIKE, ...extra });

test('off by default', () => {
  const s = normalizeNewRiderOfferSettings({});
  assert.equal(s.enabled, false);
  assert.equal(s.offer_price, 9);
  assert.equal(s.rides_per_customer, 3);
  assert.equal(newRiderOfferForRide(booking({ settings: s })), null);
});

test('a new number gets the offer on each of its first rides, then not', () => {
  assert.deepEqual(newRiderOfferForRide(booking()), { price: 9, normalFare: 40, rideNumber: 1, ridesPerCustomer: 3 });
  assert.equal(newRiderOfferForRide(booking({ completedRides: 2 })).rideNumber, 3);
  assert.equal(newRiderOfferForRide(booking({ completedRides: 3 })), null);
  assert.equal(newRiderOfferForRide(booking({ completedRides: 40 })), null);
});

test('admin sets price and count', () => {
  const five = on({ offer_price: 7, rides_per_customer: 5 });
  assert.equal(newRiderOfferForRide(booking({ settings: five, completedRides: 4 })).price, 7);
  assert.equal(newRiderOfferForRide(booking({ settings: five, completedRides: 5 })), null);
});

test('never applies when it would not be cheaper', () => {
  assert.equal(newRiderOfferForRide(booking({ normalFare: 9 })), null);
  assert.equal(newRiderOfferForRide(booking({ normalFare: 8 })), null);
  assert.equal(newRiderOfferForRide(booking({ normalFare: 9.5 })).price, 9);
});

test('not for parcels, bidding, promo codes or subscriptions', () => {
  assert.equal(newRiderOfferForRide(booking({ serviceType: 'parcel' })), null);
  assert.equal(newRiderOfferForRide(booking({ serviceType: 'intercity' })), null);
  assert.equal(newRiderOfferForRide(booking({ negotiation: 'user_increment_only' })), null);
  assert.equal(newRiderOfferForRide(booking({ hasPromo: true })), null);
  assert.equal(newRiderOfferForRide(booking({ hasSubscription: true })), null);
});

test('can be limited to some vehicles', () => {
  const bikeOnly = on({ vehicle_type_ids: [BIKE] });
  assert.ok(newRiderOfferForRide(booking({ settings: bikeOnly })));
  assert.equal(newRiderOfferForRide(booking({ settings: bikeOnly, vehicleTypeId: 'auto-id' })), null);
});

test('the driver is topped up to the normal fare', () => {
  assert.equal(newRiderOfferTopUp({ normalFare: 40, price: 9 }), 31);
  assert.equal(newRiderOfferTopUp({ normalFare: 9, price: 9 }), 0);
  assert.equal(newRiderOfferTopUp({ normalFare: 5, price: 9 }), 0);
});
