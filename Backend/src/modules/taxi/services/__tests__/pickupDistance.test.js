// node --test src/modules/taxi/services/__tests__/pickupDistance.test.js
//
// Guards the 5 Dec 2026 fix: drivers were offered rides "1.4 km away" (straight
// line) that were 4.3 km by road, and dispatch picked "nearest" by straight
// line. These tests pin road-first ranking, the detour cut-off, and the
// fall-back to the straight line when the router is down.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROAD_DETOUR_LIMIT,
  assessAcceptDistance,
  distanceBetweenCoordsMeters,
  rankDriversByRoad,
  resolvePickupLegs,
} from '../pickupDistance.js';
import { clearRoadDistanceCache, resolveRoadDistancesTo } from '../routingService.js';

const PICKUP = [86.93, 21.494];
const ride = { _id: 'r1', pickupLocation: { coordinates: PICKUP } };
const driver = (id, coordinates) => ({ _id: id, location: { coordinates } });

// Across the river: closest in a straight line, longest by road.
const acrossRiver = driver('river', [86.9255, 21.5050]);
const sameSide = driver('near', [86.9420, 21.4810]);

const roadTable = (byId) => async ({ origins }) =>
  origins.map((point) => {
    const match = Object.entries(byId).find(([, value]) => value.at === point);
    return match ? match[1].leg : null;
  });

test('the straight-line nearest driver is ranked behind a driver who is nearer by road', async () => {
  const resolveRoad = roadTable({
    river: { at: acrossRiver.location.coordinates, leg: { distanceMeters: 4300, durationMinutes: 13 } },
    near: { at: sameSide.location.coordinates, leg: { distanceMeters: 2100, durationMinutes: 6 } },
  });
  assert.ok(
    distanceBetweenCoordsMeters(acrossRiver.location.coordinates, PICKUP)
      < distanceBetweenCoordsMeters(sameSide.location.coordinates, PICKUP),
    'fixture: river driver must be closer as the crow flies',
  );

  const legs = await resolvePickupLegs(ride, [acrossRiver, sameSide], { resolveRoad });
  const { drivers, dropped } = rankDriversByRoad({ drivers: [acrossRiver, sameSide], legs, radiusMeters: 3000 });

  assert.deepEqual(drivers.map((d) => d._id), ['near', 'river']);
  assert.equal(dropped.length, 0);
});

test('a driver whose road distance is a real detour beyond the radius is not offered the ride', async () => {
  const radius = 2500;
  const resolveRoad = roadTable({
    river: { at: acrossRiver.location.coordinates, leg: { distanceMeters: radius * ROAD_DETOUR_LIMIT + 1, durationMinutes: 13 } },
    near: { at: sameSide.location.coordinates, leg: { distanceMeters: 2100, durationMinutes: 6 } },
  });
  const legs = await resolvePickupLegs(ride, [acrossRiver, sameSide], { resolveRoad });
  const { drivers, dropped } = rankDriversByRoad({ drivers: [acrossRiver, sameSide], legs, radiusMeters: radius });

  assert.deepEqual(drivers.map((d) => d._id), ['near']);
  assert.deepEqual(dropped.map(({ driver: d }) => d._id), ['river']);
});

test('ordinary road detours (within the limit) are kept', async () => {
  const radius = 3000;
  const resolveRoad = roadTable({
    near: { at: sameSide.location.coordinates, leg: { distanceMeters: radius * ROAD_DETOUR_LIMIT, durationMinutes: 9 } },
  });
  const legs = await resolvePickupLegs(ride, [sameSide], { resolveRoad });
  assert.equal(rankDriversByRoad({ drivers: [sameSide], legs, radiusMeters: radius }).drivers.length, 1);
});

test('router down: everyone is kept, marked straight-line, in straight-line order', async () => {
  const legs = await resolvePickupLegs(ride, [sameSide, acrossRiver], { resolveRoad: async () => null });

  assert.equal(legs.get('river').source, 'straight');
  assert.equal(legs.get('river').durationMinutes, null);
  const { drivers, dropped } = rankDriversByRoad({ drivers: [sameSide, acrossRiver], legs, radiusMeters: 500 });
  assert.equal(dropped.length, 0, 'never drop on a guess');
  assert.deepEqual(drivers.map((d) => d._id), ['river', 'near']);
});

test('router throwing is treated like router down', async () => {
  const legs = await resolvePickupLegs(ride, [sameSide], {
    resolveRoad: async () => { throw new Error('boom'); },
  });
  assert.equal(legs.get('near').source, 'straight');
});

