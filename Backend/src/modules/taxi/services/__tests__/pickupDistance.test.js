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
  headingToStore,
  usableHeading,
  distanceBetweenCoordsMeters,
  nearestDriversByRoad,
  rankDriversByRoad,
  resolvePickupLegs,
} from '../pickupDistance.js';
import { clearRoadDistanceCache, loadRoadRoute, resolveRoadDistancesTo } from '../routingService.js';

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
  assert.deepEqual(first, [{ distanceMeters: 1000, durationMinutes: 2, provider: 'osrm' }]);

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
  assert.deepEqual(mixed[0], { distanceMeters: 1000, durationMinutes: 2, provider: 'osrm' });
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

// 8 Dec 2026: OSRM said 3.0 km / 4 min to a pickup, Google Maps 4.6 km / 15 min.
// With a Google key set, distances come from Google; OSRM is only the fallback.
const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

test('with a Google key, pickup distances come from Google Routes (key in a header, not the URL)', async () => {
  clearRoadDistanceCache();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    // Google leaves out originIndex when it is 0.
    return jsonResponse([
      { destinationIndex: 0, status: {}, condition: 'ROUTE_EXISTS', distanceMeters: 4600, duration: '900s' },
      { originIndex: 1, destinationIndex: 0, status: {}, condition: 'ROUTE_NOT_FOUND' },
    ]);
  };
  const result = await resolveRoadDistancesTo({
    origins: [sameSide.location.coordinates, acrossRiver.location.coordinates],
    destination: PICKUP,
    apiKey: 'test-key',
    fetchImpl,
  });

  assert.deepEqual(result, [{ distanceMeters: 4600, durationMinutes: 15, provider: 'google' }, null]);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /routes\.googleapis\.com\/distanceMatrix\/v2:computeRouteMatrix$/);
  assert.equal(calls[0].init.headers['X-Goog-Api-Key'], 'test-key');
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.origins[0].waypoint.location.latLng, { latitude: sameSide.location.coordinates[1], longitude: sameSide.location.coordinates[0] });
  assert.deepEqual(body.destinations[0].waypoint.location.latLng, { latitude: PICKUP[1], longitude: PICKUP[0] });
});

test('Google failing (bad key, API off) falls back to OSRM in the same lookup, then skips Google for a while', async () => {
  clearRoadDistanceCache();
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes('googleapis')) return jsonResponse({ error: { message: 'API key not valid' } }, 403);
    return jsonResponse({ code: 'Ok', distances: [[3000]], durations: [[600]] });
  };
  const first = await resolveRoadDistancesTo({ origins: [sameSide.location.coordinates], destination: PICKUP, apiKey: 'bad', fetchImpl });
  assert.deepEqual(first, [{ distanceMeters: 3000, durationMinutes: 10, provider: 'osrm' }]);

  await resolveRoadDistancesTo({ origins: [acrossRiver.location.coordinates], destination: PICKUP, apiKey: 'bad', fetchImpl });
  assert.equal(urls.filter((u) => u.includes('googleapis')).length, 1, 'Google not retried during the cool-down');
  clearRoadDistanceCache();
});

test('no Google key: OSRM only, Google never called', async () => {
  clearRoadDistanceCache();
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return jsonResponse({ code: 'Ok', distances: [[3000]], durations: [[600]] });
  };
  await resolveRoadDistancesTo({ origins: [sameSide.location.coordinates], destination: PICKUP, apiKey: '', fetchImpl });
  assert.equal(urls.length, 1);
  assert.match(urls[0], /router\.project-osrm\.org\/table/);
});

test('trip routes use Google when a key is set; fares can stay on OSRM', async () => {
  clearRoadDistanceCache();
  const points = [{ lat: 21.4967, lng: 86.9183 }, { lat: 21.5104, lng: 86.9206 }];
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes('googleapis')) {
      return jsonResponse({ routes: [{ distanceMeters: 4600, duration: '900s', polyline: { encodedPolyline: 'abc' } }] });
    }
    return jsonResponse({ routes: [{ geometry: 'osrmline', distance: 2981, duration: 204 }] });
  };

  const google = await loadRoadRoute(points, { apiKey: 'k', fetchImpl });
  assert.deepEqual(google, { polyline: 'abc', distanceMeters: 4600, durationMinutes: 15, provider: 'google' });

  const fare = await loadRoadRoute(points, { provider: 'osrm', apiKey: 'k', fetchImpl });
  assert.equal(fare.provider, 'osrm');
  assert.equal(urls.filter((u) => u.includes('googleapis')).length, 1);
});

// 8 Dec 2026, part two: with Google the route was 3.06 km, Google Maps said
// 4.6 km, because Maps started the driver the way they were facing (a U-turn).
// The phone's bearing now goes to Google with the driver's position.
test('a heading is stored only while the phone is moving', () => {
  assert.equal(headingToStore(271.6, 8), 272);
  assert.equal(headingToStore(359.7, null), 0);
  assert.equal(headingToStore(90, 0.5), null, 'standing still: bearing is noise');
  assert.equal(headingToStore(null, 10), null);
  assert.equal(headingToStore(400, 10), null);
});

