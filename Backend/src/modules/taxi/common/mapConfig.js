import { Router } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { AdminThirdPartySetting } from '../admin/models/AdminThirdPartySetting.js';

/**
 * The Google key the apps use for their own Google calls (the rider app's
 * place search), set from the admin panel: Map settings → "Google Map Key For
 * Mobile Apps". Both apps fetch it at launch and fall back to the key built
 * into the app when it is empty or the fetch fails, so changing it never needs
 * an app release.
 *
 * Only this key is ever served. The server's own Routes key
 * (google_map_key_for_distance_matrix) is restricted to the server's
 * addresses and must never reach a phone.
 *
 * Not covered: the key that draws the map (AndroidManifest). Google's Android
 * map reads it from the installed app, so it only changes with a release.
 */
const TTL_MS = 60 * 1000;
let cached = { value: '', expiresAt: 0 };

export const getMobileMapKey = async () => {
  if (cached.expiresAt > Date.now()) return cached.value;
  const settings = await AdminThirdPartySetting.findOne({ scope: 'default' }).select('map_apis').lean();
  const value = String(settings?.map_apis?.google_map_key_for_mobile_apps || '').trim();
  cached = { value, expiresAt: Date.now() + TTL_MS };
  return value;
};

export const mapConfigRouter = Router();

// Public: the apps call it before sign-in, and the key ships inside the app
// anyway. An empty string means "keep using the key built into the app".
mapConfigRouter.get('/common/map-config', asyncHandler(async (_req, res) => {
  res.json({ success: true, data: { mobileMapKey: await getMobileMapKey() } });
}));
