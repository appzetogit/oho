import mongoose from 'mongoose';

/**
 * Which rider or driver paid with which UPI ID, one row per Razorpay
 * payment. Filled by the wallet reconcile sweep, which already reads every
 * recent payment. A rider and a driver sharing a UPI ID are almost certainly
 * the same person, which the incentive fraud score treats as strong evidence.
 */
const paymentIdentitySchema = new mongoose.Schema(
  {
    paymentId: { type: String, required: true, unique: true },
    vpa: { type: String, default: '' }, // lower-cased UPI ID, '' for non-UPI payments
    ownerType: { type: String, enum: ['user', 'driver', ''], default: '' },
    ownerId: { type: String, default: '' },
    paidAt: { type: Date, default: null },
  },
  { timestamps: true },
);

paymentIdentitySchema.index({ ownerType: 1, ownerId: 1 });
paymentIdentitySchema.index({ vpa: 1 });

export const PaymentIdentity =
  mongoose.models.TaxiPaymentIdentity ||
  mongoose.model('TaxiPaymentIdentity', paymentIdentitySchema, 'taxi_payment_identities');
