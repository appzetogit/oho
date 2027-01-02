import mongoose from 'mongoose';
import { env } from '../../../../config/env.js';
import { ApiError } from '../../../../utils/ApiError.js';
import { SetPrice } from '../../admin/models/SetPrice.js';
import { Vehicle } from '../../admin/models/Vehicle.js';
import { Driver } from '../models/Driver.js';
import { WalletTransaction } from '../models/WalletTransaction.js';
import { Ride } from '../../user/models/Ride.js';
import { getWalletSettings } from '../../services/appSettingsService.js';
import { RideIncentivePayout } from '../../rideIncentives/models/RideIncentivePayout.js';
import { RideIncentiveSettings } from '../../rideIncentives/models/RideIncentiveSettings.js';
import {
  incentiveHoldStart,
  normalizeIncentiveSettings,
} from '../../rideIncentives/services/incentiveRules.js';
import { newRiderOfferTopUp } from '../../rideIncentives/services/newRiderOfferRules.js';
import { DEFAULT_MINIMUM_BALANCE_AFTER_WITHDRAWAL, maxWithdrawalAmount } from './withdrawalRules.js';

const normalizeAmount = (value, fieldName = 'amount') => {
  const amount = Number(value);

  if (!Number.isFinite(amount)) {
    throw new ApiError(400, `${fieldName} must be a valid number`);
  }

  return Math.round(amount * 100) / 100;
};

const normalizePaymentMethod = (value) => (
  String(value || '').trim().toLowerCase() === 'cash' ? 'cash' : 'online'
);

const normalizeCommissionType = (value) => {
  const numericValue = Number(value);
  return numericValue === 1 ? 'percentage' : 'fixed';
};

const computeCommissionAmount = ({ fare, type, value }) => {
  const safeFare = normalizeAmount(fare, 'fare');
  const safeValue = Math.max(normalizeAmount(value || 0, 'commission'), 0);

  if (normalizeCommissionType(type) === 'percentage') {
    return Math.min(Math.round((safeFare * safeValue)) / 100, safeFare);
  }

  return Math.min(safeValue, safeFare);
};

/** The commission settlement would take on this ride, for showing on the offer. */
export const estimateRideCommission = async (ride) => {
  // Settlement reads a full ride document, where a missing commission is 0, so
  // it always uses what's saved on the ride. Some callers pass plain objects, so
  // apply the same defaults here or the offer and the payment could disagree.
  const snapshot = ride.pricingSnapshot || {};
  return computeCommissionAmount({
    // On a new-customer offer ride, commission is on the normal fare (see settlement).
    fare: ride.newRiderOffer?.applied ? (ride.newRiderOffer.normalFare || 0) : (ride.fare || 0),
    type: Number(snapshot.admin_commission_type_from_driver ?? 1),
    value: Number(snapshot.admin_commission_from_driver ?? 0),
  });
};

const resolveCommissionConfigForRide = async (ride, session) => {
  if (ride?.pricingSnapshot?.admin_commission_from_driver !== undefined) {
    return {
      source: ride.pricingSnapshot?.setPriceId ? 'ride_snapshot' : 'ride_snapshot_fallback',
      type: Number(ride.pricingSnapshot?.admin_commission_type_from_driver ?? 1),
      value: Number(ride.pricingSnapshot?.admin_commission_from_driver ?? 0),
    };
  }

  if (ride?.vehicleTypeId) {
    const normalizedServiceType = String(ride?.serviceType || '').trim().toLowerCase();
    const savedTransportType = String(ride.transport_type || '').trim().toLowerCase();
    const normalizedTransportType =
      normalizedServiceType === 'parcel'
        ? (savedTransportType === 'delivery' || savedTransportType === 'both' ? savedTransportType : 'delivery')
        : (savedTransportType || 'taxi');
    const filters = [
      {
        vehicle_type: ride.vehicleTypeId,
        active: 1,
        status: 'active',
        ...(ride.service_location_id ? { service_location_id: ride.service_location_id } : {}),
        transport_type: normalizedTransportType,
      },
      {
        vehicle_type: ride.vehicleTypeId,
        active: 1,
        status: 'active',
        ...(ride.service_location_id ? { service_location_id: ride.service_location_id } : {}),
        transport_type: 'both',
      },
      {
        vehicle_type: ride.vehicleTypeId,
        active: 1,
        status: 'active',
        transport_type: normalizedTransportType,
      },
      {
        vehicle_type: ride.vehicleTypeId,
        active: 1,
        status: 'active',
        transport_type: 'both',
      },
    ];

    for (const filter of filters) {
      const setPrice = await SetPrice.findOne(filter).sort({ updatedAt: -1, createdAt: -1 }).session(session).lean();
      if (setPrice) {
        return {
          source: 'set_price_lookup',
          type: Number(setPrice.admin_commission_type_from_driver ?? 1),
          value: Number(setPrice.admin_commission_from_driver ?? 0),
          setPriceId: setPrice._id,
        };
      }
    }

    if (normalizedServiceType === 'parcel') {
      const vehicle = await Vehicle.findById(ride.vehicleTypeId)
        .select('admin_commission_type_from_driver admin_commission_from_driver')
        .session(session)
        .lean();

      if (vehicle) {
        return {
          source: 'vehicle_type_parcel_fallback',
          type: Number(vehicle.admin_commission_type_from_driver ?? 1),
          value: Number(vehicle.admin_commission_from_driver ?? 0),
        };
      }
    }
  }

  return {
    source: 'env_fallback',
    type: 1,
    value: Number(env.driverWallet.commissionPercent || 0),
  };
};

