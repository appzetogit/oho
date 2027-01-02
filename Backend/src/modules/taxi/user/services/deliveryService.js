import mongoose from 'mongoose';
import { ApiError } from '../../../../utils/ApiError.js';
import { normalizePoint } from '../../../../utils/geo.js';
import { GoodsType } from '../../admin/models/GoodsType.js';
import { Vehicle } from '../../admin/models/Vehicle.js';
import { startDispatchFlow } from '../../services/dispatchService.js';
import { haversineMeters } from '../../services/fareGuardRules.js';
import { resolveRoute } from '../../services/routingService.js';
import { Delivery } from '../models/Delivery.js';
import { Ride } from '../models/Ride.js';
import { maxParcelWeightKg, parcelFare, parcelWeightProblem } from './parcelRules.js';
import {
  createRideRecord,
  ensureRideParticipantAccess,
  getActiveRideForIdentity,
  getRideDetails,
  getRideRoom,
  listRideHistoryForIdentity,
  serializeRideRealtime,
} from '../../services/rideService.js';

const ensureParcelRide = (ride) => {
  if (!ride || String(ride.serviceType || ride.type || 'ride').toLowerCase() !== 'parcel') {
    throw new ApiError(404, 'Delivery not found');
  }

  return ride;
};

const normalizeVehicleLabel = (value = '') =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');

const getVehicleTokens = (vehicle = {}) =>
  [
    vehicle?.name,
    vehicle?.vehicle_type,
    vehicle?.icon_types,
    String(vehicle?.name || '').replace(/\s+/g, '_'),
  ]
    .map(normalizeVehicleLabel)
    .filter(Boolean);

const goodsTypeAllowsVehicle = (goodsType, vehicle) => {
  const allowedLabels = String(goodsType?.goods_types_for || goodsType?.goods_type_for || 'both')
    .split(',')
    .map(normalizeVehicleLabel)
    .filter(Boolean);

  if (!allowedLabels.length || allowedLabels.includes('both') || allowedLabels.includes('all')) {
    return true;
  }

  const tokens = getVehicleTokens(vehicle);
  return allowedLabels.some((label) => tokens.some((token) => token.includes(label) || label.includes(token)));
};

