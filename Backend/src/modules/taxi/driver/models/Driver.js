import mongoose from 'mongoose';
import { VEHICLE_TYPES } from '../../constants/index.js';

const geoPointSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['Point'],
      default: 'Point',
    },
    coordinates: {
      type: [Number],
      required: true,
      default: [0, 0],
    },
  },
  { _id: false },
);

const driverSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    phone: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    email: {
      type: String,
      default: '',
      trim: true,
    },
    salary: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Tokens issued before this moment are refused, forcing a fresh login.
    // JWTs are otherwise valid until they expire, so this is the only way to
    // sign an account out server-side.
    tokensValidAfter: {
      type: Date,
      default: null,
    },
    fcmTokenWeb: {
      type: String,
      default: '',
      trim: true,
    },
    fcmTokenMobile: {
      type: String,
      default: '',
      trim: true,
    },
    owner_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiOwner',
      default: null,
      index: true,
    },
    service_location_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiServiceLocation',
      default: null,
      index: true,
    },
    assignedFleetVehicleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiFleetVehicle',
      default: null,
      index: true,
    },
    country: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    profile_picture: {
      type: String,
      default: '',
      trim: true,
    },
    profileImage: {
      type: String,
      default: '',
      trim: true,
    },
    gender: {
      type: String,
      default: '',
      trim: true,
    },
    password: {
      type: String,
      required: true,
      minlength: 6,
      select: false,
    },
    isOnline: {
      type: Boolean,
      default: false,
    },
    // Last time this driver's app made an authenticated request. isOnline alone
    // only says a driver once went on duty, never that they still are.
    lastSeenAt: {
      type: Date,
      default: null,
    },
    // When the current on-duty stretch began. Unlike the incentive tracker's
    // session start it is not reset by a repeated go-online call, so the
    // 12-hour limit (driverOnlineLimitService) measures the real stretch.
    onlineSessionStartedAt: {
      type: Date,
      default: null,
    },
    onlineSelfie: {
      imageUrl: {
        type: String,
        default: '',
        trim: true,
      },
      capturedAt: {
        type: Date,
        default: null,
      },
      uploadedAt: {
        type: Date,
        default: null,
      },
      forDate: {
        type: String,
        default: '',
        trim: true,
      },
    },
    isOnRide: {
      type: Boolean,
      default: false,
    },
    socketId: {
      type: String,
      default: null,
    },
    vehicleType: {
      type: String,
      enum: VEHICLE_TYPES,
      required: true,
    },
    vehicleTypeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiVehicle',
      default: null,
    },
    vehicleIconType: {
      type: String,
      default: 'car',
      trim: true,
    },
    vehicleMake: {
      type: String,
      default: '',
      trim: true,
    },
    vehicleModel: {
      type: String,
      default: '',
      trim: true,
    },
    registerFor: {
      type: String,
      default: 'taxi',
      trim: true,
    },
    serviceCategories: {
      type: [String],
      default: [],
    },
    vehicleNumber: {
      type: String,
      default: '',
      trim: true,
    },
    vehicleColor: {
      type: String,
      default: '',
      trim: true,
    },
    vehicleImage: {
      type: String,
      default: '',
      trim: true,
    },
    city: {
      type: String,
      default: '',
      trim: true,
    },
    referralCode: {
      type: String,
      default: '',
      trim: true,
    },
    referredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiDriver',
      default: null,
      index: true,
    },
    acquiredByEmployeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiEmployee',
      default: null,
      index: true,
    },
    acquiredByEmployeeCode: {
      type: String,
      default: '',
      trim: true,
      uppercase: true,
    },
    referralCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    referredRideCompletionCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    referralRewardGrantedAt: {
      type: Date,
      default: null,
    },
    // Set the moment the joining bonus is credited, and never cleared. This is
    // the idempotency key: a driver can be un-approved and re-approved, or two
    // admins can approve at once across instances, and the bonus is still paid
    // exactly once. Mirrors referralRewardGrantedAt above.
    joiningBonusGrantedAt: {
      type: Date,
      default: null,
    },
    approve: {
      type: Boolean,
      default: true,
    },
    status: {
      type: String,
      default: 'approved',
      trim: true,
    },
    rating: {
      type: Number,
      default: 0,
      min: 0,
      max: 5,
    },
    ratingCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalRatingScore: {
      type: Number,
      default: 0,
      min: 0,
    },
    deletedAt: {
      type: Date,
      default: null,
      index: true,
    },
    deletion_reason: {
      type: String,
      default: '',
      trim: true,
    },
    deletionRequest: {
      status: {
        type: String,
        enum: ['none', 'pending', 'approved', 'rejected'],
        default: 'none',
        index: true,
      },
      reason: {
        type: String,
        default: '',
        trim: true,
      },
      requestedAt: {
        type: Date,
        default: null,
      },
      reviewedAt: {
        type: Date,
        default: null,
      },
      reviewedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Admin',
        default: null,
      },
      adminNote: {
        type: String,
        default: '',
        trim: true,
      },
    },
    wallet: {
      balance: {
        type: Number,
        default: 0,
      },
      cashLimit: {
        type: Number,
        default: 500,
        min: 0,
      },
      isBlocked: {
        type: Boolean,
        default: false,
      },
    },
    rewardPoints: {
      balance: {
        type: Number,
        default: 0,
        min: 0,
      },
      totalCollected: {
        type: Number,
        default: 0,
        min: 0,
      },
      totalSpent: {
        type: Number,
        default: 0,
        min: 0,
      },
    },
    bankDetails: {
      accountHolderName: {
        type: String,
        default: '',
        trim: true,
      },
      upiId: {
        type: String,
        default: '',
        trim: true,
      },
      qrCodeImage: {
        type: String,
        default: '',
        trim: true,
      },
      accountNumber: {
        type: String,
        default: '',
        trim: true,
      },
      ifsc: {
        type: String,
        default: '',
        trim: true,
        uppercase: true,
      },
      branchName: {
        type: String,
        default: '',
        trim: true,
      },
      verificationStatus: {
        type: String,
        default: '',
        trim: true,
      },
      verificationMode: {
        type: String,
        default: '',
        trim: true,
      },
      verificationMessage: {
        type: String,
        default: '',
        trim: true,
      },
      verificationReferenceId: {
        type: String,
        default: '',
        trim: true,
      },
      verifiedBankName: {
        type: String,
        default: '',
        trim: true,
      },
      verifiedBranchName: {
        type: String,
        default: '',
        trim: true,
      },
      verifiedAccountHolderName: {
        type: String,
        default: '',
        trim: true,
      },
      verifiedAt: {
        type: Date,
        default: null,
      },
      upiVerificationStatus: {
        type: String,
        default: '',
        trim: true,
      },
      upiVerificationMode: {
        type: String,
        default: '',
        trim: true,
      },
      upiVerificationMessage: {
        type: String,
        default: '',
        trim: true,
      },
      upiVerificationReferenceId: {
        type: String,
        default: '',
        trim: true,
      },
      upiVerifiedName: {
        type: String,
        default: '',
        trim: true,
      },
      upiAccountIfsc: {
        type: String,
        default: '',
        trim: true,
      },
      upiAccountType: {
        type: String,
        default: '',
        trim: true,
      },
      upiVerifiedAt: {
        type: Date,
        default: null,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
    },
    zoneId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaxiZone',
      default: null,
    },
    location: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number],
        required: true,
        default: [0, 0],
      },
    },
    // When `location` last came from the driver's phone. Matching skips drivers
    // whose fix is older than a few minutes: an app that stopped sending (killed,
    // no network, an old build that only sent on go-online) otherwise kept
    // getting offers for wherever the driver used to be.
    locationUpdatedAt: {
      type: Date,
      default: null,
    },
    // Direction of travel in degrees from north, from the phone's GPS while
    // moving. Lets Google route from the way the driver is facing (a U-turn
    // on a divided road is real distance). Only trusted while fresh.
    locationHeading: {
      type: Number,
      default: null,
    },
    locationHeadingAt: {
      type: Date,
      default: null,
    },
    routeBooking: {
      enabled: {
        type: Boolean,
        default: false,
      },
      anchorLocation: {
        type: geoPointSchema,
        default: null,
      },
      label: {
        type: String,
        default: '',
        trim: true,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
    },
    documents: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    emergencyContacts: {
      type: [
        {
          name: {
            type: String,
            required: true,
            trim: true,
          },
          phone: {
            type: String,
            required: true,
            trim: true,
          },
          source: {
            type: String,
            enum: ['manual', 'device'],
            default: 'manual',
          },
        },
      ],
      default: [],
    },
    onboarding: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    incentiveTracking: {
      currentOnlineStartedAt: {
        type: Date,
        default: null,
      },
      dailyActivity: {
        type: [
          {
            date: { type: String, required: true },
            activeMinutes: { type: Number, default: 0 },
          },
        ],
        default: [],
      },
      claimedRewards: {
        type: [
          {
            rewardType: { type: String, default: '' },
            rewardKey: { type: String, default: '' },
            periodKey: { type: String, default: '' },
            amount: { type: Number, default: 0 },
            claimedAt: { type: Date, default: Date.now },
            metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
          },
        ],
        default: [],
      },
    },
    todaySummary: {
      dateKey: {
        type: String,
        default: '',
        trim: true,
      },
      rides: {
        type: Number,
        default: 0,
      },
      earnings: {
        type: Number,
        default: 0,
      },
      distanceMeters: {
        type: Number,
        default: 0,
      },
      activeMinutes: {
        type: Number,
        default: 0,
      },
      activeSeconds: {
        type: Number,
        default: 0,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
    },
  },
  { 
    timestamps: true,
  },
);

driverSchema.index({ 'deletionRequest.status': 1, deletedAt: 1 });
driverSchema.index({ deletedAt: 1, createdAt: -1 });
driverSchema.index({ approve: 1, deletedAt: 1, createdAt: -1 });
driverSchema.index({ status: 1, deletedAt: 1 });
driverSchema.index({ phone: 1, deletedAt: 1 });
driverSchema.index({ acquiredByEmployeeCode: 1 });

driverSchema.index({ location: '2dsphere' });
driverSchema.index({ isOnline: 1, locationUpdatedAt: -1 });
driverSchema.index({ 'routeBooking.anchorLocation': '2dsphere' });

export const Driver = mongoose.models.TaxiDriver || mongoose.model('TaxiDriver', driverSchema);

