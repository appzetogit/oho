// node --test src/modules/taxi/tripShare/__tests__/tripShareView.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { tripShareView } from '../tripShareView.js';

const ride = {
  status: 'ongoing', liveStatus: 'started', otp: '4321', fare: 99,
  userId: { name: 'Asha Patel', phone: '9000000001' },
  driverId: { name: 'Ravi Kumar', phone: '9000000002', vehicleNumber: 'OD01AB1234', vehicleType: 'bike' },
  pickupAddress: 'Station Road', dropAddress: 'Bus Stand',
  pickupLocation: { coordinates: [86.9, 21.5] }, dropLocation: { coordinates: [86.95, 21.52] },
  lastDriverLocation: { coordinates: [86.92, 21.51], updatedAt: new Date('2027-01-02T10:00:00Z') },
};

test('a live trip shows where the driver is', () => {
  const view = tripShareView(ride);
  assert.equal(view.active, true);
  assert.deepEqual(view.location, { lat: 21.51, lng: 86.92 });
  assert.equal(view.driver.vehicleNumber, 'OD01AB1234');
});

test('never leaks phone numbers, the PIN, the fare or full names', () => {
  const json = JSON.stringify(tripShareView(ride));
  for (const secret of ['9000000001', '9000000002', '4321', '99', 'Patel', 'Kumar']) assert.ok(!json.includes(secret), secret);
});

test('once the trip ends the link shows no position and no addresses', () => {
  for (const status of ['completed', 'cancelled']) {
    const view = tripShareView({ ...ride, status });
    assert.equal(view.active, false);
    assert.equal(view.location, undefined);
    assert.ok(!JSON.stringify(view).includes('Station Road'));
  }
  assert.equal(tripShareView(null).active, false);
  assert.equal(tripShareView({ ...ride, driverId: null, liveStatus: 'searching', status: 'searching' }).active, false);
});
