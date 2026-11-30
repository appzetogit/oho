/**
 * Network and position signals recorded on each ride, for the fraud score
 * that decides whether the ride earns the driver incentive (see
 * rideRiskScore in rideIncentives/services/incentiveRules.js).
 *
 * The pattern they catch: a driver books from a second phone at home and
 * accepts on their own, both phones on the same Wi-Fi, the driver already
 * standing at the "pickup". Every function here is best effort and never
 * throws: a failure to record a signal must never fail a booking or accept.
 */
import { Driver } from '../driver/models/Driver.js';
import { Ride } from '../user/models/Ride.js';
import { haversineMeters } from './fareGuardRules.js';

const PRIVATE_OR_LOCAL = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc|fd|fe80)/i;

const expandIpv6 = (ip) => {
  const [head, tail = ''] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = ip.includes('::') && tail ? tail.split(':') : [];
  const fill = ip.includes('::') ? Array(Math.max(0, 8 - left.length - right.length)).fill('0') : [];
  return [...left, ...fill, ...right].map((part) => part.toLowerCase().replace(/^0+(?=.)/, ''));
};

/**
 * One key per network: the full address for IPv4, the /64 prefix for IPv6
 * (one home connection usually gets one /64, with a different address per
 * device). '' when there is no usable public address.
 */
export const networkKeyOf = (rawIp) => {
  let ip = String(rawIp || '').trim();
  if (ip.toLowerCase().startsWith('::ffff:')) ip = ip.slice(7);
  if (!ip || ip === 'unknown' || PRIVATE_OR_LOCAL.test(ip)) return '';
  if (ip.includes(':')) return `${expandIpv6(ip).slice(0, 4).join(':')}::/64`;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : '';
};

/**
 * The client's address as nginx saw it. X-Real-IP first: nginx sets it
 * itself, whereas the left end of X-Forwarded-For can be written by the client.
 */
export const clientIpFromHeaders = (headers = {}, fallback = '') => {
  const realIp = headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
  const forwardedFor = headers['x-forwarded-for'];
  if (typeof forwardedFor === 'string' && forwardedFor.trim()) return forwardedFor.split(',')[0].trim();
  return String(fallback || '');
};

export const recordBookingSignals = async (rideId, clientIp) => {
  try {
    const bookingNetwork = networkKeyOf(clientIp);
    if (!rideId || !bookingNetwork) return;
    await Ride.updateOne({ _id: rideId }, { $set: { 'fraudSignals.bookingNetwork': bookingNetwork } });
  } catch (error) {
    console.warn('[risk-signals] booking signal not saved:', error?.message || error);
  }
};

export const recordAcceptSignals = async (rideId, driverId, clientIp) => {
  try {
    if (!rideId || !driverId) return;
    const [ride, driver] = await Promise.all([
      Ride.findById(rideId).select('pickupLocation').lean(),
      Driver.findById(driverId).select('location').lean(),
    ]);
    const distance = haversineMeters(driver?.location?.coordinates || [], ride?.pickupLocation?.coordinates || []);
    const set = {};
    const acceptNetwork = networkKeyOf(clientIp);
    if (acceptNetwork) set['fraudSignals.acceptNetwork'] = acceptNetwork;
    if (Number.isFinite(distance)) set['fraudSignals.acceptDistanceMeters'] = Math.round(distance);
    if (Object.keys(set).length) await Ride.updateOne({ _id: rideId }, { $set: set });
  } catch (error) {
    console.warn('[risk-signals] accept signal not saved:', error?.message || error);
  }
};
