/**
 * Credits wallet top-ups that were paid but never reached the wallet.
 *
 * A Razorpay top-up is only credited when the app comes back and calls
 * "verify", or when Razorpay's redirect lands on our callback URL. Paying in a
 * UPI app (slice, GPay, PhonePe…) leaves our app for the UPI app; if the
 * checkout page is closed, killed in the background or never navigated back,
 * neither happens — Razorpay captures the money and the wallet never sees it.
 *
 * This sweep asks Razorpay for recent captured payments, picks out the wallet
 * top-ups (orders whose receipt starts uwal_ / dwal_, or driver payment links
 * tagged driver_wallet_topup) and credits any that are missing. Every credit
 * path — verify, callback and this sweep — goes through claimProviderPayment,
 * so a payment can only ever be credited once.
 */
import { resolveConfiguredGatewayCredentials } from './paymentGatewayService.js';
import { ProviderPaymentCredit } from './models/ProviderPaymentCredit.js';
import { PaymentIdentity } from './models/PaymentIdentity.js';
import { emitToDriver } from './dispatchService.js';
import { UserWallet } from '../user/models/UserWallet.js';
import { WalletTransaction } from '../driver/models/WalletTransaction.js';
import { applyDriverWalletAdjustment } from '../driver/services/walletService.js';

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const lookbackHours = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
// Each regular sweep looks back this far; the first sweep after a restart
// looks further so a deploy also picks up anything missed before it.
const SWEEP_LOOKBACK_HOURS = lookbackHours('WALLET_TOPUP_RECONCILE_LOOKBACK_HOURS', 72);
const STARTUP_LOOKBACK_HOURS = lookbackHours('WALLET_TOPUP_RECONCILE_STARTUP_LOOKBACK_HOURS', 24 * 10);
// A claim with no credit after this long belongs to a request that died
// mid-way; the sweep may take it over.
const STALE_CLAIM_MS = 10 * 60 * 1000;

