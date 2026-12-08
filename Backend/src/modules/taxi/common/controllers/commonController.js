import { asyncHandler } from '../../../../utils/asyncHandler.js';
import { uploadDataUrl } from '../../../../utils/fileUpload.js';
import { env } from '../../../../config/env.js';
import { getReferralSettings, getReferralTranslationContent } from '../../admin/services/adminService.js';
import { getPublicActivePaymentGateway } from '../../services/paymentGatewayService.js';
import { buildPaymentRequestContext, logPaymentDiagnostic } from '../../services/paymentDiagnostics.js';
import { resolveRoute } from '../../services/routingService.js';
import { distanceBetweenCoordsMeters, usableHeading } from '../../services/pickupDistance.js';
import { Driver } from '../../driver/models/Driver.js';

/// A route a driver asks for from where they stand starts in the direction
/// they are moving, as in Google Maps. Only when the origin is the driver's
/// own live position (within 150 m) and their heading is fresh.
const ORIGIN_MATCH_METERS = 150;
const driverOriginHeading = async (auth, origin) => {
  if (String(auth?.role || '').toLowerCase() !== 'driver' || !auth?.sub) return null;
  const [lat, lng] = String(origin || '').split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const driver = await Driver.findById(auth.sub).select('location locationHeading locationHeadingAt').lean();
  const heading = usableHeading(driver);
  if (heading === null) return null;
  const apart = distanceBetweenCoordsMeters(driver?.location?.coordinates, [lng, lat]);
  return Number.isFinite(apart) && apart <= ORIGIN_MATCH_METERS ? heading : null;
};

/**
 * Common controller for shared utilities like file uploads
 */
export const uploadImage = asyncHandler(async (req, res) => {
    const { image, folder = 'general' } = req.body;
    
    if (!image) {
        return res.status(400).json({ success: false, message: 'Image data is required' });
    }

    const uploadResult = await uploadDataUrl({
        dataUrl: image,
        folder: `${env.uploads.folder}/${folder}`,
        publicIdPrefix: `content-${folder}`
    });

    return res.json({
        success: true,
        data: {
            url: uploadResult.secureUrl,
            publicId: uploadResult.publicId,
            format: uploadResult.format
        }
    });
});

export const getReferralTranslation = asyncHandler(async (req, res) => {
    const languageCode = String(req.query?.language || req.query?.lang || '').trim().toLowerCase();
    const data = await getReferralTranslationContent(languageCode);

    return res.json({
        success: true,
        data,
    });
});

export const getReferralSettingsContent = asyncHandler(async (req, res) => {
    const type = String(req.query?.type || '').trim().toLowerCase();
    const data = await getReferralSettings(type || undefined);

    return res.json({
        success: true,
        data,
    });
});

export const getPaymentGatewayConfig = asyncHandler(async (_req, res) => {
    const data = await getPublicActivePaymentGateway();

    return res.json({
        success: true,
        data,
    });
});

export const acknowledgePhonePeCallback = asyncHandler(async (req, res) => {
    logPaymentDiagnostic({
        provider: 'phonepe',
        scope: 'callback',
        stage: 'received',
        request: buildPaymentRequestContext(req),
        query: req.query || {},
        body: req.body || {},
    });

    return res.json({
        success: true,
        message: 'Callback received',
    });
});

export const acknowledgeRechargeApiCallback = asyncHandler(async (req, res) => {
    return res.json({
        success: true,
        message: 'Recharge API callback received',
        data: {
            query: req.query || {},
            body: req.body || {},
            receivedAt: new Date().toISOString(),
        },
    });
});

/// Road route for a leg, shared by the rider and driver apps so both draw the
/// same line. `data` is null when nothing could be resolved - the apps treat
/// that as "still loading" and draw a straight line rather than inventing a
/// road-shaped one.
export const getRoute = asyncHandler(async (req, res) => {
    const originHeading = await driverOriginHeading(req.auth, req.query.origin).catch(() => null);
    const data = await resolveRoute({
        origin: req.query.origin,
        destination: req.query.destination,
        waypoints: req.query.waypoints,
        originHeading,
    });

    return res.json({
        success: true,
        data,
    });
});
