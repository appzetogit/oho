// node --test src/modules/taxi/services/__tests__/selfBookingGuard.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'test';

const { isSamePhone, assertNotSelfBooking } = await import('../selfBookingGuard.js');

test('same number in any format is the same phone', () => {
  assert.equal(isSamePhone('9348196761', '+91 93481 96761'), true);
  assert.equal(isSamePhone('919348196761', '9348196761'), true);
  assert.equal(isSamePhone('9348196761', '9078095753'), false);
});

test('missing or short numbers never match', () => {
  assert.equal(isSamePhone('', ''), false);
  assert.equal(isSamePhone(undefined, null), false);
  assert.equal(isSamePhone('12345', '12345'), false);
});

test('a driver cannot accept a ride booked from their own number', async () => {
  const ride = { userId: { _id: 'u1', phone: '+919348196761' } };
  await assert.rejects(
    assertNotSelfBooking(ride, { phone: '9348196761' }),
    /booked from your own phone number/,
  );
  await assert.doesNotReject(assertNotSelfBooking(ride, { phone: '9078095753' }));
});
