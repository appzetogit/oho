import React, { useCallback, useEffect, useState } from 'react';
import { ChevronRight, Loader2, Megaphone, Pencil, Trash2, Upload, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { adminService } from '../../services/adminService';
import { BACKEND_ORIGIN } from '../../../../shared/api/runtimeConfig';

/** Updates, upcoming items and notices shown inside the rider and driver apps. */

const inputClass = 'w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-yellow-500 focus:ring-1 focus:ring-yellow-500';
const labelClass = 'mb-1 block text-xs font-semibold text-gray-700';
const KINDS = { update: 'Update', upcoming: 'Upcoming', notice: 'Notice' };
const AUDIENCES = { both: 'Both apps', user: 'Customer app', driver: 'Driver app' };
const EMPTY = { title: '', body: '', imageUrl: '', kind: 'update', audience: 'both', active: true, startsAt: '', endsAt: '' };
const MAX_PHOTO_MB = 5;

const toInputDate = (value) => {
  if (!value) return '';
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const showDate = (value) => (value
  ? new Date(value).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
  : '');
const imageSrc = (url) => (!url || /^https?:/i.test(url) ? url : `${BACKEND_ORIGIN}${url}`);

const statusOf = (item, now) => {
  if (!item.active) return ['Hidden', 'bg-gray-100 text-gray-600'];
  if (item.startsAt && new Date(item.startsAt) > now) return [`From ${showDate(item.startsAt)}`, 'bg-amber-50 text-amber-700'];
  if (item.endsAt && new Date(item.endsAt) <= now) return ['Ended', 'bg-gray-100 text-gray-600'];
  return ['Showing', 'bg-emerald-50 text-emerald-700'];
};

const AppUpdates = () => {
  const [items, setItems] = useState(null);
  const [failed, setFailed] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [editingId, setEditingId] = useState('');
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await adminService.getAppUpdates();
      setItems(res.data?.results || []);
      setFailed(false);
    } catch (err) {
      console.error('Updates fetch error:', err);
      setFailed(true);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const set = (key) => (event) => setForm((current) => ({ ...current, [key]: event.target.value }));
  const reset = () => { setForm(EMPTY); setEditingId(''); };

  const pickPhoto = (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) { toast.error('Choose a photo'); return; }
    if (file.size > MAX_PHOTO_MB * 1024 * 1024) { toast.error(`The photo must be under ${MAX_PHOTO_MB} MB`); return; }
    setUploading(true);
    const reader = new FileReader();
    reader.onerror = () => { setUploading(false); toast.error('Could not read that photo'); };
    reader.onload = async () => {
      try {
        const res = await adminService.uploadContentImage(reader.result, 'updates');
        const url = res.data?.url;
        if (!url) throw new Error('The photo could not be saved');
        setForm((current) => ({ ...current, imageUrl: url }));
      } catch (err) {
        toast.error(err?.message || 'The photo could not be saved');
      } finally {
        setUploading(false);
      }
    };
    reader.readAsDataURL(file);
  };

  const save = async (event) => {
    event.preventDefault();
    if (!form.title.trim()) { toast.error('Enter a title'); return; }
    setSaving(true);
    try {
      const payload = {
        ...form,
        startsAt: form.startsAt ? new Date(form.startsAt).toISOString() : null,
        endsAt: form.endsAt ? new Date(form.endsAt).toISOString() : null,
      };
      if (editingId) await adminService.updateAppUpdate(editingId, payload);
      else await adminService.createAppUpdate(payload);
      toast.success(editingId ? 'Saved' : 'Published');
      reset();
      await load();
    } catch (err) {
      toast.error(err?.message || 'Could not save. Nothing was changed.');
    } finally {
      setSaving(false);
    }
  };

  const edit = (item) => {
    setEditingId(item.id);
    setForm({ ...item, startsAt: toInputDate(item.startsAt), endsAt: toInputDate(item.endsAt) });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const remove = async (item) => {
    if (!window.confirm(`Delete "${item.title}"? This cannot be undone. To hide it instead, edit it and untick "Show in the app".`)) return;
    try {
      await adminService.deleteAppUpdate(item.id);
      toast.success('Deleted');
      if (editingId === item.id) reset();
      await load();
    } catch (err) {
      toast.error(err?.message || 'Could not delete it');
    }
  };

  const now = new Date();

  return (
    <div className="space-y-6 p-6 lg:p-8">
      <div>
        <div className="mb-1 flex items-center gap-1.5 text-xs text-gray-500">
          <span>Promotions</span> <ChevronRight size={12} /> <span className="text-gray-800">Updates &amp; Notices</span>
        </div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-900"><Megaphone size={22} className="text-yellow-600" /> Updates &amp; Notices</h1>
        <p className="mt-1 text-sm text-gray-500">Publish news, upcoming items and notices, with a photo if you like. They appear in the apps once the app version with the Updates screen is released.</p>
      </div>

      <form onSubmit={save} className="space-y-4 rounded-xl border border-gray-200 bg-white p-6">
        <h2 className="text-sm font-bold text-gray-900">{editingId ? 'Edit' : 'New'}</h2>
        <div>
          <label className={labelClass} htmlFor="update-title">Title</label>
          <input id="update-title" maxLength={120} value={form.title} onChange={set('title')} className={inputClass} />
        </div>
        <div>
          <label className={labelClass} htmlFor="update-body">Message</label>
          <textarea id="update-body" rows={4} maxLength={3000} value={form.body} onChange={set('body')} className={inputClass} />
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
          <div>
            <label className={labelClass} htmlFor="update-kind">Type</label>
            <select id="update-kind" value={form.kind} onChange={set('kind')} className={inputClass}>
              {Object.entries(KINDS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div>
            <label className={labelClass} htmlFor="update-audience">Show in</label>
            <select id="update-audience" value={form.audience} onChange={set('audience')} className={inputClass}>
              {Object.entries(AUDIENCES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div>
            <label className={labelClass} htmlFor="update-from">Show from (empty = now)</label>
            <input id="update-from" type="datetime-local" value={form.startsAt} onChange={set('startsAt')} className={inputClass} />
          </div>
          <div>
            <label className={labelClass} htmlFor="update-until">Hide after (empty = never)</label>
            <input id="update-until" type="datetime-local" value={form.endsAt} onChange={set('endsAt')} className={inputClass} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {form.imageUrl ? (
            <div className="relative">
              <img src={imageSrc(form.imageUrl)} alt="" className="h-24 rounded-lg border border-gray-200 object-cover" />
              <button type="button" aria-label="Remove photo" onClick={() => setForm({ ...form, imageUrl: '' })} className="absolute -right-2 -top-2 rounded-full bg-gray-900 p-1 text-white"><X size={12} /></button>
            </div>
          ) : null}
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-gray-200 px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50">
            {uploading ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}
            {form.imageUrl ? 'Change photo' : 'Add photo'}
            <input type="file" accept="image/*" className="hidden" disabled={uploading} onChange={pickPhoto} />
          </label>
          <label className="flex items-center gap-2 text-sm text-gray-800">
            <input type="checkbox" checked={form.active} onChange={(event) => setForm({ ...form, active: event.target.checked })} />
            Show in the app
          </label>
        </div>
        <div className="flex gap-3">
          <button type="submit" disabled={saving || uploading} className="rounded-lg bg-gray-900 px-5 py-2 text-sm font-bold text-white hover:bg-black disabled:opacity-50">
            {saving ? 'Saving…' : editingId ? 'Save changes' : 'Publish'}
          </button>
          {editingId ? <button type="button" onClick={reset} className="rounded-lg border border-gray-200 px-5 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50">Cancel</button> : null}
        </div>
      </form>

      <section className="rounded-xl border border-gray-200 bg-white">
        {failed ? <p className="p-6 text-sm text-rose-600">Could not load the updates. Refresh to try again.</p> : null}
        {!failed && items === null ? <div className="flex justify-center p-8"><Loader2 className="animate-spin text-yellow-600" size={24} /></div> : null}
        {!failed && items?.length === 0 ? <p className="p-6 text-sm text-gray-500">Nothing published yet.</p> : null}
        <ul className="divide-y divide-gray-100">
          {!failed && items?.map((item) => {
            const [status, tone] = statusOf(item, now);
            return (
              <li key={item.id} className="flex flex-wrap items-start gap-4 p-4">
                {item.imageUrl ? <img src={imageSrc(item.imageUrl)} alt="" className="h-16 w-24 rounded-lg object-cover" /> : null}
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-gray-900">{item.title}</p>
                  <p className="mt-0.5 line-clamp-2 whitespace-pre-line text-xs text-gray-600">{item.body}</p>
                  <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] font-semibold">
                    <span className={`rounded px-2 py-0.5 ${tone}`}>{status}</span>
                    <span className="rounded bg-gray-100 px-2 py-0.5 text-gray-700">{KINDS[item.kind]}</span>
                    <span className="rounded bg-gray-100 px-2 py-0.5 text-gray-700">{AUDIENCES[item.audience]}</span>
                    {item.endsAt ? <span className="rounded bg-gray-100 px-2 py-0.5 text-gray-700">Until {showDate(item.endsAt)}</span> : null}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button type="button" aria-label={`Edit ${item.title}`} onClick={() => edit(item)} className="rounded-lg border border-gray-200 p-2 text-gray-700 hover:bg-gray-50"><Pencil size={14} /></button>
                  <button type="button" aria-label={`Delete ${item.title}`} onClick={() => remove(item)} className="rounded-lg border border-rose-200 p-2 text-rose-600 hover:bg-rose-50"><Trash2 size={14} /></button>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
};

export default AppUpdates;
