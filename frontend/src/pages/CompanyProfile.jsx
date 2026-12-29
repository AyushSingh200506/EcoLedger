import React, { useEffect, useState } from 'react';
import { Building2, Users, Save } from 'lucide-react';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';

export default function CompanyProfile() {
  const { organization, refreshSession } = useAuth();
  const [form, setForm] = useState({
    name: '',
    city: '',
    state: '',
    productName: '',
    productUnit: '',
    monthlyCapacity: 5000,
    electricityProvider: '',
  });
  const [members, setMembers] = useState([]);
  const [msg, setMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (organization) {
      setForm({
        name: organization.name || '',
        city: organization.address?.city || '',
        state: organization.address?.state || '',
        productName: organization.production?.productName || '',
        productUnit: organization.production?.unit || 'pieces',
        monthlyCapacity: organization.production?.monthlyCapacity ?? 5000,
        electricityProvider: organization.electricityProvider || '',
      });
    }
    api.get('/organizations/me/members').then((res) => setMembers(res.data)).catch(() => {});
  }, [organization]);

  const handleSave = async (e) => {
    e.preventDefault();
    setMsg('');
    setErrorMsg('');
    try {
      await api.put('/organizations/me', {
        name: form.name,
        address: { city: form.city, state: form.state, country: 'India' },
        production: {
          productName: form.productName,
          unit: form.productUnit,
          monthlyCapacity: Number(form.monthlyCapacity),
        },
        electricityProvider: form.electricityProvider,
      });
      await refreshSession();
      setMsg('Company profile saved.');
    } catch (err) {
      setErrorMsg(err?.response?.data?.error || 'Could not save company profile. Please retry.');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Company Profile & Team</h1>
        <p className="text-sm text-slate-500">Manage your manufacturing facility details, output baseline, and user roles.</p>
      </div>

      {msg && <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs">{msg}</div>}
      {errorMsg && <div role="alert" className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-800 text-xs">{errorMsg}</div>}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <form onSubmit={handleSave} className="lg:col-span-2 bg-white rounded-xl border border-slate-200 p-6 shadow-sm space-y-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Building2 className="w-4 h-4 text-emerald-600" /> Facility Details
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-700 mb-1">Company Name</label>
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">City</label>
              <input value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">State</label>
              <input value={form.state} onChange={(e) => setForm({ ...form, state: e.target.value })} className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Primary Product</label>
              <input value={form.productName} onChange={(e) => setForm({ ...form, productName: e.target.value })} className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Monthly Output Capacity</label>
              <input type="number" value={form.monthlyCapacity} onChange={(e) => setForm({ ...form, monthlyCapacity: e.target.value })} className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-700 mb-1">Grid Electricity Provider</label>
              <input value={form.electricityProvider} onChange={(e) => setForm({ ...form, electricityProvider: e.target.value })} className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm" />
            </div>
          </div>

          <button type="submit" className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-lg">
            <Save className="w-4 h-4" /> Save Profile
          </button>
        </form>

        <div className="bg-white rounded-xl border border-slate-200 p-6 shadow-sm space-y-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Users className="w-4 h-4 text-emerald-600" /> Authorized Members
          </div>
          <div className="space-y-2.5">
            {members.map((m) => (
              <div key={m._id} className="p-3 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between text-xs">
                <div>
                  <div className="font-semibold text-slate-900">{m.name}</div>
                  <div className="text-slate-500">{m.email}</div>
                </div>
                <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold capitalize">
                  {m.role}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
