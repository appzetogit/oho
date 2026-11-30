import mongoose from 'mongoose';

/**
 * One row per gateway payment that has been (or is being) turned into a wallet
 * credit. The unique paymentId is what stops the same payment being credited
 * twice when the app's verify call, the redirect callback and the background
 * reconcile all see it at once — and it works across pm2 instances, which an
 * in-memory lock would not.
 *
 * status:
 *   claimed     a caller is crediting it right now (creditedAt is null)
 *   credited    the wallet has the money
 *   not_wallet  a payment for something else (a ride, a bus ticket): the
 *               reconcile records it so it does not look it up again
 */
const providerPaymentCreditSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true, default: 'razorpay' },
    paymentId: { type: String, required: true, unique: true },
    orderId: { type: String, default: '' },
    status: { type: String, enum: ['claimed', 'credited', 'not_wallet'], required: true },
    target: { type: String, enum: ['user', 'driver', ''], default: '' },
    targetId: { type: String, default: '' },
    amount: { type: Number, default: 0 },
    source: { type: String, default: '' },
    creditedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

export const ProviderPaymentCredit =
  mongoose.models.TaxiProviderPaymentCredit ||
  mongoose.model('TaxiProviderPaymentCredit', providerPaymentCreditSchema, 'taxi_provider_payment_credits');
