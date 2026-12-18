import mongoose from 'mongoose';

/**
 * New-customer offer: a customer's first few rides (counted per phone number)
 * cost a fixed low price, e.g. ₹9. The driver is still paid as on a normal
 * ride: OHO credits the gap. A single document, edited from the admin panel,
 * and off until an admin switches it on.
 */
const newRiderOfferSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'new_rider_offer', unique: true },
    enabled: { type: Boolean, default: false },
    // What the rider pays for an offer ride.
    offer_price: { type: Number, default: 9, min: 0 },
    // How many of a phone number's first rides get the offer.
    rides_per_customer: { type: Number, default: 3, min: 1 },
    // Vehicle types the offer applies to. Empty means every ride vehicle.
    vehicle_type_ids: { type: [String], default: [] },
    updatedBy: { type: String, default: '' },
  },
  { timestamps: true },
);

export const NewRiderOfferSettings = mongoose.models.TaxiNewRiderOfferSettings
  || mongoose.model('TaxiNewRiderOfferSettings', newRiderOfferSettingsSchema);
