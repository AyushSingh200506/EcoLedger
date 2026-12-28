import React, { useEffect, useState } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import { Save, RefreshCw } from 'lucide-react';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { ScopeBadge } from '../components/ScopeBadge';

export default function Analytics() {
  const { selectedPeriod, refreshSession } = useAuth();
  const [breakdown, setBreakdown] = useState(null);
  const [trends, setTrends] = useState([]);
  const [intensity, setIntensity] = useState(null);
  const [factors, setFactors] = useState([]);
  const [unitsInput, setUnitsInput] = useState('');
  const [msg, setMsg] = useState('');

  const loadData = async () => {
    const [bRes, tRes, iRes, fRes] = await Promise.all([
      api.get(`/calculations/breakdown?period=${selectedPeriod}`),
      api.get('/calculations/trends'),
      api.get(`/calculations/intensity?period=${selectedPeriod}`),
      api.get('/calculations/factors'),
    ]);
    setBreakdown(bRes.data);
    setTrends(tRes.data);
    setIntensity(iRes.data);
    setFactors(fRes.data);
    setUnitsInput(iRes.data.productionSource === 'reported' && iRes.data.unitsProduced != null
      ? String(iRes.data.unitsProduced) : '');
  };

  useEffect(() => {
    loadData();
  }, [selectedPeriod]);

  const handleUpdateProduction = async (e) => {
    e.preventDefault();
    setMsg('');
    await api.put('/organizations/me', {
      periodProduction: {
        period: selectedPeriod,
        unitsProduced: Number(unitsInput),
      },
    });
    await refreshSession();
    await loadData();
    setMsg('Updated monthly production units and recalculated carbon intensity without changing total emissions.');
  };

  const handleRecalculate = async () => {
    setMsg('');
    await api.post('/calculations/run', { period: selectedPeriod, recalculate: true });
    await loadData();
    setMsg('Recalculated emissions for selected period using active emission factor versions.');
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Carbon Analytics & Factor Audit</h1>
          <p className="text-sm text-slate-500">
            Emissions by fuel, material, intensity per unit produced, and transparent emission factor registry.
          </p>
        </div>
        <button
          onClick={handleRecalculate}
          className="inline-flex items-center gap-2 px-4 py-2 bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-semibold rounded-lg"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Recalculate ({selectedPeriod})
        </button>
      </div>

      {msg && (
        <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-medium">
          {msg}
        </div>
      )}

      {/* Carbon Intensity Reconciliation Card */}
      <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Carbon Intensity ({selectedPeriod})
          </div>
          <div className="text-2xl font-bold text-slate-900 mt-1">
            {intensity?.carbonIntensityKgPerUnit ?? '—'}{' '}
            <span className="text-sm font-normal text-slate-500">
              kg CO₂e / {intensity?.productionUnit || 'unit'}
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Total: {(intensity?.totalEmissionsKg || 0).toLocaleString()} kg CO₂e ÷ {(intensity?.unitsProduced || 0).toLocaleString()} {intensity?.productionUnit}
            {intensity?.productionSource && intensity.productionSource !== 'reported' && (
              <span className="ml-1 text-amber-700 font-medium">
                {intensity.productionSource === 'capacity_assumed'
                  ? '· based on rated capacity (assumed)'
                  : '· no production figure'}
              </span>
            )}
          </p>
        </div>

        <form onSubmit={handleUpdateProduction} className="flex flex-wrap items-end gap-2">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Units Produced ({selectedPeriod})
            </label>
            <input
              type="number"
                min="0"
              required
              value={unitsInput}
              onChange={(e) => setUnitsInput(e.target.value)}
              className="px-3 py-2 rounded-lg border border-slate-300 text-sm w-40"
            />
          </div>
          <button
            type="submit"
            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-medium rounded-lg inline-flex items-center gap-1.5"
          >
            <Save className="w-4 h-4" /> Update CI
          </button>
        </form>
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-900 mb-4">Emissions by Material & Fuel ({selectedPeriod})</h2>
          <div className="h-64">
            {[...(breakdown?.byFuel || []), ...(breakdown?.byMaterial || [])].length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">
                No data for this period
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={[...(breakdown?.byFuel || []), ...(breakdown?.byMaterial || [])]}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="name" tick={{ fontSize: 12 }} />
                  <YAxis tick={{ fontSize: 12 }} />
                  <Tooltip formatter={(v) => `${Number(v).toLocaleString()} kg CO₂e`} />
                  <Bar dataKey="emissionsKg" name="Emissions (kg CO₂e)" fill="#059669" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-900 mb-4">Carbon Intensity Trend (kg CO₂e / unit)</h2>
          <div className="h-64">
            {trends.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">
                No data for this period
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={trends}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="period" tick={{ fontSize: 12 }} />
                  <YAxis tick={{ fontSize: 12 }} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: '12px' }} />
                  <Line
                    type="monotone"
                    dataKey="carbonIntensity"
                    name="kg CO₂e / unit"
                    stroke="#2563eb"
                    strokeWidth={2.5}
                    dot={{ r: 4 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </div>

      {/* Emission Factor Reference Table */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200">
          <h2 className="text-sm font-semibold text-slate-900">Reference Emission Factors Registry</h2>
          <p className="text-xs text-slate-500">
            Versioned factors stored independently from calculation logic; historical calculations snapshot their factor version.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-left text-xs">
            <thead className="bg-slate-50 text-slate-500 uppercase border-b border-slate-200">
              <tr>
                <th className="px-4 py-2.5">Name</th>
                <th className="px-4 py-2.5">Scope</th>
                <th className="px-4 py-2.5">Region</th>
                <th className="px-4 py-2.5">Factor Value</th>
                <th className="px-4 py-2.5">Data Quality</th>
                <th className="px-4 py-2.5">Source (v)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {factors.map((f) => (
                <tr key={f._id} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5 font-medium text-slate-900">{f.name}</td>
                  <td className="px-4 py-2.5"><ScopeBadge scope={f.scope} /></td>
                  <td className="px-4 py-2.5">{f.region}</td>
                  <td className="px-4 py-2.5 font-semibold">{f.value} {f.unit}</td>
                  <td className="px-4 py-2.5">
                    <span className="capitalize">{f.dataQuality?.replace('_', ' ')}</span>
                    {f.sourceStatus === 'TODO_VERIFY' && (
                      <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold">
                        Unverified - source pending
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-slate-500">
                    {f.source?.name} (v{f.version})
                    {f.source?.reference && (
                      <div className="text-[10px] text-slate-400">{f.source.reference}</div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