test('a driver with no GPS position goes to the back, not dropped', async () => {
  const noGps = { _id: 'nogps', location: null };
  const legs = await resolvePickupLegs(ride, [noGps, sameSide], { resolveRoad: async () => null });
  const { drivers } = rankDriversByRoad({ drivers: [noGps, sameSide], legs, radiusMeters: 3000 });
  assert.deepEqual(drivers.map((d) => d._id), ['near', 'nogps']);
});

test('road lookups are cached per driver→pickup pair and partial failures keep cached answers', async () => {
  clearRoadDistanceCache();
  let calls = 0;
  const okFetch = async (url) => {
    calls += 1;
    const sources = new URL(url).searchParams.get('sources').split(';');
    return {
      ok: true,
      json: async () => ({
        code: 'Ok',
        distances: sources.map((_, i) => [1000 * (i + 1)]),
        durations: sources.map((_, i) => [120 * (i + 1)]),
      }),
    };
  };

  const first = await resolveRoadDistancesTo({ origins: [sameSide.location.coordinates], destination: PICKUP, fetchImpl: okFetch });
  assert.deepEqual(first, [{ distanceMeters: 1000, durationMinutes: 2 }]);

  // Same pair again: served from cache, no new request.
  await resolveRoadDistancesTo({ origins: [sameSide.location.coordinates], destination: PICKUP, fetchImpl: okFetch });
  assert.equal(calls, 1);

  // Router now down: cached driver still has a road figure, the new one gets null.
  const down = async () => { throw new Error('down'); };
  const mixed = await resolveRoadDistancesTo({
    origins: [sameSide.location.coordinates, acrossRiver.location.coordinates],
    destination: PICKUP,
    fetchImpl: down,
  });
  assert.deepEqual(mixed[0], { distanceMeters: 1000, durationMinutes: 2 });
  assert.equal(mixed[1], null);
});

test('a slow router is abandoned at the timeout', async () => {
  clearRoadDistanceCache();
  const slow = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const started = Date.now();
  const result = await resolveRoadDistancesTo({
    origins: [sameSide.location.coordinates],
    destination: PICKUP,
    timeoutMs: 50,
    fetchImpl: slow,
  });
  assert.equal(result, null);
  assert.ok(Date.now() - started < 1000);
});

// 7 Dec 2026: offered on a two-hour-old position, the driver's phone sent its
// real position 45 km away three seconds before they tapped accept.
test('accept is refused when the driver turns out to be far away (straight line, no router needed)', async () => {
  let routerCalls = 0;
  const farAway = driver('far', [86.7345267, 21.1243033]);
  const result = await assessAcceptDistance({
    ride, driver: farAway, radiusMeters: 3000,
    resolveRoad: async () => { routerCalls += 1; return null; },
  });
  assert.equal(result.tooFar, true);
  assert.equal(result.source, 'straight');
  assert.ok(result.distanceMeters > 40000);
  assert.equal(routerCalls, 0);
});

test('accept is refused when the road is a real detour even if the straight line is short', async () => {
  const result = await assessAcceptDistance({
    ride, driver: acrossRiver, radiusMeters: 2000,
    resolveRoad: async () => [{ distanceMeters: 4300, durationMinutes: 13 }],
  });
  assert.equal(result.tooFar, true);
  assert.equal(result.source, 'road');
  assert.equal(result.limitMeters, 3000);
});

test('accept goes through for a nearby driver', async () => {
  const result = await assessAcceptDistance({
    ride, driver: sameSide, radiusMeters: 3000,
    resolveRoad: async () => [{ distanceMeters: 2100, durationMinutes: 6 }],
  });
  assert.equal(result.tooFar, false);
});

test('accept is never refused on a guess: router down, no position, or no radius', async () => {
  const routerDown = await assessAcceptDistance({ ride, driver: acrossRiver, radiusMeters: 2000, resolveRoad: async () => { throw new Error('down'); } });
  assert.equal(routerDown.tooFar, false);
  const noGps = await assessAcceptDistance({ ride, driver: { _id: 'x', location: null }, radiusMeters: 2000, resolveRoad: async () => null });
  assert.equal(noGps.tooFar, false);
  const noRadius = await assessAcceptDistance({ ride, driver: driver('far', [86.7345, 21.1243]), radiusMeters: null });
  assert.equal(noRadius.tooFar, false);
});
