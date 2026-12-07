import { resolveRoadDistancesTo } from './routingService.js';

/// How far a driver really is from a pickup, and who should get the offer.
///
/// Background (5 Dec 2026): a driver was offered a ride whose pickup was
/// "1.4 km away" in a straight line but 4.3 km by road (a river/railway in
/// between). The offer card showed only the trip length, the trip screen
/// showed the straight line, Google Maps showed the road, and drivers kept
/// accepting and cancelling. Dispatch also picked "nearest" by straight line,
/// so that driver was offered the ride ahead of drivers who were closer by
/// road. Everything here works on road distance, and falls back to the
/// straight line only when the router cannot answer, so dispatch never stops.

/// Drivers whose road distance is more than this multiple of the search
/// radius are not offered the ride. Ordinary town roads run about 1.2–1.4×
/// the straight line, so 1.5× only removes real detours.
export const ROAD_DETOUR_LIMIT = 1.5;

/// When only a straight line is known, roads are assumed this much longer
/// for ranking, so a straight-line guess does not jump ahead of a driver
/// whose real road distance is known to be similar.
export const STRAIGHT_LINE_ROAD_FACTOR = 1.3;

/// Straight-line metres between two GeoJSON `[lng, lat]` pairs.
export const distanceBetweenCoordsMeters = (from, to) => {
  if (!Array.isArray(from) || !Array.isArray(to) || from.length < 2 || to.length < 2) {
    return null;
  }

  const [fromLng, fromLat] = from.map(Number);
  const [toLng, toLat] = to.map(Number);
  if ([fromLng, fromLat, toLng, toLat].some((value) => !Number.isFinite(value))) {
    return null;
  }

  const EARTH_RADIUS_M = 6371000;
  const toRadians = (deg) => (deg * Math.PI) / 180;
  const dLat = toRadians(toLat - fromLat);
  const dLng = toRadians(toLng - fromLng);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRadians(fromLat)) * Math.cos(toRadians(toLat)) * Math.sin(dLng / 2) ** 2;

  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

/// How far each driver is from the pickup, keyed by driver id:
/// `{ distanceMeters, durationMinutes, source: 'road' | 'straight' }`.
/// Uses the driver's live GPS position. One router call for all drivers;
/// answers are cached briefly, so ranking and the offer card share it.
export const resolvePickupLegs = async (ride, drivers = [], { resolveRoad = resolveRoadDistancesTo } = {}) => {
  const legs = new Map();
  const pickup = ride?.pickupLocation?.coordinates;
  const origins = drivers.map((driver) => driver?.location?.coordinates || null);

  const road = await resolveRoad({ origins, destination: pickup }).catch(() => null);

  drivers.forEach((driver, index) => {
    const key = String(driver?._id || '');
    if (!key) return;

    const roadLeg = road?.[index];
    if (roadLeg) {
      legs.set(key, { ...roadLeg, source: 'road' });
      return;
    }

    const straight = distanceBetweenCoordsMeters(origins[index], pickup);
    if (Number.isFinite(straight)) {
      legs.set(key, { distanceMeters: Math.round(straight), durationMinutes: null, source: 'straight' });
    }
  });

  return legs;
};

/// Whether a driver is too far from the pickup to accept, judged from the
/// position they have *just* sent.
///
/// Background (7 Dec 2026): a driver whose phone had not sent a location for
/// two hours was offered a ride on that old position. The offer woke the
/// phone, it sent its real position 45 km away, and the driver accepted three
/// seconds later. Dispatch can only use the position it has; accept is the
/// first moment the real one is known.
///
/// The straight line is never longer than the road, so a straight line over
/// the limit is too far without asking the router. Otherwise the road
/// distance decides; if the router cannot answer, the accept goes through
/// (never refuse on a guess).
export const assessAcceptDistance = async ({
  ride,
  driver,
  radiusMeters,
  resolveRoad = resolveRoadDistancesTo,
}) => {
  const radius = Number(radiusMeters);
  const limitMeters = Number.isFinite(radius) && radius > 0 ? Math.round(radius * ROAD_DETOUR_LIMIT) : null;
  const from = driver?.location?.coordinates;
  const pickup = ride?.pickupLocation?.coordinates;
  const straight = distanceBetweenCoordsMeters(from, pickup);

  if (!limitMeters || !Number.isFinite(straight)) {
    return { tooFar: false, distanceMeters: null, source: null, limitMeters };
  }
  if (straight > limitMeters) {
    return { tooFar: true, distanceMeters: Math.round(straight), source: 'straight', limitMeters };
  }

  const road = await resolveRoad({ origins: [from], destination: pickup, timeoutMs: 1500 }).catch(() => null);
  const leg = road?.[0];
  if (leg && Number.isFinite(leg.distanceMeters)) {
    return { tooFar: leg.distanceMeters > limitMeters, distanceMeters: leg.distanceMeters, source: 'road', limitMeters };
  }
  return { tooFar: false, distanceMeters: Math.round(straight), source: 'straight', limitMeters };
};

/// Orders drivers nearest-by-road first and drops real detours.
///
/// - A known road distance over ROAD_DETOUR_LIMIT × radius: not offered.
/// - A straight-line-only driver is ranked as if the road were
///   STRAIGHT_LINE_ROAD_FACTOR × longer, and never dropped (we cannot know).
/// - A driver with no position at all keeps their place at the back.
/// Ties keep the incoming order, so the result is stable.
export const rankDriversByRoad = ({ drivers = [], legs = new Map(), radiusMeters }) => {
  const radius = Number(radiusMeters);
  const limit = Number.isFinite(radius) && radius > 0 ? radius * ROAD_DETOUR_LIMIT : Infinity;

  const kept = [];
  const dropped = [];

  drivers.forEach((driver, order) => {
    const leg = legs.get(String(driver?._id || ''));
    if (leg?.source === 'road' && leg.distanceMeters > limit) {
      dropped.push({ driver, leg });
      return;
    }
    const rankMeters = !leg
      ? Infinity
      : leg.source === 'road'
        ? leg.distanceMeters
        : leg.distanceMeters * STRAIGHT_LINE_ROAD_FACTOR;
    kept.push({ driver, rankMeters, order });
  });

  kept.sort((left, right) => (left.rankMeters - right.rankMeters) || (left.order - right.order));

  return { drivers: kept.map((entry) => entry.driver), dropped };
};
