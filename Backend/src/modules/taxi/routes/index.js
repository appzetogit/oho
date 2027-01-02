import { Router } from 'express';
import { chatModuleRouter } from '../chat/routes/index.js';
import { adminModuleRouter } from '../admin/routes/index.js';
import { driverModuleRouter } from '../driver/routes/index.js';
import { supportModuleRouter } from '../support/routes/index.js';
import { userModuleRouter } from '../user/routes/index.js';
import { commonRouter } from '../common/routes/commonRoutes.js';
import { careerRouter } from '../career/routes/careerRoutes.js';
import { legacyCompatRouter } from '../compat/legacyCompatRoutes.js';
import { coinsRouter } from '../coins/routes/coinRoutes.js';
import { payoutsRouter } from '../payouts/routes/payoutRoutes.js';
import { milestonesRouter } from '../milestones/routes/milestoneRoutes.js';
import { rideIncentivesRouter } from '../rideIncentives/routes/incentiveRoutes.js';
import { appVersionRouter } from '../appVersion/appVersion.js';
import { mapConfigRouter } from '../common/mapConfig.js';
import { tripShareRouter } from '../tripShare/tripShare.js';
import { updatesRouter } from '../updates/updates.js';
import { captureFcmTokenOnAuth, FCM_CAPTURE_PATHS } from '../middlewares/captureFcmTokenOnAuth.js';

export const taxiRouter = Router();

// First, so it wraps the real sign-in handlers below.
taxiRouter.use(FCM_CAPTURE_PATHS, captureFcmTokenOnAuth);

// Before the admin and user routers, so neither can swallow its paths.
taxiRouter.use(coinsRouter);
taxiRouter.use(payoutsRouter);
taxiRouter.use(milestonesRouter);
taxiRouter.use(rideIncentivesRouter);
taxiRouter.use(appVersionRouter);
taxiRouter.use(mapConfigRouter);
taxiRouter.use(tripShareRouter);
taxiRouter.use(updatesRouter);
taxiRouter.use(chatModuleRouter);
taxiRouter.use(adminModuleRouter);
taxiRouter.use(userModuleRouter);
taxiRouter.use(driverModuleRouter);
taxiRouter.use(supportModuleRouter);
taxiRouter.use(commonRouter);
taxiRouter.use(careerRouter);
// Last on purpose: these only answer paths no real route claims, so they can
// never shadow the current API.
taxiRouter.use(legacyCompatRouter);
