// node --test src/modules/taxi/services/__tests__/tokenService.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'test';
process.env.JWT_EXPIRES_IN = '7d';
delete process.env.JWT_APP_EXPIRES_IN;
const { signAccessToken, verifyAccessToken } = await import('../tokenService.js');
const days = (role) => { const p = verifyAccessToken(signAccessToken({ sub: 'x', role })); return (p.exp - p.iat) / 86400; };

test('riders and drivers stay signed in 180 days; everyone else keeps the short login', () => {
  assert.equal(days('user'), 180);
  assert.equal(days('driver'), 180);
  for (const role of ['admin', 'owner', 'service_center']) assert.equal(days(role), 7);
});