const toNonNegativeNumber = (value, fallback = 0) => {
  const numericValue = Number(value);
  return Number.isFinite(numericValue) && numericValue >= 0 ? numericValue : fallback;
};

const isEnabledSetting = (value, fallback = true) => {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
};

const resolveWalletRules = async () => {
  const walletSettings = await getWalletSettings();
  const configuredMinimumBalance = Number(walletSettings.driver_wallet_minimum_amount_to_get_an_order);
  const minimumBalanceForOrders = Number.isFinite(configuredMinimumBalance)
    ? Math.round(configuredMinimumBalance * 100) / 100
    : -toNonNegativeNumber(env.driverWallet.defaultCashLimit, 500);

  return {
    minimumBalanceForOrders,
    cashLimit: Math.abs(Math.min(minimumBalanceForOrders, 0)),
    minimumTopUpAmount: toNonNegativeNumber(walletSettings.minimum_amount_added_to_wallet, 0),
    minimumTransferAmount: toNonNegativeNumber(walletSettings.minimum_wallet_amount_for_transfer, 0),
    minimumBalanceAfterWithdrawal: String(walletSettings.driver_minimum_balance_after_withdrawal ?? '').trim() === ''
      ? DEFAULT_MINIMUM_BALANCE_AFTER_WITHDRAWAL
      : toNonNegativeNumber(
        walletSettings.driver_minimum_balance_after_withdrawal,
        DEFAULT_MINIMUM_BALANCE_AFTER_WITHDRAWAL,
      ),
    isWalletEnabled: isEnabledSetting(walletSettings.show_wallet_feature_for_driver, true),
    isTransferEnabled: isEnabledSetting(walletSettings.enable_wallet_transfer_driver, true),
  };
};

/**
 * The live rule for taking orders, for matching drivers. wallet.isBlocked on the
 * driver is only recalculated when the wallet moves, so after an admin changes
 * the minimum it can be wrong for days; compare the balance to this instead.
 */
export const getDriverOrderWalletRule = async () => {
  const rules = await resolveWalletRules();
  return {
    isWalletEnabled: rules.isWalletEnabled,
    minimumBalanceForOrders: rules.minimumBalanceForOrders,
  };
};

const getWalletSnapshot = async (driver) => {
  const rules = await resolveWalletRules();
  const balance = Number(driver?.wallet?.balance || 0);

  return {
    balance,
    cashLimit: rules.cashLimit,
    minimumBalanceForOrders: rules.minimumBalanceForOrders,
    availableForOrders: Math.round((balance - rules.minimumBalanceForOrders) * 100) / 100,
    isBlocked: Boolean(driver?.wallet?.isBlocked),
    rules,
  };
};

/**
 * Ride incentives paid to this driver that are still inside the hold window,
 * and so cannot be withdrawn yet. 0 when the hold is switched off.
 */
