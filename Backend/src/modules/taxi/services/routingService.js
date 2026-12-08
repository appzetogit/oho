import mongoose from 'mongoose';
import { getOrLoadCachedValue } from '../../../utils/cache.js';
import { ApiError } from '../../../utils/ApiError.js';
import { AdminThirdPartySetting } from '../admin/models/AdminThirdPartySetting.js';

/// Google first, OpenStreetMap (OSRM) as the fallback.
///
/// Background (8 Dec 2026): the free OSRM router found a 3.0 km route to a
/// pickup over unnamed lanes and said 4 min; Google Maps, which drivers
/// navigate with, said 4.6 km and 15 min, and the driver cancelled. Distances
/// can only match what drivers see in Google Maps if they come from Google.
///
/// Google is used when a key is set: admin panel → Third-party settings →
/// "Google map key for distance matrix", or GOOGLE_ROUTES_API_KEY in
/// Backend/.env. The key needs the Routes API enabled. With no key, or when
/// Google fails, everything falls back to OSRM so nothing stops.
const GOOGLE_MATRIX_URL = 'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix';
const GOOGLE_ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const GOOGLE_KEY_TTL_MS = 60 * 1000;
/// After a Google failure (bad key, API not enabled, quota), skip it for this
/// long rather than paying its timeout on every lookup.
const GOOGLE_COOLDOWN_MS = 60 * 1000;

let googleKeyCache = { value: '', expiresAt: 0 };
let googleDownUntil = 0;

export const getGoogleRoutesKey = async () => {
  const fromEnv = String(process.env.GOOGLE_ROUTES_API_KEY || '').trim();
  if (fromEnv) return fromEnv;
  if (googleKeyCache.expiresAt > Date.now()) return googleKeyCache.value;
  // Not connected (scripts, tests): no key rather than a buffered query.
  if (mongoose.connection.readyState !== 1) return '';

  try {
    const settings = await AdminThirdPartySetting.findOne({ scope: 'default' }).select('map_apis').lean();
    const value = String(settings?.map_apis?.google_map_key_for_distance_matrix || '').trim();
    googleKeyCache = { value, expiresAt: Date.now() + GOOGLE_KEY_TTL_MS };
    return value;
  } catch {
    return googleKeyCache.value;
  }
};

const googleUsable = (apiKey) => Boolean(apiKey) && Date.now() >= googleDownUntil;

const noteGoogleFailure = (what, error) => {
  googleDownUntil = Date.now() + GOOGLE_COOLDOWN_MS;
  console.warn(`[routing] Google ${what} failed, using OSRM for a minute:`, error?.message || error);
};

const validHeading = (heading) =>
  (heading !== null && heading !== undefined && Number.isFinite(Number(heading))
    ? Math.round(Number(heading)) % 360
    : null);

/// A Google Routes waypoint. With a heading (degrees from north) Google starts
/// the route in that direction, as Google Maps does for a moving driver.
const googleLatLng = (lat, lng, heading = null) => {
  const location = { latLng: { latitude: Number(lat), longitude: Number(lng) } };
  const value = validHeading(heading);
  if (value !== null) location.heading = value;
  return { location };
};

/// 30° sectors: a driver turning slightly keeps the cached answer, one facing
/// the other way does not.
const headingBucket = (heading) => {
  const value = validHeading(heading);
  return value === null ? '-' : String(Math.round(value / 30) % 12);
};

/// "123s" → 123. Google writes durations as strings.
const googleSeconds = (raw) => {
  const value = Number(String(raw ?? '').replace(/s$/, ''));
  return Number.isFinite(value) ? value : null;
};

