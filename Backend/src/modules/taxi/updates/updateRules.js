import { ApiError } from '../../../utils/ApiError.js';

export const UPDATE_KINDS = ['update', 'upcoming', 'notice'];
export const UPDATE_AUDIENCES = ['user', 'driver', 'both'];

const text = (value, max) => String(value ?? '').trim().slice(0, max);
const date = (value, field) => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new ApiError(400, `${field} is not a valid date`);
  return parsed;
};

/** Checks and tidies what the admin typed. Throws with a message they can act on. */
export const normalizeUpdate = (raw = {}) => {
  const item = {
    title: text(raw.title, 120),
    body: text(raw.body, 3000),
    imageUrl: text(raw.imageUrl, 1000),
    kind: UPDATE_KINDS.includes(raw.kind) ? raw.kind : 'update',
    audience: UPDATE_AUDIENCES.includes(raw.audience) ? raw.audience : 'both',
    active: raw.active !== false,
    startsAt: date(raw.startsAt, 'Show from'),
    endsAt: date(raw.endsAt, 'Hide after'),
  };
  if (!item.title) throw new ApiError(400, 'Title is required');
  if (item.imageUrl && !/^(https?:\/\/|\/)\S+$/i.test(item.imageUrl)) throw new ApiError(400, 'Photo must be an uploaded image');
  if (item.startsAt && item.endsAt && item.endsAt <= item.startsAt) {
    throw new ApiError(400, '"Hide after" must be later than "Show from"');
  }
  return item;
};

/** Mongo filter for what one app shows right now. */
export const visibleUpdatesFilter = (app, now = new Date()) => ({
  active: true,
  audience: { $in: [app, 'both'] },
  $and: [
    { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
    { $or: [{ endsAt: null }, { endsAt: { $gt: now } }] },
  ],
});
