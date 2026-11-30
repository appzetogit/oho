/**
 * A driver must never be matched with a ride booked from their own phone
 * number. Drivers were creating a rider account with their own number,
 * booking themselves, and ending the ride on the spot to collect the per-ride
 * incentive. Dispatch now never offers such a ride to that driver, and both
 * accept paths refuse it, so no route lets a driver take their own booking.
 */
import { ApiError } from '../../../utils/ApiError.js';
import { Driver } from '../driver/models/Driver.js';
import { User } from '../user/models/User.js';

const lastTenDigits = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

/** Same Indian mobile number, ignoring +91, spaces and other formatting. */
export const isSamePhone = (first, second) => {
  const a = lastTenDigits(first);
  return a.length === 10 && a === lastTenDigits(second);
};

const riderPhoneOf = async (ride) => {
  if (ride?.userId && typeof ride.userId === 'object' && 'phone' in ride.userId) {
    return ride.userId.phone || '';
  }
  if (!ride?.userId) return '';
  const rider = await User.findById(ride.userId).select('phone').lean();
  return rider?.phone || '';
};

/** Drops from a dispatch candidate list any driver whose number booked the ride. */
export const withoutSelfBookedDrivers = async (ride, drivers = []) => {
  if (!drivers.length) return drivers;
  const riderPhone = await riderPhoneOf(ride);
  if (lastTenDigits(riderPhone).length !== 10) return drivers;

  const phones = new Map(
    (await Driver.find({ _id: { $in: drivers.map((driver) => driver._id) } }).select('phone').lean())
      .map((driver) => [String(driver._id), driver.phone]),
  );
  return drivers.filter((driver) => !isSamePhone(phones.get(String(driver._id)), riderPhone));
};

/** Refuses a driver taking a ride booked from their own number. */
export const assertNotSelfBooking = async (ride, driver) => {
  const riderPhone = await riderPhoneOf(ride);
  if (isSamePhone(driver?.phone, riderPhone)) {
    throw new ApiError(403, 'This ride was booked from your own phone number, so you cannot take it.');
  }
};
