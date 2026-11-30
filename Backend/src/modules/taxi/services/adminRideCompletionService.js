/**
 * Lets an admin complete a trip that is stuck because the rider got off
 * before the drop point: the driver app cannot end it there, and a started
 * trip cannot be cancelled from the apps.
 *
 * It runs the same completion as the driver app (fare, commission, wallet
 * settlement, driver freed), marked as ended early so no ride incentive is
 * paid, and tells both apps straight away, exactly as a driver completion does.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError.js';
import { RIDE_LIVE_STATUS, RIDE_STATUS } from '../constants/index.js';
import { Ride } from '../user/models/Ride.js';
import { emitToDriver, getSocketServer } from './dispatchService.js';
import { mirrorRideRealtimeState } from './rideRealtimeSyncService.js';
import { getRideDetails, getRideRoom, serializeRideRealtime, updateRideLifecycle } from './rideService.js';

export const completeRideByAdmin = async ({ rideId, adminId = '' }) => {
  if (!mongoose.Types.ObjectId.isValid(String(rideId))) {
    throw new ApiError(400, 'Invalid ride id');
  }

  const ride = await Ride.findById(rideId).select('status liveStatus driverId paymentMethod').lean();
  if (!ride) throw new ApiError(404, 'Ride not found');
  if (ride.status === RIDE_STATUS.COMPLETED) throw new ApiError(409, 'This trip is already completed.');
  if (!ride.driverId || ![RIDE_LIVE_STATUS.STARTED, RIDE_LIVE_STATUS.ARRIVED].includes(ride.liveStatus)) {
    throw new ApiError(
      409,
      'Only a trip that has started can be completed. A trip that has not started yet can be cancelled instead.',
    );
  }

  const completed = await updateRideLifecycle({
    rideId,
    driverId: ride.driverId,
    nextStatus: RIDE_LIVE_STATUS.COMPLETED,
    paymentMethod: ride.paymentMethod,
    endEarly: true,
    endedEarlyBy: `admin:${String(adminId || '')}`,
  });

  // Tell both apps, the same way a driver completion does.
  try {
    const io = getSocketServer();
    if (io) {
      const populated = await getRideDetails(completed._id);
      const room = getRideRoom(populated._id);
      io.to(room).emit('ride:status:updated', {
        rideId: String(populated._id),
        status: populated.status,
        liveStatus: populated.liveStatus,
        acceptedAt: populated.acceptedAt,
        arrivedAt: populated.arrivedAt,
        startedAt: populated.startedAt,
        completedAt: populated.completedAt,
      });
      const state = serializeRideRealtime(populated);
      io.to(room).emit('ride:state', state);
      mirrorRideRealtimeState(state).catch(() => {});
    }
    const walletUpdate = completed.$locals?.walletUpdate;
    if (walletUpdate) {
      emitToDriver(ride.driverId, 'driver:wallet:updated', {
        wallet: walletUpdate.wallet,
        transaction: walletUpdate.transaction,
      });
    }
  } catch (error) {
    // The trip is completed either way; the apps also pick it up on their next check.
    console.error('[admin-complete] could not notify the apps:', error?.message || error);
  }

  return {
    id: String(completed._id),
    status: completed.status,
    liveStatus: completed.liveStatus,
    fare: completed.fare,
    completedAt: completed.completedAt,
  };
};