const googleError = async (response) => {
  const text = await response.text().catch(() => '');
  return new Error(`Google responded ${response.status} ${text.slice(0, 200)}`);
};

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
const fetchFromOsrm = async (points, { fetchImpl = globalThis.fetch } = {}) => {
  const path = points.map((point) => `${point.lng},${point.lat}`).join(';');
  const url = `${OSRM_ENDPOINT}/${path}?overview=full&geometries=polyline`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetchImpl(url, { signal: controller.signal });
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

/// Same shape as fetchFromOsrm. Google's encoded polyline uses the same
/// precision-5 format as OSRM's, so the apps decode either unchanged.
const fetchFromGoogle = async (points, { apiKey, fetchImpl = globalThis.fetch, originHeading = null } = {}) => {
  const [start, ...rest] = points;
  const end = rest.pop();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetchImpl(GOOGLE_ROUTES_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline',
      },
      body: JSON.stringify({
        origin: googleLatLng(start.lat, start.lng, originHeading),
        destination: googleLatLng(end.lat, end.lng),
        intermediates: rest.map((point) => googleLatLng(point.lat, point.lng)),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_UNAWARE',
        polylineEncoding: 'ENCODED_POLYLINE',
      }),
    });
    if (!response.ok) throw await googleError(response);

    const body = await response.json();
    const route = Array.isArray(body?.routes) ? body.routes[0] : null;
    const polyline = route?.polyline?.encodedPolyline;
    if (typeof polyline !== 'string' || !polyline) {
      throw new Error('Google returned no route');
    }

    const distance = Number(route.distanceMeters ?? 0);
    const duration = googleSeconds(route.duration);
    return {
      polyline,
      distanceMeters: Number.isFinite(distance) ? Math.round(distance) : null,
      durationMinutes: Number.isFinite(duration) ? Number((duration / 60).toFixed(1)) : null,
      provider: 'google',
    };
  } finally {
    clearTimeout(timer);
  }
};

/// Google when a key is set and it answers; OSRM otherwise. Throws when both
/// fail (see fetchFromOsrm on why a throw, not null).
export const loadRoadRoute = async (points, { provider = 'auto', apiKey, fetchImpl, originHeading = null } = {}) => {
  if (provider !== 'osrm') {
    const key = apiKey ?? await getGoogleRoutesKey();
    if (googleUsable(key)) {
      try {
        return await fetchFromGoogle(points, { apiKey: key, fetchImpl, originHeading });
      } catch (error) {
        noteGoogleFailure('route', error);
      }
    }
  }
  return fetchFromOsrm(points, { fetchImpl });
};

const OSRM_TABLE_ENDPOINT ='https://router.project-osrm.org/table/v1/driving';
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

const roadPairKey = (origin, destination, heading = null) =>
  `${Number(origin[0]).toFixed(4)},${Number(origin[1]).toFixed(4)}@${headingBucket(heading)}>${Number(destination[0]).toFixed(5)},${Number(destination[1]).toFixed(5)}`;

export const clearRoadDistanceCache = () => {
  roadPairCache.clear();
  googleDownUntil = 0;
};

export const resolveRoadDistancesTo = async ({
  origins = [],
  // Optional, parallel to origins: each driver's direction of travel or null.
  headings = [],
  destination,
  timeoutMs = 2500,
  fetchImpl = globalThis.fetch,
  apiKey,
}) => {
  const isPair = (point) =>
    Array.isArray(point) && point.length === 2 && point.every((value) => Number.isFinite(Number(value)));

  if (!isPair(destination) || !origins.length) return null;

  const now = Date.now();
  const results = origins.map(() => null);
  const missing = [];

  origins.forEach((point, index) => {
    if (!isPair(point)) return;
    const cached = roadPairCache.get(roadPairKey(point, destination, headings[index]));
    if (cached && cached.expiresAt > now) {
      results[index] = cached.value;
    } else {
      missing.push({ point, index, heading: validHeading(headings[index]) });
    }
  });

  const toFetch = missing.slice(0, MAX_TABLE_ORIGINS);
  if (!toFetch.length) {
    // Every usable origin was cached; null only if none was usable at all.
    return results.some(Boolean) ? results : null;
  }

  const points = toFetch.map((entry) => entry.point);
  const pointHeadings = toFetch.map((entry) => entry.heading);
  let rows = null;

  const key = apiKey ?? await getGoogleRoutesKey();
  if (googleUsable(key)) {
    try {
      rows = await withTimeout(timeoutMs, (signal) =>
        fetchGoogleMatrix({ points, headings: pointHeadings, destination, apiKey: key, fetchImpl, signal }));
    } catch (error) {
      noteGoogleFailure('distance matrix', error);
    }
  }

  if (!rows) {
    try {
      rows = await withTimeout(timeoutMs, (signal) =>
        fetchOsrmTable({ points, destination, fetchImpl, signal }));
    } catch (error) {
      console.warn('[routing] could not resolve road distances:', error?.message || error);
      // Whatever was cached is still good; the rest fall back to straight line.
      return results.some(Boolean) ? results : null;
    }
  }

  toFetch.forEach((entry, row) => {
    const value = rows[row];
    if (!value) return;
    results[entry.index] = value;
    roadPairCache.set(roadPairKey(entry.point, destination, entry.heading), { value, expiresAt: now + ROAD_PAIR_TTL_MS });
  });

  if (roadPairCache.size > 5000) {
    for (const [cacheKey, entry] of roadPairCache) {
      if (entry.expiresAt <= now) roadPairCache.delete(cacheKey);
    }
  }

  return results;
};

