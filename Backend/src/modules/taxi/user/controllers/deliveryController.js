import { createDeliveryRecord, getActiveDeliveryForIdentity, getDeliveryById, listDeliveriesForIdentity, quoteDelivery, saveParcelProof } from '../services/deliveryService.js';

export const getDeliveryQuote = async (req, res) => {
  const { vehicleTypeId, pickup, drop, parcel } = req.body || {};
  res.json({ success: true, data: await quoteDelivery({ vehicleTypeId, pickup, drop, parcel }) });
};

export const uploadParcelProof = async (req, res) => {
  const { stage, imageUrl } = req.body || {};
  // `results` and not `data`: the driver app reads this envelope.
  res.json({
    success: true,
    results: await saveParcelProof({ rideId: req.params.rideId, driverId: req.auth.sub, stage, imageUrl }),
  });
};

export const createDelivery = async (req, res) => {
  const { pickup, drop, pickupAddress, dropAddress, fare, vehicleTypeId, vehicleIconType, vehicleIconUrl, paymentMethod, parcel } = req.body;

  const delivery = await createDeliveryRecord({
    userId: req.auth.sub,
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
  });

  res.status(201).json({
    success: true,
    data: delivery,
  });
};

export const getMyActiveDelivery = async (req, res) => {
  const delivery = await getActiveDeliveryForIdentity({
    role: req.auth.role,
    entityId: req.auth.sub,
  });

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  res.json({
    success: true,
    data: delivery,
  });
};

export const getDelivery = async (req, res) => {
  const delivery = await getDeliveryById({
    deliveryId: req.params.deliveryId,
    role: req.auth.role,
    entityId: req.auth.sub,
  });

  res.json({
    success: true,
    data: delivery,
  });
};

export const listMyDeliveries = async (req, res) => {
  const deliveries = await listDeliveriesForIdentity({
    role: req.auth.role,
    entityId: req.auth.sub,
    limit: req.query.limit,
  });

  res.json({
    success: true,
    data: {
      results: deliveries,
      total: deliveries.length,
    },
  });
};
