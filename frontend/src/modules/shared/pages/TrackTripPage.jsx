import React, { useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { GoogleMap, MarkerF } from '@react-google-maps/api';
import { API_BASE_URL } from '../../../shared/api/runtimeConfig';
import { HAS_VALID_GOOGLE_MAPS_KEY, useBaseGoogleMapsLoader } from '../../admin/utils/googleMaps';

/**
 * Opened from the link a rider shares with family. Public, so it uses a plain
 * fetch: no login token from this browser is ever sent with it.
 */
const REFRESH_MS = 10000;
// Older than this, the position is shown as possibly out of date.
const STALE_MS = 2 * 60 * 1000;

const hasPoint = (place) => Number.isFinite(place?.lat) && Number.isFinite(place?.lng);

const TrackTripPage = () => {
  const { token } = useParams();
  const [trip, setTrip] = useState(null);
  const [problem, setProblem] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const { isLoaded, loadError } = useBaseGoogleMapsLoader();

  useEffect(() => {
    let timer;
    let stopped = false;
    const load = async () => {
      let again = true;
      try {
        const response = await fetch(`${API_BASE_URL}/common/shared-trips/${encodeURIComponent(token)}`);
        const body = await response.json().catch(() => null);
        if (stopped) return;
        if (response.ok && body?.data) {
          setTrip(body.data);
          setProblem('');
          again = body.data.active;
        } else if (response.status === 404) {
          setTrip(null);
          setProblem(body?.message || 'This link is not valid.');
          again = false;
        } else {
          setProblem('Could not update just now. Trying again…');
        }
      } catch {
        if (!stopped) setProblem('No internet connection. Trying again…');
      }
      if (stopped) return;
      setNow(Date.now());
      if (again) timer = setTimeout(load, REFRESH_MS);
    };
    load();
    return () => { stopped = true; clearTimeout(timer); };
  }, [token]);

  const driverAt = hasPoint(trip?.location) ? trip.location : null;
  const center = useMemo(
    () => driverAt || (hasPoint(trip?.pickup) ? { lat: trip.pickup.lat, lng: trip.pickup.lng } : null),
    [driverAt, trip],
  );
  const ageMs = trip?.locationAt ? now - new Date(trip.locationAt).getTime() : null;
  const vehicle = trip?.driver
    ? [trip.driver.vehicleColor, trip.driver.vehicleModel || trip.driver.vehicleType].filter(Boolean).join(' ')
    : '';

  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col bg-white">
      <header className="border-b border-gray-100 px-5 py-4">
        <p className="text-xs font-semibold text-gray-500">OHO Ride</p>
        <h1 className="text-lg font-bold text-gray-900">{trip ? `${trip.riderName}'s trip` : 'Shared trip'}</h1>
        {trip ? <p className="mt-0.5 text-sm text-gray-700">{trip.message}</p> : null}
        {problem ? <p role="status" className="mt-1 text-sm text-rose-600">{problem}</p> : null}
        {!trip && !problem ? <p className="mt-1 text-sm text-gray-500">Loading…</p> : null}
      </header>

      {trip?.active ? (
        <>
          <div className="h-[55vh] w-full bg-gray-100">
            {HAS_VALID_GOOGLE_MAPS_KEY && isLoaded && !loadError && center ? (
              <GoogleMap mapContainerStyle={{ width: '100%', height: '100%' }} center={center} zoom={15} options={{ streetViewControl: false, mapTypeControl: false, fullscreenControl: false }}>
                {driverAt ? <MarkerF position={driverAt} title="Driver" /> : null}
                {hasPoint(trip.drop) ? <MarkerF position={{ lat: trip.drop.lat, lng: trip.drop.lng }} label="D" title="Destination" /> : null}
              </GoogleMap>
            ) : (
              <div className="flex h-full items-center justify-center p-6 text-center text-sm text-gray-600">
                {driverAt
                  ? <a className="font-semibold underline" href={`https://www.google.com/maps?q=${driverAt.lat},${driverAt.lng}`} target="_blank" rel="noreferrer">See the live position in Google Maps</a>
                  : 'Waiting for the driver’s position…'}
              </div>
            )}
          </div>
          <div className="space-y-4 p-5 text-sm">
            {ageMs !== null && ageMs > STALE_MS ? (
              <p className="rounded-lg px-3 py-2" style={{ background: '#fffbeb', color: '#92400e' }}>Last position was {Math.round(ageMs / 60000)} min ago. The driver’s phone may be offline.</p>
            ) : null}
            <div>
              <p className="text-base font-bold tracking-wide text-gray-900">{trip.driver.vehicleNumber || 'Vehicle number not available'}</p>
              <p className="capitalize text-gray-700">{[trip.driver.name, vehicle].filter(Boolean).join(' · ')}</p>
            </div>
            <dl className="space-y-2">
              <div><dt className="text-xs font-semibold text-gray-500">From</dt><dd className="text-gray-900">{trip.pickup.address || 'Not recorded'}</dd></div>
              <div><dt className="text-xs font-semibold text-gray-500">To</dt><dd className="text-gray-900">{trip.drop.address || 'Not recorded'}</dd></div>
            </dl>
          </div>
        </>
      ) : null}
    </main>
  );
};

export default TrackTripPage;
