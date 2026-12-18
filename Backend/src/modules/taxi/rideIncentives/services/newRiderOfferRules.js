/**
 * Rules for the new-customer offer, with no database, so they can be tested on
 * their own. See models/NewRiderOfferSettings.js for what the offer is.
 */

const money = (value) => Math.max(0, Math.round((Number(value) || 0) * 100) / 100);

export const normalizeNewRiderOfferSettings = (raw = {}) => ({
  enabled: Boolean(raw.enabled),
  offer_price: money(raw.offer_price ?? 9),
  rides_per_customer: Math.max(1, Math.floor(Number(raw.rides_per_customer ?? 3) || 1)),
  vehicle_type_ids: (Array.isArray(raw.vehicle_type_ids) ? raw.vehicle_type_ids : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean),
});

/**
 * The offer for this booking, or null when it doesn't apply.
 *
 *   completedRides  rides this phone number has already completed
 *   normalFare      the price-list fare for this ride
 */
export const newRiderOfferForRide = ({
  settings,
  completedRides = 0,
  normalFare,
  vehicleTypeId = '',
  serviceType = 'ride',
  negotiation = 'none',
  hasPromo = false,
  hasSubscription = false,
}) => {
  if (!settings?.enabled) return null;
  if (String(serviceType || 'ride') !== 'ride') return null;
  // Bidding rides set their own price; promos and subscriptions are their own deal.
  if (String(negotiation || 'none') !== 'none' || hasPromo || hasSubscription) return null;
  if (settings.vehicle_type_ids.length && !settings.vehicle_type_ids.includes(String(vehicleTypeId || ''))) return null;

  const used = Math.max(0, Math.floor(Number(completedRides) || 0));
  if (used >= settings.rides_per_customer) return null;

  const fare = money(normalFare);
  // Only an offer if it is cheaper than the normal price.
  if (!(settings.offer_price < fare)) return null;

  return {
    price: settings.offer_price,
    normalFare: fare,
    rideNumber: used + 1,
    ridesPerCustomer: settings.rides_per_customer,
  };
};

/** What OHO adds to the driver so the ride pays as a normal one. */
export const newRiderOfferTopUp = ({ normalFare, price }) => Math.max(0, money(normalFare) - money(price));
