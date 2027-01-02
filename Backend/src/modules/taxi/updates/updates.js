import mongoose from 'mongoose';
import { Router } from 'express';
import { ApiError } from '../../../utils/ApiError.js';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { authenticate } from '../middlewares/authMiddleware.js';
import { normalizeUpdate, UPDATE_AUDIENCES, UPDATE_KINDS, visibleUpdatesFilter } from './updateRules.js';

/**
 * Updates, upcoming items and notices (with an optional photo) that the admin
 * publishes for the rider app, the driver app or both.
 */
const updateSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    body: { type: String, default: '' },
    imageUrl: { type: String, default: '' },
    kind: { type: String, enum: UPDATE_KINDS, default: 'update' },
    audience: { type: String, enum: UPDATE_AUDIENCES, default: 'both' },
    active: { type: Boolean, default: true },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    createdBy: { type: String, default: '' },
  },
  { timestamps: true },
);
const AppUpdate = mongoose.models.TaxiAppUpdate || mongoose.model('TaxiAppUpdate', updateSchema, 'taxi_app_updates');

const serialize = (row) => ({
  id: String(row._id),
  title: row.title,
  body: row.body,
  imageUrl: row.imageUrl,
  kind: row.kind,
  audience: row.audience,
  active: row.active,
  startsAt: row.startsAt,
  endsAt: row.endsAt,
  createdAt: row.createdAt,
});

const requireId = (id) => {
  if (!mongoose.Types.ObjectId.isValid(String(id))) throw new ApiError(400, 'Invalid id');
  return id;
};

export const updatesRouter = Router();
const admin = authenticate(['admin']);

// Public, like the app version: the apps may show notices before sign-in.
updatesRouter.get('/common/updates', asyncHandler(async (req, res) => {
  const app = String(req.query?.app || '').trim().toLowerCase();
  if (!['user', 'driver'].includes(app)) throw new ApiError(400, 'app must be "user" or "driver"');
  const rows = await AppUpdate.find(visibleUpdatesFilter(app)).sort({ createdAt: -1 }).limit(50).lean();
  rows.sort((a, b) => new Date(b.startsAt || b.createdAt) - new Date(a.startsAt || a.createdAt));
  res.json({ success: true, data: { results: rows.map(serialize) } });
}));

updatesRouter.get('/admin/updates', admin, asyncHandler(async (_req, res) => {
  const rows = await AppUpdate.find().sort({ createdAt: -1 }).limit(200).lean();
  res.json({ success: true, data: { results: rows.map(serialize) } });
}));

updatesRouter.post('/admin/updates', admin, asyncHandler(async (req, res) => {
  const row = await AppUpdate.create({ ...normalizeUpdate(req.body || {}), createdBy: String(req.auth?.sub || '') });
  res.status(201).json({ success: true, data: serialize(row) });
}));

updatesRouter.put('/admin/updates/:id', admin, asyncHandler(async (req, res) => {
  const row = await AppUpdate.findByIdAndUpdate(
    requireId(req.params.id),
    { $set: normalizeUpdate(req.body || {}) },
    { returnDocument: 'after' },
  ).lean();
  if (!row) throw new ApiError(404, 'Update not found');
  res.json({ success: true, data: serialize(row) });
}));

updatesRouter.delete('/admin/updates/:id', admin, asyncHandler(async (req, res) => {
  const row = await AppUpdate.findByIdAndDelete(requireId(req.params.id)).lean();
  if (!row) throw new ApiError(404, 'Update not found');
  res.json({ success: true, data: { deleted: true } });
}));
