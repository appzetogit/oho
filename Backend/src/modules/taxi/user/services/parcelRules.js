/** Parcel price and weight rules, with no database, so they can be tested on their own. */

const num = (value) => Math.max(0, Number(value) || 0);
const round = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

// A bike carries at most this much unless the admin sets another limit.
export const DEFAULT_BIKE_PARCEL_LIMIT_KG = 20;

/** Heaviest parcel this vehicle takes, in kg. 0 = no limit. */
export const maxParcelWeightKg = (vehicle = {}) => {
  const configured = num(vehicle?.max_parcel_weight_kg);
  if (configured > 0) return configured;
  return String(vehicle?.icon_types || '').trim().toLowerCase() === 'bike' ? DEFAULT_BIKE_PARCEL_LIMIT_KG : 0;
};

/**
 * The most a declared weight can mean, in kg, or null if it can't be read. The
 * app sends text: "Under 1 kg", "10 - 20 kg", "Over 20 kg", "3 kg", "500 g".
 */
export const parcelWeightKg = (text) => {
  const value = String(text || '').trim().toLowerCase();
  const numbers = (value.match(/\d+(?:\.\d+)?/g) || []).map(Number);
  if (!numbers.length) return null;
  const inGrams = /\d\s*(g|gm|gms|gram|grams)\b/.test(value) && !/kg|kilo/.test(value);
  const largest = Math.max(...numbers) / (inGrams ? 1000 : 1);
  return /\b(over|above|more than)\b|\+/.test(value) ? largest + 0.01 : largest;
};

/** Why this vehicle can't take this parcel, or ''. An unreadable weight is let through. */
export const parcelWeightProblem = (vehicle, weight) => {
  const limit = maxParcelWeightKg(vehicle);
  const kg = parcelWeightKg(weight);
  if (!limit || kg === null || kg <= limit) return '';
  return `${vehicle?.name || 'This vehicle'} carries parcels up to ${limit} kg. Choose a bigger vehicle for a heavier parcel.`;
};

/** Price from the vehicle's own parcel rates (admin → Vehicle Type). Total 0 = no rates set. */
export const parcelFare = (vehicle = {}, distanceKm = 0) => {
  const pricing = vehicle?.delivery_distance_pricing || {};
  const baseDistanceKm = num(pricing.base_distance ?? pricing.free_distance);
  const priced = Boolean(pricing.enabled) || num(pricing.base_price) > 0 || num(pricing.distance_price) > 0;
  const km = num(distanceKm);
  const subtotal = priced ? num(pricing.base_price) + Math.max(0, km - baseDistanceKm) * num(pricing.distance_price) : 0;
  const serviceTaxPercentage = num(vehicle?.service_tax);
  const serviceTaxAmount = (subtotal * serviceTaxPercentage) / 100;
  return {
    distanceKm: round(km),
    baseDistanceKm: round(baseDistanceKm),
    subtotal: round(subtotal),
    serviceTaxPercentage: round(serviceTaxPercentage),
    serviceTaxAmount: round(serviceTaxAmount),
    total: round(subtotal + serviceTaxAmount),
  };
};
