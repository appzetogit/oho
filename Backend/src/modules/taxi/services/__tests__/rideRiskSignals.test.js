// node --test src/modules/taxi/services/__tests__/rideRiskSignals.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'test';

const { clientIpFromHeaders, networkKeyOf } = await import('../rideRiskSignals.js');

test('IPv4 is compared as the full address', () => {
  assert.equal(networkKeyOf('49.36.10.20'), '49.36.10.20');
  assert.equal(networkKeyOf('::ffff:49.36.10.20'), '49.36.10.20');
});

test('IPv6 is compared by its /64 prefix: one home, different devices', () => {
  const phoneA = networkKeyOf('2409:40e1:1a:7b2c:1111:2222:3333:4444');
  const phoneB = networkKeyOf('2409:40e1:1a:7b2c:aaaa:bbbb:cccc:dddd');
  assert.equal(phoneA, '2409:40e1:1a:7b2c::/64');
  assert.equal(phoneA, phoneB);
  // Compressed form expands to the same prefix.
  assert.equal(networkKeyOf('2409:40e1:1a:7b2c::1'), '2409:40e1:1a:7b2c::/64');
  assert.notEqual(networkKeyOf('2409:40e1:1a:9999::1'), phoneA);
});

test('local, private and missing addresses never count', () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.4', '172.20.0.1', '::1', 'unknown', '', undefined, 'garbage']) {
    assert.equal(networkKeyOf(ip), '', String(ip));
  }
});

test("client address prefers nginx's X-Real-IP over the client-writable X-Forwarded-For", () => {
  assert.equal(clientIpFromHeaders({ 'x-real-ip': '49.36.10.20', 'x-forwarded-for': '1.1.1.1, 49.36.10.20' }), '49.36.10.20');
  assert.equal(clientIpFromHeaders({ 'x-forwarded-for': '49.36.10.20, 10.0.0.1' }), '49.36.10.20');
  assert.equal(clientIpFromHeaders({}, '127.0.0.1'), '127.0.0.1');
});