const razorpayGet = async (path, { keyId, keySecret }) => {
  const credentials = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    headers: { Authorization: `Basic ${credentials}` },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(payload?.error?.description || `Razorpay GET ${path} failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return payload;
};

const isDuplicateKeyError = (error) => error?.code === 11000;

/**
 * Take the right to credit one payment. Returns true when this caller should
 * credit it, false when someone already has (or is doing so right now).
 */
export const claimProviderPayment = async ({ paymentId, orderId = '', target, targetId, amount, source }) => {
  const id = String(paymentId || '').trim();
  if (!id) return false;

  try {
    await ProviderPaymentCredit.create({
      provider: 'razorpay',
      paymentId: id,
      orderId,
      status: 'claimed',
      target,
      targetId: String(targetId || ''),
      amount,
      source,
    });
    return true;
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
  }

  // Already known. Only an abandoned claim, or a row the sweep had filed as
  // "not a wallet payment" before it knew better, can be taken over.
  const takeover = await ProviderPaymentCredit.findOneAndUpdate(
    {
      paymentId: id,
      $or: [
        { status: 'claimed', creditedAt: null, updatedAt: { $lt: new Date(Date.now() - STALE_CLAIM_MS) } },
        { status: 'not_wallet' },
      ],
    },
    { $set: { status: 'claimed', orderId, target, targetId: String(targetId || ''), amount, source } },
    { returnDocument: 'after' },
  ).lean();
  return Boolean(takeover);
};

export const markProviderPaymentCredited = (paymentId) =>
  ProviderPaymentCredit.updateOne(
    { paymentId: String(paymentId) },
    { $set: { status: 'credited', creditedAt: new Date() } },
  );

export const releaseProviderPayment = (paymentId) =>
  ProviderPaymentCredit.deleteOne({ paymentId: String(paymentId), status: 'claimed', creditedAt: null });

/**
 * Credit a rider's wallet for one Razorpay payment. The filter refuses the
 * update when the wallet already holds a transaction for this payment, so even
 * a payment credited before claims existed cannot be added a second time.
 */
export const creditUserWalletForRazorpayPayment = async ({
  userId,
  orderId,
  paymentId,
  amount,
  source = 'verify',
  paidAt = null,
}) => {
  await UserWallet.updateOne(
    { userId },
    { $setOnInsert: { userId, balance: 0, refundWallet: 0, transactions: [] } },
    { upsert: true },
  );

  const legacyCredit = await UserWallet.exists({ userId, 'transactions.providerPaymentId': paymentId });

  // The wallet keeps only its last 50 transactions. If the oldest one it still
  // holds is newer than this payment, an earlier credit may simply have been
  // trimmed away — crediting again could pay twice, so leave it to a human.
  if (!legacyCredit && paidAt) {
    const wallet = await UserWallet.findOne({ userId }).select('transactions').slice('transactions', 1).lean();
    const oldestKept = wallet?.transactions?.[0]?.createdAt;
    const full = await UserWallet.exists({ userId, 'transactions.49': { $exists: true } });
    if (full && oldestKept && new Date(oldestKept) > new Date(paidAt)) {
      console.warn(`[wallet-reconcile] NOT crediting ${paymentId} (Rs ${amount}, user ${userId}): wallet history no longer reaches back to the payment — check by hand`);
      return { credited: false, needsReview: true };
    }
  }

  if (legacyCredit) {
    await ProviderPaymentCredit.updateOne(
      { paymentId },
      { $setOnInsert: { provider: 'razorpay', orderId, target: 'user', targetId: String(userId), amount, source }, $set: { status: 'credited', creditedAt: new Date() } },
      { upsert: true },
    );
    return { credited: false };
  }

  const claimed = await claimProviderPayment({ paymentId, orderId, target: 'user', targetId: userId, amount, source });
  if (!claimed) return { credited: false };

  try {
    const result = await UserWallet.updateOne(
      { userId, 'transactions.providerPaymentId': { $ne: paymentId } },
      {
        $inc: { balance: amount },
        $push: {
          transactions: {
            $each: [{
              kind: 'credit',
              amount,
              title: 'Wallet Refilled',
              provider: 'razorpay',
              providerOrderId: orderId,
              providerPaymentId: paymentId,
            }],
            $slice: -50,
          },
        },
      },
    );
    await markProviderPaymentCredited(paymentId);
    return { credited: result.modifiedCount > 0 };
  } catch (error) {
    await releaseProviderPayment(paymentId).catch(() => {});
    throw error;
  }
};

/**
 * Credit a driver's wallet for one Razorpay payment. Not subject to the admin's
 * minimum top-up: the money has already been taken, so it must land.
 */
export const creditDriverWalletForRazorpayPayment = async ({
  driverId,
  orderId,
  paymentId,
  paymentLinkId = '',
  amount,
  source = 'verify',
}) => {
  const legacyCredit = await WalletTransaction.exists({ driverId, 'metadata.providerPaymentId': paymentId });
  if (legacyCredit) {
    await ProviderPaymentCredit.updateOne(
      { paymentId },
      { $setOnInsert: { provider: 'razorpay', orderId, target: 'driver', targetId: String(driverId), amount, source }, $set: { status: 'credited', creditedAt: new Date() } },
      { upsert: true },
    );
    return { credited: false };
  }

  const claimed = await claimProviderPayment({ paymentId, orderId, target: 'driver', targetId: driverId, amount, source });
  if (!claimed) return { credited: false };

  try {
    const result = await applyDriverWalletAdjustment({
      driverId,
      amount,
      type: 'top_up',
      description: 'Driver wallet top-up',
      metadata: {
        source: 'razorpay',
        provider: 'razorpay',
        providerOrderId: orderId,
        providerPaymentId: paymentId,
        providerPaymentLinkId: paymentLinkId,
        creditedBy: source,
      },
    });
    await markProviderPaymentCredited(paymentId);
    emitToDriver(driverId, 'driver:wallet:updated', { wallet: result.wallet, transaction: result.transaction });
    return { credited: true, wallet: result.wallet, transaction: result.transaction };
  } catch (error) {
    await releaseProviderPayment(paymentId).catch(() => {});
    throw error;
  }
};

/** Work out whether a captured payment is a wallet top-up, and whose. */
const classifyPayment = (payment, order) => {
  const receipt = String(order?.receipt || '');
  const orderNotes = order?.notes && typeof order.notes === 'object' ? order.notes : {};
  const paymentNotes = payment?.notes && typeof payment.notes === 'object' ? payment.notes : {};

  if (receipt.startsWith('uwal_') && orderNotes.userId) {
    return { target: 'user', targetId: String(orderNotes.userId) };
  }

  const driverId = orderNotes.driverId || paymentNotes.driverId;
  const isDriverTopup =
    receipt.startsWith('dwal_') ||
    orderNotes.source === 'driver_wallet_topup' ||
    paymentNotes.source === 'driver_wallet_topup';
  if (isDriverTopup && driverId) {
    return { target: 'driver', targetId: String(driverId) };
  }

  return null;
};

/**
 * Notes who paid with which UPI ID, for the incentive fraud score: a rider and
 * a driver sharing one is almost certainly one person. The payer is the rider
 * for their wallet top-ups and ride payments, the driver for theirs.
 */
const recordPaymentIdentity = async (payment, order) => {
  const orderNotes = order?.notes && typeof order.notes === 'object' ? order.notes : {};
  const paymentNotes = payment?.notes && typeof payment.notes === 'object' ? payment.notes : {};
  const wallet = classifyPayment(payment, order);
  let owner = wallet ? { type: wallet.target, id: wallet.targetId } : null;
  if (!owner && orderNotes.rideId && orderNotes.userId) owner = { type: 'user', id: String(orderNotes.userId) };
  if (!owner && paymentNotes.rideId && paymentNotes.userId) owner = { type: 'user', id: String(paymentNotes.userId) };

  await PaymentIdentity.updateOne(
    { paymentId: payment.id },
    {
      $setOnInsert: {
        vpa: String(payment.vpa || '').trim().toLowerCase(),
        ownerType: owner?.type || '',
        ownerId: owner?.id || '',
        paidAt: payment.created_at ? new Date(payment.created_at * 1000) : null,
      },
    },
    { upsert: true },
  );
};

export const runWalletTopupReconcile = async ({ lookbackHours: hours = SWEEP_LOOKBACK_HOURS } = {}) => {
  let credentials;
  try {
    credentials = await resolveConfiguredGatewayCredentials('razor_pay');
  } catch {
    return { skipped: 'razorpay-not-configured' };
  }

  const from = Math.floor((Date.now() - hours * 60 * 60 * 1000) / 1000);
  const summary = { checked: 0, credited: 0, failed: 0 };

  for (let skip = 0; skip < 5000; skip += 100) {
    const page = await razorpayGet(`/payments?from=${from}&count=100&skip=${skip}`, credentials);
    const items = Array.isArray(page?.items) ? page.items : [];

    const captured = items.filter((item) => item?.status === 'captured' && item?.id && item?.order_id);
    const known = new Set(
      (await ProviderPaymentCredit.find({ paymentId: { $in: captured.map((item) => item.id) } })
        .select('paymentId status creditedAt updatedAt')
        .lean())
        .filter((row) => row.status !== 'claimed' || row.creditedAt || Date.now() - new Date(row.updatedAt).getTime() < STALE_CLAIM_MS)
        .map((row) => row.paymentId),
    );
    const identityKnown = new Set(
      (await PaymentIdentity.find({ paymentId: { $in: captured.map((item) => item.id) } }).select('paymentId').lean())
        .map((row) => row.paymentId),
    );

    for (const payment of captured) {
      const needsCredit = !known.has(payment.id);
      const needsIdentity = !identityKnown.has(payment.id);
      if (!needsCredit && !needsIdentity) continue;
      if (needsCredit) summary.checked += 1;
      try {
        const order = await razorpayGet(`/orders/${encodeURIComponent(payment.order_id)}`, credentials);
        if (needsIdentity) await recordPaymentIdentity(payment, order);
        if (!needsCredit) continue;
        const owner = classifyPayment(payment, order);
        if (!owner) {
          await ProviderPaymentCredit.updateOne(
            { paymentId: payment.id },
            { $setOnInsert: { provider: 'razorpay', orderId: payment.order_id, status: 'not_wallet', source: 'reconcile' } },
            { upsert: true },
          );
          continue;
        }

        const amount = Math.round(Number(payment.amount || 0)) / 100;
        if (!(amount > 0)) continue;

        const result = owner.target === 'user'
          ? await creditUserWalletForRazorpayPayment({
            userId: owner.targetId,
            orderId: payment.order_id,
            paymentId: payment.id,
            amount,
            source: 'reconcile',
            paidAt: payment.created_at ? new Date(payment.created_at * 1000) : null,
          })
          : await creditDriverWalletForRazorpayPayment({
            driverId: owner.targetId, orderId: payment.order_id, paymentId: payment.id, amount, source: 'reconcile',
          });

        if (result.credited) {
          summary.credited += 1;
          console.warn(`[wallet-reconcile] credited missed top-up ${payment.id}: Rs ${amount} to ${owner.target} ${owner.targetId} (method ${payment.method || '?'}${payment.vpa ? `, ${payment.vpa}` : ''})`);
        }
      } catch (error) {
        summary.failed += 1;
        console.error(`[wallet-reconcile] could not process ${payment.id}:`, error?.message || error);
      }
    }

    if (items.length < 100) break;
  }

  return summary;
};

let sweepTimer = null;

export const startWalletTopupReconcileLoop = () => {
  if (sweepTimer) return;
  const run = (hours) => {
    runWalletTopupReconcile({ lookbackHours: hours })
      .then((summary) => {
        if (summary?.credited || summary?.failed) console.warn('[wallet-reconcile] sweep', summary);
      })
      .catch((error) => console.error('[wallet-reconcile] sweep failed', error?.message || error));
  };
  // Let the server finish booting before the first, wider sweep.
  setTimeout(() => run(STARTUP_LOOKBACK_HOURS), 30 * 1000).unref?.();
  sweepTimer = setInterval(() => run(SWEEP_LOOKBACK_HOURS), SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
};