test('a stored heading is used only while fresh', () => {
  const now = Date.parse('2026-12-08T07:00:00Z');
  assert.equal(usableHeading({ locationHeading: 300, locationHeadingAt: new Date(now - 20_000) }, now), 300);
  assert.equal(usableHeading({ locationHeading: 300, locationHeadingAt: new Date(now - 120_000) }, now), null);
  assert.equal(usableHeading({ locationHeading: null, locationHeadingAt: new Date(now) }, now), null);
});

test('pickup legs send each driver heading to Google, and the cache keeps directions apart', async () => {
  clearRoadDistanceCache();
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return jsonResponse([{ status: {}, condition: 'ROUTE_EXISTS', distanceMeters: bodies.length === 1 ? 4600 : 3060, duration: '600s' }]);
  };
  const facingAway = await resolveRoadDistancesTo({ origins: [sameSide.location.coordinates], headings: [315], destination: PICKUP, apiKey: 'k', fetchImpl });
  assert.equal(bodies[0].origins[0].waypoint.location.heading, 315);
  assert.equal(facingAway[0].distanceMeters, 4600);

  // Same spot, facing the other way: a fresh lookup, not the cached U-turn.
  const facingPickup = await resolveRoadDistancesTo({ origins: [sameSide.location.coordinates], headings: [135], destination: PICKUP, apiKey: 'k', fetchImpl });
  assert.equal(bodies.length, 2);
  assert.equal(facingPickup[0].distanceMeters, 3060);

  // No heading: Google gets none.
  await resolveRoadDistancesTo({ origins: [sameSide.location.coordinates], headings: [null], destination: PICKUP, apiKey: 'k', fetchImpl });
  assert.equal(bodies[2].origins[0].waypoint.location.heading, undefined);
  clearRoadDistanceCache();
});

test('resolvePickupLegs passes fresh driver headings through', async () => {
  let seen = null;
  const moving = { ...sameSide, locationHeading: 200, locationHeadingAt: new Date() };
  const stale = { ...acrossRiver, locationHeading: 10, locationHeadingAt: new Date(Date.now() - 10 * 60_000) };
  await resolvePickupLegs(ride, [moving, stale], { resolveRoad: async ({ headings }) => { seen = headings; return null; } });
  assert.deepEqual(seen, [200, null]);
});

test('trip routes start in the driver heading when given', async () => {
  let body = null;
  const fetchImpl = async (_url, init) => {
    body = JSON.parse(init.body);
    return jsonResponse({ routes: [{ distanceMeters: 4600, duration: '900s', polyline: { encodedPolyline: 'abc' } }] });
  };
  await loadRoadRoute([{ lat: 21.4967, lng: 86.9183 }, { lat: 21.5104, lng: 86.9206 }], { apiKey: 'k', fetchImpl, originHeading: 315 });
  assert.equal(body.origin.location.heading, 315);
  assert.equal(body.destination.location.heading, undefined);
});

// 8 Dec 2026: the rider home screen showed "nearest driver" by straight line.
test("rider nearest-driver: only the 3 nearest by straight line are looked up, by road", async () => {
  const drivers = [
    driver("far", [86.99, 21.55]),
    acrossRiver,
    sameSide,
    driver("mid", [86.945, 21.50]),
  ];
  let asked = null;
  const legs = await nearestDriversByRoad(PICKUP, drivers, {
    resolveRoad: async ({ origins, destination, timeoutMs }) => {
      asked = { origins, destination, timeoutMs };
      return origins.map((o) => (o === acrossRiver.location.coordinates
        ? { distanceMeters: 4300, durationMinutes: 12.2, provider: "google" }
        : { distanceMeters: 1800, durationMinutes: 5.1, provider: "google" }));
    },
  });
  assert.equal(asked.origins.length, 3);
  assert.ok(!asked.origins.includes(drivers[0].location.coordinates), "the far driver is not looked up");
  assert.equal(asked.timeoutMs, 1500);
  assert.deepEqual(asked.destination, [86.93, 21.494]);
  assert.equal(legs.get("river").distanceMeters, 4300);
  assert.equal(legs.get("near").distanceMeters, 1800);
  assert.equal(legs.has("far"), false);
});

test("rider nearest-driver: router down, slow, throwing or bad input never throws", async () => {
  const drivers = [acrossRiver, sameSide];
  for (const resolveRoad of [async () => null, async () => { throw new Error("boom"); }, async () => [null, null]]) {
    const legs = await nearestDriversByRoad(PICKUP, drivers, { resolveRoad });
    assert.equal(legs.size, 0);
  }
  assert.equal((await nearestDriversByRoad(null, drivers)).size, 0);
  assert.equal((await nearestDriversByRoad(PICKUP, [])).size, 0);
  assert.equal((await nearestDriversByRoad(PICKUP, [{ _id: "x" }, null])).size, 0);

  clearRoadDistanceCache();
  const started = Date.now();
  const legs = await nearestDriversByRoad(PICKUP, drivers, {
    timeoutMs: 50,
    resolveRoad: (args) => resolveRoadDistancesTo({ ...args, apiKey: "", fetchImpl: (url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) }),
  });
  assert.equal(legs.size, 0);
  assert.ok(Date.now() - started < 1000, "gave up quickly");
});
