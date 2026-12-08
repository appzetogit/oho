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

/// A phone's bearing is only meaningful while it moves; standing still it
/// drifts at random. Below this speed (m/s, ~7 km/h) it is not stored.
export const MIN_HEADING_SPEED_MPS = 2;
/// A heading older than this no longer says which way the driver faces.
export const HEADING_MAX_AGE_MS = 60 * 1000;

/// The heading to store from a location update, or null to store none.
export const headingToStore = (heading, speed) => {
  const value = Number(heading);
  if (heading === null || heading === undefined || heading === '' || !Number.isFinite(value)) return null;
  if (value < 0 || value > 360) return null;
  const speedValue = Number(speed);
  if (speed !== null && speed !== undefined && Number.isFinite(speedValue) && speedValue < MIN_HEADING_SPEED_MPS) {
    return null;
  }
  return Math.round(value) % 360;
};

/// The driver's stored heading if it is fresh enough to route with, else null.
export const usableHeading = (driver, now = Date.now()) => {
  const heading = driver?.locationHeading;
  const at = driver?.locationHeadingAt ? new Date(driver.locationHeadingAt).getTime() : NaN;
  if (heading === null || heading === undefined || !Number.isFinite(Number(heading)) || !Number.isFinite(at)) return null;
  if (now - at > HEADING_MAX_AGE_MS) return null;
  return Math.round(Number(heading)) % 360;
};

/// How far each driver is from the pickup, keyed by driver id:
/// `{ distanceMeters, durationMinutes, source: 'road' | 'straight' }`.
/// Uses the driver's live GPS position. One router call for all drivers;
/// answers are cached briefly, so ranking and the offer card share it.
export const resolvePickupLegs = async (ride, drivers = [], { resolveRoad = resolveRoadDistancesTo } = {}) => {
  const legs = new Map();
  const pickup = ride?.pickupLocation?.coordinates;
  const origins = drivers.map((driver) => driver?.location?.coordinates || null);

  const headings = drivers.map((driver) => usableHeading(driver));
  const road = await resolveRoad({ origins, headings, destination: pickup }).catch(() => null);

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

/// Road distance from the few nearest drivers to a rider, for the rider's
/// "nearest driver, X min" display. Only the `count` nearest by straight line
/// are looked up (one router call), with a short timeout. Never throws: on any
/// problem it returns an empty Map and the caller keeps straight-line figures.
/// Keys are driver ids; values `{ distanceMeters, durationMinutes, provider }`.
export const nearestDriversByRoad = async (point, drivers = [], {
  count = 3,
  timeoutMs = 1500,
  resolveRoad = resolveRoadDistancesTo,
} = {}) => {
  const legs = new Map();
  try {
    if (!Array.isArray(point) || point.length < 2) return legs;
    // ~11 m: a rider's GPS jitter keeps hitting the same cache entries.
    const destination = [Number(Number(point[0]).toFixed(4)), Number(Number(point[1]).toFixed(4))];
    if (!destination.every(Number.isFinite)) return legs;

    const nearest = drivers
      .map((driver) => ({ driver, straight: distanceBetweenCoordsMeters(driver?.location?.coordinates, destination) }))
      .filter((entry) => entry.driver?._id && Number.isFinite(entry.straight))
      .sort((a, b) => a.straight - b.straight)
      .slice(0, count);
    if (!nearest.length) return legs;

    const road = await resolveRoad({
      origins: nearest.map((entry) => entry.driver.location.coordinates),
      headings: nearest.map((entry) => usableHeading(entry.driver)),
      destination,
      timeoutMs,
    });

    nearest.forEach((entry, index) => {
      const leg = road?.[index];
      if (leg && Number.isFinite(leg.distanceMeters)) legs.set(String(entry.driver._id), leg);
    });
  } catch {
    legs.clear();
  }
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

  const road = await resolveRoad({
    origins: [from],
    headings: [usableHeading(driver)],
    destination: pickup,
    timeoutMs: 1500,
  }).catch(() => null);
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
