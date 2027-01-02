// node --test src/modules/taxi/updates/__tests__/updateRules.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUpdate, visibleUpdatesFilter } from '../updateRules.js';

test('tidies input and fills defaults', () => {
  const item = normalizeUpdate({ title: '  New year  ', kind: 'weird', audience: 'nobody' });
  assert.equal(item.title, 'New year');
  assert.deepEqual([item.kind, item.audience, item.active, item.startsAt, item.endsAt], ['update', 'both', true, null, null]);
});

test('refuses what cannot be published', () => {
  assert.throws(() => normalizeUpdate({ title: ' ' }), /Title is required/);
  assert.throws(() => normalizeUpdate({ title: 'x', imageUrl: 'javascript:alert(1)' }), /uploaded image/);
  assert.throws(() => normalizeUpdate({ title: 'x', startsAt: '2027-02-02', endsAt: '2027-02-01' }), /must be later/);
  assert.throws(() => normalizeUpdate({ title: 'x', startsAt: 'soon' }), /not a valid date/);
});

test('each app sees its own items and the shared ones', () => {
  const filter = visibleUpdatesFilter('driver');
  assert.deepEqual(filter.audience, { $in: ['driver', 'both'] });
  assert.equal(filter.active, true);
});
