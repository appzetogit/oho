import React, { useEffect, useState } from 'react';
import { Gift, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { adminService } from '../../services/adminService';

/**
 * New-customer offer: a customer's first few rides (per phone number) at a
 * fixed low price. The driver is still paid the normal fare; the company
 * credits the gap to the driver's wallet.
 */

const inputClass = 'w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-yellow-500 focus:ring-1 focus:ring-yellow-500';
const labelClass = 'mb-1 block text-xs font-semibold text-gray-700';

const NewRiderOfferCard = () => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [vehicles, setVehicles] = useState([]);
  const [summary, setSummary] = useState({});
  const [form, setForm] = useState(null);
  const [exampleFare, setExampleFare] = useState(40);

  const applyView = (view) => {
    setVehicles(view?.vehicles || []);
    setSummary(view?.summary || {});
    const settings = view?.settings || {};
    setForm({
      enabled: Boolean(settings.enabled),
      offer_price: settings.offer_price ?? 9,
      rides_per_customer: settings.rides_per_customer ?? 3,
      vehicle_type_ids: settings.vehicle_type_ids || [],
    });
  };

  useEffect(() => {
    (async () => {
      try {
        const res = await adminService.getNewRiderOfferSettings();
        applyView(res.data || {});
      } catch (err) {
        console.error('New customer offer fetch error:', err);
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const save = async (enabled = form.enabled) => {
    const price = Number(form.offer_price);
    const rides = Math.floor(Number(form.rides_per_customer));
    if (!Number.isFinite(price) || price < 0) {
      toast.error('Enter the offer price');
      return;
    }
    if (!Number.isFinite(rides) || rides < 1) {
      toast.error('Number of offer rides must be at least 1');
      return;
    }
    setSaving(true);
    try {
      await adminService.updateNewRiderOfferSettings({ ...form, enabled, offer_price: price, rides_per_customer: rides });
      const res = await adminService.getNewRiderOfferSettings();
      applyView(res.data || {});
      toast.success(enabled ? 'New customer offer is ON' : 'New customer offer saved (OFF)');
    } catch (err) {
      toast.error(err?.message || 'Could not save. Nothing was changed.');
    } finally {
      setSaving(false);
    }
  };

  const toggleVehicle = (id) => setForm((current) => ({
    ...current,
    vehicle_type_ids: current.vehicle_type_ids.includes(id)
      ? current.vehicle_type_ids.filter((item) => item !== id)
      : [...current.vehicle_type_ids, id],
  }));

  if (loading) {
    return (
      <section className="flex items-center justify-center rounded-xl border border-gray-200 bg-white p-6">
        <Loader2 className="animate-spin text-yellow-600" size={24} />
      </section>
    );
  }
  if (!form) {
    return <section className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-500">Could not load the new customer offer.</section>;
  }

  const normal = Number(exampleFare || 0);
  const price = Number(form.offer_price || 0);
  const topUp = Math.max(0, Math.round((normal - price) * 100) / 100);

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-bold text-gray-900"><Gift size={20} className="text-yellow-600" /> New customer offer</h2>
          <p className="mt-1 text-sm text-gray-500">
            A customer's first rides, counted per phone number, cost a fixed price. The driver is still paid the normal fare: the company adds the difference to the driver's wallet.
          </p>
        </div>
        <button
          type="button"
          disabled={saving}
          onClick={() => save(!form.enabled)}
          className={`rounded-lg px-4 py-2.5 text-sm font-bold disabled:opacity-50 ${form.enabled ? 'bg-rose-50 text-rose-700 hover:bg-rose-100' : 'bg-emerald-600 text-white hover:bg-emerald-700'}`}
        >
          {form.enabled ? 'Switch OFF' : 'Switch ON'}
        </button>
      </div>

      <p className={`rounded-lg border px-4 py-3 text-sm font-medium ${form.enabled ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-gray-50 text-gray-700'}`}>
        {form.enabled
          ? `ON: each phone number's first ${form.rides_per_customer} rides cost ₹${form.offer_price}.`
          : 'OFF: every ride is charged the normal price.'}
      </p>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div>
          <label className={labelClass} htmlFor="offer-price">Offer price (₹ the rider pays)</label>
          <input id="offer-price" type="number" min="0" value={form.offer_price} onChange={(e) => setForm({ ...form, offer_price: e.target.value })} className={inputClass} />
        </div>
        <div>
          <label className={labelClass} htmlFor="offer-rides">Offer rides per phone number</label>
          <input id="offer-rides" type="number" min="1" value={form.rides_per_customer} onChange={(e) => setForm({ ...form, rides_per_customer: e.target.value })} className={inputClass} />
        </div>
      </div>

      <div>
        <p className={labelClass}>Vehicles (none ticked = all vehicles)</p>
        <div className="flex flex-wrap gap-3">
          {vehicles.map((vehicle) => (
            <label key={vehicle.id} className="flex items-center gap-2 text-sm text-gray-800">
              <input type="checkbox" checked={form.vehicle_type_ids.includes(vehicle.id)} onChange={() => toggleVehicle(vehicle.id)} />
              {vehicle.name}
            </label>
          ))}
        </div>
      </div>

      <div className="rounded-lg border border-yellow-100 bg-yellow-50 p-4 text-xs text-gray-800">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-bold text-gray-900">Example:</span>
          <span>a ride whose normal price is ₹</span>
          <input aria-label="Example normal fare" type="number" min="0" value={exampleFare} onChange={(e) => setExampleFare(e.target.value)} className="w-20 rounded border border-gray-200 bg-white px-2 py-1" />
        </div>
        <p className="mt-2">
          {normal > price
            ? `The rider pays ₹${price}. The company adds ₹${topUp} to the driver's wallet, so the driver is paid ₹${normal} before commission, the same as a normal ride.`
            : `The normal price is not above ₹${price}, so the offer does not apply: the rider pays the normal price.`}
        </p>
        <p className="mt-1 text-gray-600">Not combined with promo codes, subscriptions or bidding rides. Cancelled rides don't use up an offer ride.</p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-gray-500">
          So far: {summary.completedOfferRides || 0} offer rides completed, ₹{Number(summary.totalTopUp || 0).toFixed(0)} added to drivers.
        </p>
        <button type="button" disabled={saving} onClick={() => save()} className="rounded-lg bg-gray-900 px-4 py-2 text-sm font-bold text-white hover:bg-black disabled:opacity-50">
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </section>
  );
};

export default NewRiderOfferCard;
