// node --test src/modules/taxi/user/services/__tests__/parcelRules.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { maxParcelWeightKg, parcelFare, parcelWeightKg, parcelWeightProblem } from '../parcelRules.js';

const bike = { name: 'Bike Parcel', icon_types: 'bike' };
const auto = { name: 'Auto Parcel', icon_types: 'auto' };

test('reads every weight the app sends', () => {
  assert.equal(parcelWeightKg('Under 1 kg'), 1);
  assert.equal(parcelWeightKg('10 - 20 kg'), 20);
  assert.ok(parcelWeightKg('Over 20 kg') > 20);
  assert.equal(parcelWeightKg('3 kg'), 3);
  assert.equal(parcelWeightKg('500 g'), 0.5);
  assert.equal(parcelWeightKg('small box'), null);
});

test('a bike takes up to 20 kg; an auto has no limit until one is set', () => {
  assert.equal(parcelWeightProblem(bike, '10 - 20 kg'), '');
  assert.match(parcelWeightProblem(bike, 'Over 20 kg'), /^Bike Parcel carries parcels up to 20 kg/);
  assert.match(parcelWeightProblem(bike, '25'), /up to 20 kg/);
  assert.equal(parcelWeightProblem(auto, 'Over 20 kg'), '');
  assert.equal(maxParcelWeightKg({ ...bike, max_parcel_weight_kg: 10 }), 10);
  assert.match(parcelWeightProblem({ ...auto, max_parcel_weight_kg: 100 }, '120 kg'), /up to 100 kg/);
  assert.equal(parcelWeightProblem(bike, 'small box'), '');
});

test('price: base covers the first km, then per km, plus tax', () => {
  const rates = { delivery_distance_pricing: { enabled: true, base_price: 30, free_distance: 2, distance_price: 10 } };
  assert.equal(parcelFare(rates, 1.5).total, 30);
  assert.equal(parcelFare(rates, 5).total, 60);
  assert.deepEqual(parcelFare({ ...rates, service_tax: 5 }, 5), {
    distanceKm: 5, baseDistanceKm: 2, subtotal: 60, serviceTaxPercentage: 5, serviceTaxAmount: 3, total: 63,
  });
  assert.equal(parcelFare({}, 5).total, 0);
});
