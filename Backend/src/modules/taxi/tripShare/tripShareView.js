/** What a shared trip link may show, with no database, so it can be tested on its own. */

const point = (location) => {
  const [lng, lat] = (location?.coordinates || []).map(Number);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
};

const STAGES = {
  accepted: 'Driver is on the way to the pickup',
  arriving: 'Driver has reached the pickup',
  started: 'On the way to the destination',
  arrived: 'Reached the destination',
};

/**
 * Anyone with the link sees this, so it never carries phone numbers, the ride
 * PIN, the fare or full names. Once the trip is over the live position and the
 * addresses go too: an old link must not keep showing where someone went.
 */
export const tripShareView = (ride) => {
  const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';
  const base = { riderName: firstName(ride?.userId?.name) || 'Your contact' };

  if (ride?.status === 'completed') return { ...base, active: false, message: 'This trip has finished.' };
  if (ride?.status === 'cancelled') return { ...base, active: false, message: 'This trip was cancelled.' };
  if (!ride?.driverId || !STAGES[ride.liveStatus]) return { ...base, active: false, message: 'This trip is not active.' };

  return {
    ...base,
    active: true,
    stage: ride.liveStatus,
    message: STAGES[ride.liveStatus],
    pickup: { address: ride.pickupAddress || '', ...point(ride.pickupLocation) },
    drop: { address: ride.dropAddress || '', ...point(ride.dropLocation) },
    driver: {
      name: firstName(ride.driverId.name),
      vehicleNumber: ride.driverId.vehicleNumber || '',
      vehicleType: ride.driverId.vehicleType || '',
      vehicleColor: ride.driverId.vehicleColor || '',
      vehicleModel: ride.driverId.vehicleModel || '',
    },
    location: point(ride.lastDriverLocation),
    locationAt: ride.lastDriverLocation?.updatedAt || null,
  };
};