export const getHeldIncentive = async (driverId, now = new Date()) => {
  if (!driverId) return { amount: 0, holdDays: 0 };
  const settings = normalizeIncentiveSettings(
    (await RideIncentiveSettings.findOne({ key: 'ride_incentive' }).lean()) || {},
  );
  const holdDays = settings.incentive_hold_days;
  const since = incentiveHoldStart(holdDays, now);
  if (!since) return { amount: 0, holdDays: 0 };

  const driverObjectId = new mongoose.Types.ObjectId(String(driverId));
  const [[row], [offerRow]] = await Promise.all([
    RideIncentivePayout.aggregate([
      { $match: { driverId: driverObjectId, status: 'paid', paidAt: { $gte: since } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
    // New-customer offer top-ups are company money too, held the same way.
    WalletTransaction.aggregate([
      { $match: { driverId: driverObjectId, 'metadata.source': 'new_rider_offer', createdAt: { $gte: since } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
  ]);
  const total = (Number(row?.total) || 0) + (Number(offerRow?.total) || 0);
  return { amount: Math.round(total * 100) / 100, holdDays };
};

export const serializeDriverWallet = async (driver) => {
  const wallet = await getWalletSnapshot(driver);
  const isBelowMinimumBalance = wallet.balance < wallet.minimumBalanceForOrders;
  // Best effort: if this lookup fails the wallet still loads, with nothing held.
  const held = await getHeldIncentive(driver?._id).catch(() => ({ amount: 0, holdDays: 0 }));

  return {
    balance: wallet.balance,
    heldIncentiveAmount: held.amount,
    incentiveHoldDays: held.holdDays,
    minimumBalanceAfterWithdrawal: wallet.rules.minimumBalanceAfterWithdrawal,
    withdrawableBalance: maxWithdrawalAmount({
      balance: wallet.balance,
      heldAmount: held.amount,
      minimumBalance: wallet.rules.minimumBalanceAfterWithdrawal,
    }),
    cashLimit: wallet.cashLimit,
    minimumBalanceForOrders: wallet.minimumBalanceForOrders,
    availableForOrders: wallet.availableForOrders,
    isWalletEnabled: wallet.rules.isWalletEnabled,
    isTransferEnabled: wallet.rules.isTransferEnabled,
    minimumTopUpAmount: wallet.rules.minimumTopUpAmount,
    minimumTransferAmount: wallet.rules.minimumTransferAmount,
    isBlocked: wallet.isBlocked || !wallet.rules.isWalletEnabled || isBelowMinimumBalance,
  };
};

export const ensureDriverWalletCanAcceptRide = async (driverOrId, { session } = {}) => {
  const driver =
    typeof driverOrId === 'object' && driverOrId?._id
      ? driverOrId
      : await Driver.findById(driverOrId).session(session);

  if (!driver) {
    throw new ApiError(404, 'Driver not found');
  }

  const wallet = await getWalletSnapshot(driver);
  const isBelowMinimumBalance = wallet.balance < wallet.minimumBalanceForOrders;
  const isBlocked = !wallet.rules.isWalletEnabled || isBelowMinimumBalance;

  if (isBlocked) {
    await Driver.findByIdAndUpdate(driver._id, {
      'wallet.cashLimit': wallet.cashLimit,
      'wallet.isBlocked': true,
    });
    throw new ApiError(403, wallet.rules.isWalletEnabled
      ? 'Driver wallet minimum balance is not met. Please top up to accept rides.'
      : 'Driver wallet is disabled by admin.');
  }

  if (Number(driver?.wallet?.cashLimit) !== wallet.cashLimit || driver?.wallet?.isBlocked) {
    await Driver.findByIdAndUpdate(driver._id, {
      'wallet.cashLimit': wallet.cashLimit,
      'wallet.isBlocked': false,
    });
  }

  return wallet;
};

export const applyDriverWalletAdjustment = async ({
  driverId,
  amount,
  type,
  rideId = null,
  description = '',
  metadata = {},
  session = null,
}) => {
  const normalizedAmount = normalizeAmount(amount);

  if (!normalizedAmount) {
    throw new ApiError(400, 'Wallet adjustment amount cannot be zero');
  }

  const driver = await Driver.findById(driverId).session(session);

  if (!driver) {
    throw new ApiError(404, 'Driver not found');
  }

  const before = await getWalletSnapshot(driver);
  const balanceAfter = Math.round((before.balance + normalizedAmount) * 100) / 100;
  const isBlockedAfter = !before.rules.isWalletEnabled || balanceAfter < before.minimumBalanceForOrders;

  const updatedDriver = await Driver.findByIdAndUpdate(
    driverId,
    {
      $inc: { 'wallet.balance': normalizedAmount },
      $set: {
        'wallet.cashLimit': before.cashLimit,
        'wallet.isBlocked': isBlockedAfter,
      },
    },
    { returnDocument: 'after', session },
  );

  const [transaction] = await WalletTransaction.create(
    [
      {
        driverId,
        rideId,
        type,
        amount: normalizedAmount,
        balanceBefore: before.balance,
        balanceAfter,
        cashLimit: before.cashLimit,
        isBlockedAfter,
        description,
        metadata,
      },
    ],
    { session },
  );

  return {
    driver: updatedDriver,
    wallet: await serializeDriverWallet(updatedDriver),
    transaction,
  };
};

/**
 * One-time joining bonus, credited when a driver is first approved.
 *
 * Claims the grant before paying it: the updateOne only matches while
 * joiningBonusGrantedAt is still null, so whichever call wins the race is the
 * only one that credits. Approving twice, un-approving and re-approving, or two
 * admins clicking at the same moment across our four instances all pay once.
 *
 * Returns null when there was nothing to do, so callers can stay quiet.
 */
export const grantDriverJoiningBonus = async ({ driverId, grantedBy = null }) => {
  // The admin's wallet settings decide this. The server's own value is only for
  // an install where nobody has set an amount yet.
  const walletSettings = await getWalletSettings();
  if (!isEnabledSetting(walletSettings.enable_joining_bonus, true)) {
    return null;
  }
  const configuredAmount = Number(walletSettings.joining_bonus_for_driver);
  const amount = normalizeAmount(
    Number.isFinite(configuredAmount) ? configuredAmount : env.driverWallet.joiningBonus,
  );

  if (!amount || amount <= 0) {
    return null;
  }

  const claim = await Driver.updateOne(
    { _id: driverId, joiningBonusGrantedAt: null },
    { $set: { joiningBonusGrantedAt: new Date() } },
  );

  if (!claim.modifiedCount) {
    return null;
  }

  try {
    return await applyDriverWalletAdjustment({
      driverId,
      amount,
      type: 'adjustment',
      description: 'Joining bonus on approval',
      metadata: { reason: 'driver_joining_bonus', grantedBy },
    });
  } catch (error) {
    // Release the claim so a retry can still pay them. Leaving it set would mark
    // the bonus as given when no money ever moved.
    await Driver.updateOne({ _id: driverId }, { $set: { joiningBonusGrantedAt: null } }).catch(() => null);
    throw error;
  }
};

/**
 * Add money a driver has paid in to their wallet.
 *
 * No transaction: this database is a standalone MongoDB, which cannot start
 * one, so every call that opened a transaction failed outright. Nothing is lost
 * by dropping it here — the only write is the wallet adjustment itself, and the
 * checks above it read settings rather than change anything.
 */
export const topUpDriverWallet = async ({ driverId, amount, metadata = {} }) => {
  const walletSettings = await getWalletSettings();
  if (!isEnabledSetting(walletSettings.show_wallet_feature_for_driver, true)) {
    throw new ApiError(403, 'Driver wallet is disabled by admin');
  }

  const minimumTopUpAmount = toNonNegativeNumber(walletSettings.minimum_amount_added_to_wallet, 0);
  const normalizedTopUpAmount = Math.abs(normalizeAmount(amount));

  if (minimumTopUpAmount > 0 && normalizedTopUpAmount < minimumTopUpAmount) {
    throw new ApiError(400, `amount must be at least ${minimumTopUpAmount}`);
  }

  return applyDriverWalletAdjustment({
    driverId,
    amount: normalizedTopUpAmount,
    type: 'top_up',
    description: 'Driver wallet top-up',
    metadata: {
      ...metadata,
      minimumTopUpAmount,
    },
  });
};

/**
 * Settle a finished ride: take commission from a cash ride, or credit the
 * driver's earnings on an online one.
 *
 * No transaction: production is a standalone MongoDB, which cannot start one,
 * so a transaction here threw every time and no ride was ever settled. Instead
 * the ride is claimed first by stamping walletSettledAt in a single atomic
 * update, so only one caller can ever settle a given ride; if a wallet write
 * then fails, the stamp is cleared so the ride can be retried.
 *
 * An online ride writes two ledger rows. Without a transaction the first can
 * land and the second fail, so each row is skipped on retry when the ride
 * already has one of that type — a retry finishes the settlement instead of
 * crediting the fare twice.
 */
export const settleCompletedRideWallet = async ({ rideId }) => {
  const ride = await Ride.findOneAndUpdate(
    { _id: rideId, walletSettledAt: null, driverId: { $ne: null } },
    { $set: { walletSettledAt: new Date() } },
    { returnDocument: 'after' },
  );

  if (!ride) {
    return null;
  }

  const releaseClaim = async () => {
    await Ride.updateOne({ _id: rideId }, { $set: { walletSettledAt: null } });
  };

  try {
    const fare = normalizeAmount(ride.fare || 0, 'fare');

    // New-customer offer: the rider paid the offer price (`fare`), and the
    // driver is paid as on a normal ride. OHO credits the gap, and commission
    // is taken on the normal fare. Withheld only on a ride the app reported as
    // using a fake-GPS app.
    const offer = ride.newRiderOffer?.applied ? ride.newRiderOffer : null;
    let offerTopUp = 0;
    if (offer) {
      if (ride.mockLocationSeenAt) {
        ride.newRiderOffer.topUpWithheldReason = 'fake GPS app was used on this ride';
      } else {
        offerTopUp = newRiderOfferTopUp({ normalFare: offer.normalFare, price: offer.price });
      }
      ride.newRiderOffer.topUp = offerTopUp;
    }
    const payableFare = Math.round((fare + offerTopUp) * 100) / 100;

    const commissionConfig = await resolveCommissionConfigForRide(ride);
    const commissionAmount = computeCommissionAmount({
      fare: payableFare,
      type: commissionConfig.type,
      value: commissionConfig.value,
    });
    const paymentMethod = normalizePaymentMethod(ride.paymentMethod);
    const driverEarnings = Math.max(Math.round((payableFare - commissionAmount) * 100) / 100, 0);

    ride.paymentMethod = paymentMethod;
    ride.commissionAmount = commissionAmount;
    ride.driverEarnings = driverEarnings;
    ride.pricingSnapshot = {
      setPriceId: ride.pricingSnapshot?.setPriceId || commissionConfig.setPriceId || null,
      admin_commission_type_from_driver: Number(commissionConfig.type ?? ride.pricingSnapshot?.admin_commission_type_from_driver ?? 1),
      admin_commission_from_driver: Number(commissionConfig.value ?? ride.pricingSnapshot?.admin_commission_from_driver ?? 0),
      resolvedAt: ride.pricingSnapshot?.resolvedAt || new Date(),
    };
    await ride.save();

    const sharedMetadata = {
      fare,
      commissionAmount,
      driverEarnings,
      paymentMethod,
      commissionSource: commissionConfig.source,
      commissionType: normalizeCommissionType(commissionConfig.type),
      commissionValue: Number(commissionConfig.value || 0),
    };

    const applyRideLeg = async ({ amount, type, description }) => {
      if (await WalletTransaction.exists({ rideId: ride._id, type })) {
        return null;
      }
      return applyDriverWalletAdjustment({
        driverId: ride.driverId,
        rideId: ride._id,
        amount,
        type,
        description,
        metadata: sharedMetadata,
      });
    };

    // Two separate ledger rows so the driver's wallet history shows exactly what
    // happened: the fare landing, then the admin's commission coming back out.
    // A single net figure balanced correctly but left no trace of either leg.
    let earningResult = null;
    let commissionResult = null;
    let offerResult = null;

    // The offer top-up, first so the commission never pushes the wallet down
    // before it lands. Its own check, by source: other 'adjustment' rows (the
    // ride incentive) share the type.
    if (offerTopUp > 0
      && !(await WalletTransaction.exists({ rideId: ride._id, 'metadata.source': 'new_rider_offer' }))) {
      offerResult = await applyDriverWalletAdjustment({
        driverId: ride.driverId,
        rideId: ride._id,
        amount: offerTopUp,
        type: 'adjustment',
        description: `OHO top-up for new-customer offer ride (rider paid Rs ${Number(offer.price).toFixed(0)})`,
        metadata: {
          ...sharedMetadata,
          source: 'new_rider_offer',
          offerPrice: Number(offer.price),
          normalFare: Number(offer.normalFare),
        },
      });
    }

    if (paymentMethod === 'cash') {
      // The driver already holds the cash fare in hand; only the commission
      // ever touches the wallet.
      if (commissionAmount > 0) {
        commissionResult = await applyRideLeg({
          amount: -commissionAmount,
          type: 'commission_deduction',
          description: 'Commission deducted for cash ride',
        });
      }
    } else {
      if (fare > 0) {
        earningResult = await applyRideLeg({
          amount: fare,
          type: 'ride_earning',
          description: 'Driver earning credited for online ride',
        });
      }

      if (commissionAmount > 0) {
        commissionResult = await applyRideLeg({
          amount: -commissionAmount,
          type: 'commission_deduction',
          description: 'Commission deducted for online ride',
        });
      }
    }

    // Nothing moved (a free ride, or zero commission on cash): the ride stays settled.
    if (!earningResult && !commissionResult && !offerResult) {
      return null;
    }

    const latestResult = commissionResult || earningResult || offerResult;
    return {
      driver: latestResult.driver,
      wallet: latestResult.wallet,
      transaction: latestResult.transaction,
      earningTransaction: earningResult?.transaction ?? null,
      commissionTransaction: commissionResult?.transaction ?? null,
      ride,
    };
  } catch (error) {
    // Rows already written are skipped on the retry, so the ride can safely be
    // settled again later.
    await releaseClaim();
    throw error;
  }
};