const withTimeout = async (timeoutMs, run) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
};

const toLeg = (meters, seconds, provider) =>
  (Number.isFinite(meters) && Number.isFinite(seconds)
    ? { distanceMeters: Math.round(meters), durationMinutes: Number((seconds / 60).toFixed(1)), provider }
    : null);

/// One row per origin: a leg, or null where no route exists.
const fetchGoogleMatrix = async ({ points, headings = [], destination, apiKey, fetchImpl, signal }) => {
  const response = await fetchImpl(GOOGLE_MATRIX_URL, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'originIndex,destinationIndex,status,condition,distanceMeters,duration',
    },
    body: JSON.stringify({
      origins: points.map(([lng, lat], index) => ({ waypoint: googleLatLng(lat, lng, headings[index]) })),
      destinations: [{ waypoint: googleLatLng(destination[1], destination[0]) }],
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_UNAWARE',
    }),
  });
  if (!response.ok) throw await googleError(response);

  const body = await response.json();
  if (!Array.isArray(body)) throw new Error('Google returned no matrix');

  const rows = points.map(() => null);
  body.forEach((element) => {
    // Google leaves out fields that are zero, index 0 included.
    const index = Number(element?.originIndex ?? 0);
    if (element?.status?.code || element?.condition !== 'ROUTE_EXISTS' || !(index in rows)) return;
    rows[index] = toLeg(Number(element.distanceMeters ?? 0), googleSeconds(element.duration ?? '0s'), 'google');
  });
  return rows;
};

const fetchOsrmTable = async ({ points, destination, fetchImpl, signal }) => {
  const coords = [...points, destination]
    .map(([lng, lat]) => `${Number(lng)},${Number(lat)}`)
    .join(';');
  const sources = points.map((_, index) => index).join(';');
  const url = `${OSRM_TABLE_ENDPOINT}/${coords}?sources=${sources}&destinations=${points.length}&annotations=distance,duration`;

  const response = await fetchImpl(url, { signal });
  if (!response.ok) throw new Error(`routing provider responded ${response.status}`);

  const body = await response.json();
  if (body?.code !== 'Ok' || !Array.isArray(body.distances) || !Array.isArray(body.durations)) {
    throw new Error(`routing provider returned ${body?.code || 'no table'}`);
  }
  return points.map((_, row) => toLeg(Number(body.distances[row]?.[0]), Number(body.durations[row]?.[0]), 'osrm'));
};

/// Resolves the road route, or null when nothing could be resolved.
///
/// Null is a legitimate answer the callers honour: both apps draw an honest
/// straight line while they wait. A synthesised road-shaped path would look
/// authoritative and quietly put the driver marker through buildings.
///
/// `provider: 'osrm'` keeps a caller on OSRM. Booking fares use it, so turning
/// Google on does not quietly change what riders are charged.
export const resolveRoute = async ({ origin, destination, waypoints, provider = 'auto', originHeading = null }) => {
  const start = parsePoint(origin, 'origin');
  const end = parsePoint(destination, 'destination');
  const stops = parseWaypoints(waypoints);
  const points = [start, ...stops, end];

  const cacheKey = `route:v2:${provider === 'osrm' ? 'osrm' : 'auto'}:@${headingBucket(originHeading)}:${points
    .map((point) => `${roundForKey(point.lat)},${roundForKey(point.lng)}`)
    .join(';')}`;

  try {
    return await getOrLoadCachedValue(cacheKey, {
      ttlMs: ROUTE_CACHE_TTL_MS,
      load: () => loadRoadRoute(points, { provider, originHeading }),
    });
  } catch (error) {
    console.warn('[routing] could not resolve route:', error?.message || error);
    return null;
  }
};
