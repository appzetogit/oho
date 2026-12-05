import { getOrLoadCachedValue } from '../../../utils/cache.js';
import { ApiError } from '../../../utils/ApiError.js';

/// Routing resolved here rather than on the handset.
///
/// Both apps used to call the public OSRM demo instance directly: no uptime
/// guarantee, no rate limit we control, and every rider's pickup and drop
/// handed to a third party. Answering from here also means the rider and the
/// driver draw the *same* line, because they ask one service instead of each
/// asking their own.
const OSRM_ENDPOINT = 'https://router.project-osrm.org/route/v1/driving';

/// ~110 m. A driver creeping along the same road keeps hitting one key instead
/// of paying for a fresh lookup every few seconds.
const CACHE_COORD_PRECISION = 3;
const ROUTE_CACHE_TTL_MS = 3 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 6000;
const MAX_WAYPOINTS = 8;

const parsePoint = (raw, label) => {
  const parts = String(raw || '').split(',');
  const lat = Number(parts[0]);
  const lng = Number(parts[1]);

  if (parts.length !== 2 || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new ApiError(400, `${label} must be "lat,lng"`);
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new ApiError(400, `${label} is out of range`);
  }

  return { lat, lng };
};

const parseWaypoints = (raw) => {
  const value = String(raw || '').trim();
  if (!value) return [];

  return value
    .split('|')
    .filter(Boolean)
    .slice(0, MAX_WAYPOINTS)
    .map((part, index) => parsePoint(part, `waypoints[${index}]`));
};

const roundForKey = (value) => Number(value).toFixed(CACHE_COORD_PRECISION);

/// Throws rather than returning null on failure, deliberately: the cache
/// stores whatever this resolves to, so a null would pin one bad lookup for
/// the whole TTL. A throw leaves nothing cached and the next call retries.
const fetchFromOsrm = async (points) => {
  const path = points.map((point) => `${point.lng},${point.lat}`).join(';');
  const url = `${OSRM_ENDPOINT}/${path}?overview=full&geometries=polyline`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`routing provider responded ${response.status}`);
    }

    const body = await response.json();
    const route = Array.isArray(body?.routes) ? body.routes[0] : null;
    const polyline = route?.geometry;

    if (typeof polyline !== 'string' || !polyline) {
      throw new Error('routing provider returned no geometry');
    }

    const distance = Number(route.distance);
    const duration = Number(route.duration);

    return {
      polyline,
      distanceMeters: Number.isFinite(distance) ? Math.round(distance) : null,
      durationMinutes: Number.isFinite(duration) ? Number((duration / 60).toFixed(1)) : null,
      provider: 'osrm',
    };
  } finally {
    clearTimeout(timer);
  }
};

const OSRM_TABLE_ENDPOINT = 'https://router.project-osrm.org/table/v1/driving';
const MAX_TABLE_ORIGINS = 50;

/// Road distance and drive time from each origin to one destination, in a
/// single request — one call per ride offer, however many drivers it goes to,
/// instead of one route lookup per driver.
///
/// `origins` are [lng, lat] pairs (GeoJSON order, as stored on drivers);
/// `destination` likewise. Resolves to an array the same length as `origins`,
/// holding `{ distanceMeters, durationMinutes }` or null for an origin the
/// router could not place. Resolves to null as a whole when the lookup fails
/// or takes longer than `timeoutMs`: callers fall back to straight-line
/// distance rather than hold a ride offer up.
/// Per driver→pickup answers, so dispatch ranking and the offer card that
/// follows a moment later share one lookup. ~11 m on the origin: a driver who
/// has moved further than that gets a fresh figure.
const ROAD_PAIR_TTL_MS = 90 * 1000;
const roadPairCache = new Map();

const roadPairKey = (origin, destination) =>
  `${Number(origin[0]).toFixed(4)},${Number(origin[1]).toFixed(4)}>${Number(destination[0]).toFixed(5)},${Number(destination[1]).toFixed(5)}`;

export const clearRoadDistanceCache = () => roadPairCache.clear();

export const resolveRoadDistancesTo = async ({
  origins = [],
  destination,
  timeoutMs = 2500,
  fetchImpl = globalThis.fetch,
}) => {
  const isPair = (point) =>
    Array.isArray(point) && point.length === 2 && point.every((value) => Number.isFinite(Number(value)));

  if (!isPair(destination) || !origins.length) return null;

  const now = Date.now();
  const results = origins.map(() => null);
  const missing = [];

  origins.forEach((point, index) => {
    if (!isPair(point)) return;
    const cached = roadPairCache.get(roadPairKey(point, destination));
    if (cached && cached.expiresAt > now) {
      results[index] = cached.value;
    } else {
      missing.push({ point, index });
    }
  });

  const toFetch = missing.slice(0, MAX_TABLE_ORIGINS);
  if (!toFetch.length) {
    // Every usable origin was cached; null only if none was usable at all.
    return results.some(Boolean) ? results : null;
  }

  const coords = [...toFetch.map((entry) => entry.point), destination]
    .map(([lng, lat]) => `${Number(lng)},${Number(lat)}`)
    .join(';');
  const destinationIndex = toFetch.length;
  const sources = toFetch.map((_, index) => index).join(';');
  const url = `${OSRM_TABLE_ENDPOINT}/${coords}?sources=${sources}&destinations=${destinationIndex}&annotations=distance,duration`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`routing provider responded ${response.status}`);

    const body = await response.json();
    if (body?.code !== 'Ok' || !Array.isArray(body.distances) || !Array.isArray(body.durations)) {
      throw new Error(`routing provider returned ${body?.code || 'no table'}`);
    }

    toFetch.forEach((entry, row) => {
      const distance = Number(body.distances[row]?.[0]);
      const duration = Number(body.durations[row]?.[0]);
      if (Number.isFinite(distance) && Number.isFinite(duration)) {
        const value = {
          distanceMeters: Math.round(distance),
          durationMinutes: Number((duration / 60).toFixed(1)),
        };
        results[entry.index] = value;
        roadPairCache.set(roadPairKey(entry.point, destination), { value, expiresAt: now + ROAD_PAIR_TTL_MS });
      }
    });

    if (roadPairCache.size > 5000) {
      for (const [key, entry] of roadPairCache) {
        if (entry.expiresAt <= now) roadPairCache.delete(key);
      }
    }

    return results;
  } catch (error) {
    console.warn('[routing] could not resolve road distances:', error?.message || error);
    // Whatever was cached is still good; the rest fall back to straight line.
    return results.some(Boolean) ? results : null;
  } finally {
    clearTimeout(timer);
  }
};

/// Resolves the road route, or null when nothing could be resolved.
///
/// Null is a legitimate answer the callers honour: both apps draw an honest
/// straight line while they wait. A synthesised road-shaped path would look
/// authoritative and quietly put the driver marker through buildings.
export const resolveRoute = async ({ origin, destination, waypoints }) => {
  const start = parsePoint(origin, 'origin');
  const end = parsePoint(destination, 'destination');
  const stops = parseWaypoints(waypoints);
  const points = [start, ...stops, end];

  const cacheKey = `route:v1:${points
    .map((point) => `${roundForKey(point.lat)},${roundForKey(point.lng)}`)
    .join(';')}`;

  try {
    return await getOrLoadCachedValue(cacheKey, {
      ttlMs: ROUTE_CACHE_TTL_MS,
      load: () => fetchFromOsrm(points),
    });
  } catch (error) {
    console.warn('[routing] could not resolve route:', error?.message || error);
    return null;
  }
};