const ensureDeliveryVehicleAllowed = async ({ vehicleTypeId, parcel }) => {
  const category = String(parcel?.category || '').trim();

  if (!vehicleTypeId || !category) {
    return;
  }

  const [goodsType, vehicle] = await Promise.all([
    GoodsType.findOne({
      goods_type_name: { $regex: `^${category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
      active: 1,
    })
      .select('goods_type_name goods_types_for goods_type_for')
      .lean(),
    Vehicle.findById(vehicleTypeId).select('name vehicle_type icon_types').lean(),
  ]);

  if (!goodsType || !vehicle) {
    return;
  }

  if (!goodsTypeAllowsVehicle(goodsType, vehicle)) {
    throw new ApiError(400, `${goodsType.goods_type_name || category} is not allowed for the selected vehicle type`);
  }
};

const ROUTE_BUDGET_MS = 3500;

/**
 * Road distance, like rides. The straight line is only used when the router
 * doesn't answer. Routes are cached, so a quote and its booking agree.
 */
const resolveParcelDistanceMeters = async (pickupCoords, dropCoords) => {
  let timer;
  const route = await Promise.race([
    resolveRoute({
      origin: `${pickupCoords[1]},${pickupCoords[0]}`,
      destination: `${dropCoords[1]},${dropCoords[0]}`,
      provider: 'osrm',
    }),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ROUTE_BUDGET_MS); }),
  ]).catch(() => null).finally(() => clearTimeout(timer));
  return Math.max(Number(route?.distanceMeters) || 0, haversineMeters(pickupCoords, dropCoords) || 0);
};

const loadParcelVehicle = async (vehicleTypeId) => {
  const vehicle = mongoose.Types.ObjectId.isValid(String(vehicleTypeId || ''))
    ? await Vehicle.findById(vehicleTypeId)
      .select('name icon_types active status transport_type delivery_distance_pricing service_tax max_parcel_weight_kg')
      .lean()
    : null;
  if (!vehicle) throw new ApiError(400, 'Choose a delivery vehicle');
  return vehicle;
};

/**
 * Parcel vehicles are their own vehicle types, but drivers are registered on
 * the ride ones (Bike, Auto). Without the matching ride types here no driver
 * would ever be offered a parcel.
 */
const parcelDispatchVehicleTypeIds = async (vehicle) => {
  const sameKind = await Vehicle.find({
    active: true,
    icon_types: vehicle.icon_types,
    transport_type: { $in: ['taxi', 'both'] },
  }).select('_id').lean();
  return [vehicle._id, ...sameKind.map((item) => item._id)].map(String);
};

/** The price the booking will charge, for the app to show first. */
export const quoteDelivery = async ({ vehicleTypeId, pickup, drop, parcel }) => {
  const pickupCoords = normalizePoint(pickup, 'pickup');
  const dropCoords = normalizePoint(drop, 'drop');
  const vehicle = await loadParcelVehicle(vehicleTypeId);
  await ensureDeliveryVehicleAllowed({ vehicleTypeId, parcel });
  const weightProblem = parcelWeightProblem(vehicle, parcel?.weight);
  if (weightProblem) throw new ApiError(400, weightProblem);

  const fare = parcelFare(vehicle, (await resolveParcelDistanceMeters(pickupCoords, dropCoords)) / 1000);
  if (!(fare.total > 0)) throw new ApiError(400, `No parcel price is set for ${vehicle.name} yet`);
  return {
    vehicleTypeId: String(vehicle._id),
    vehicleName: vehicle.name,
    maxWeightKg: maxParcelWeightKg(vehicle),
    ...fare,
  };
};

export const serializeDeliveryRealtime = (ride) => {
  const serializedRide = serializeRideRealtime(ride);

  return {
    ...serializedRide,
    deliveryId: ride.deliveryId?._id ? String(ride.deliveryId._id) : ride.deliveryId ? String(ride.deliveryId) : null,
    rideId: String(ride._id),
    room: getRideRoom(ride._id),
    type: 'parcel',
    serviceType: 'parcel',
  };
};

export const createDeliveryRecord = async ({
  userId,
  pickup,
  drop,
  pickupAddress,
  dropAddress,
  fare,
  vehicleTypeId,
  vehicleIconType,
  vehicleIconUrl,
  paymentMethod,
  parcel,
}) => {
  await ensureDeliveryVehicleAllowed({ vehicleTypeId, parcel });
  const pickupCoords = normalizePoint(pickup, 'pickup');
  const dropCoords = normalizePoint(drop, 'drop');
  const vehicle = await loadParcelVehicle(vehicleTypeId);
  const weightProblem = parcelWeightProblem(vehicle, parcel?.weight);
  if (weightProblem) throw new ApiError(400, weightProblem);

  const distanceMeters = await resolveParcelDistanceMeters(pickupCoords, dropCoords);
  const { total } = parcelFare(vehicle, distanceMeters / 1000);
  const resolvedFare = total > 0 ? total : Number(fare || 0);
  if (!(resolvedFare > 0)) throw new ApiError(400, `No parcel price is set for ${vehicle.name} yet`);

  const ride = await createRideRecord({
    userId,
    pickupCoords,
    dropCoords,
    pickupAddress,
    dropAddress,
    fare: resolvedFare,
    estimatedDistanceMeters: Math.round(distanceMeters),
    vehicleTypeId,
    vehicleTypeIds: await parcelDispatchVehicleTypeIds(vehicle),
    vehicleIconType: vehicleIconType || vehicle.icon_types,
    vehicleIconUrl,
    paymentMethod,
    transport_type: 'delivery',
    serviceType: 'parcel',
    // Proof photos are only ever taken by the driver.
    parcel: { ...parcel, pickupProof: undefined, deliveryProof: undefined },
  });

  await startDispatchFlow(ride);

  const detailedRide = await getRideDetails(ride._id);
  return serializeDeliveryRealtime(ensureParcelRide(detailedRide));
};

export const getActiveDeliveryForIdentity = async ({ role, entityId }) => {
  const ride = await getActiveRideForIdentity({ role, entityId });

  if (!ride) {
    return null;
  }

  if (String(ride.serviceType || ride.type || 'ride').toLowerCase() !== 'parcel') {
    return null;
  }

  return serializeDeliveryRealtime(ride);
};

export const getDeliveryById = async ({ deliveryId, role, entityId }) => {
  const delivery = await Delivery.findById(deliveryId).select('rideId');

  if (!delivery?.rideId) {
    throw new ApiError(404, 'Delivery not found');
  }

  await ensureRideParticipantAccess({ rideId: delivery.rideId, role, entityId });
  const ride = await getRideDetails(delivery.rideId);
  return serializeDeliveryRealtime(ensureParcelRide(ride));
};

export const listDeliveriesForIdentity = async ({ role, entityId, limit }) => {
  const rides = await listRideHistoryForIdentity({ role, entityId, limit });
  return rides
    .filter((ride) => String(ride.serviceType || ride.type || 'ride').toLowerCase() === 'parcel')
    .map((ride) => ({
      ...ride,
      type: 'parcel',
      serviceType: 'parcel',
    }));
};

const PROOF_FIELDS = { pickup: 'pickupProof', delivery: 'deliveryProof' };

/**
 * The driver's photo of the parcel at pickup or hand-over. The driver app will
 * not start or finish a parcel trip until the matching photo is saved here.
 */
export const saveParcelProof = async ({ rideId, driverId, stage, imageUrl }) => {
  const field = PROOF_FIELDS[String(stage || '').trim().toLowerCase()];
  if (!field) throw new ApiError(400, 'stage must be "pickup" or "delivery"');
  const url = String(imageUrl || '').trim();
  if (!/^(https?:\/\/|\/uploads\/)\S+$/i.test(url)) throw new ApiError(400, 'imageUrl must be an uploaded photo');
  if (!mongoose.Types.ObjectId.isValid(String(rideId))) throw new ApiError(400, 'Invalid ride id');

  const proof = { url, at: new Date() };
  const ride = await Ride.findOneAndUpdate(
    { _id: rideId, driverId, serviceType: 'parcel', status: { $in: ['accepted', 'ongoing'] } },
    { $set: { [`parcel.${field}`]: proof } },
    { returnDocument: 'after' },
  ).select('parcel deliveryId').lean();
  if (!ride) throw new ApiError(404, 'Active parcel not found');
  // The apps read the parcel from the delivery record when there is one.
  if (ride.deliveryId) {
    await Delivery.updateOne({ _id: ride.deliveryId }, { $set: { [`parcel.${field}`]: proof } });
  }
  return { pickupProof: ride.parcel?.pickupProof || null, deliveryProof: ride.parcel?.deliveryProof || null };
};
