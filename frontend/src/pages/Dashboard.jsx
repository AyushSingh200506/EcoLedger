import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Flame,
  Zap,
  Package,
  TrendingDown,
  UploadCloud,
  FileDown,
  Lightbulb,
  AlertTriangle,
  Gauge,
} from 'lucide-react';
import {
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Tooltip,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Legend,
} from 'recharts';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { ScopeBadge } from '../components/ScopeBadge';

const SCOPE_COLORS = ['#f59e0b', '#3b82f6', '#10b981'];

export default function Dashboard() {
  const { selectedPeriod } = useAuth();
  const [summary, setSummary] = useState(null);
  const [trends, setTrends] = useState([]);
  const [recommendations, setRecommendations] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([
      api.get(`/calculations/summary?period=${selectedPeriod}`),
      api.get('/calculations/trends'),
      api.get('/recommendations'),
    ])
      .then(([sumRes, trRes, recRes]) => {
        if (!active) return;
        setSummary(sumRes.data);
        setTrends(trRes.data);
        setRecommendations(recRes.data);
      })
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [selectedPeriod]);

  if (loading) {
    return <div className="py-16 text-center text-slate-500 text-sm">Loading carbon inventory...</div>;
  }

  const scopeData = [
    { name: 'Scope 1 (Direct Fuel)', value: summary?.scope1 || 0 },
    { name: 'Scope 2 (Electricity)', value: summary?.scope2 || 0 },
    { name: 'Scope 3 (Materials)', value: summary?.scope3 || 0 },
  ].filter((d) => d.value > 0);

  const topHotspots = (summary?.hotspots || []).slice(0, 3);
  const topRecs = recommendations.slice(0, 3);
  const totalSavingsOpp = recommendations
    .filter((r) => r.status !== 'dismissed')
    .reduce((acc, r) => acc + (r.annualCostSavings || 0), 0);

  return (
    <div className="space-y-6">
      {/* Header & Quick Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Carbon Footprint Dashboard</h1>
          <p className="text-sm text-slate-500">
            Scope 1, 2 & 3 manufacturing inventory for <strong>{selectedPeriod}</strong>
          </p>
        </div>
        <div className="flex flex-wrap gap-2.5">
          <Link
            to="/activities"
            className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-medium rounded-lg shadow-sm transition"
          >
            <UploadCloud className="w-4 h-4" /> Add Activity / Upload Bill
          </Link>
          <Link
            to="/reports"
            className="inline-flex items-center gap-2 px-4 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 text-sm font-medium rounded-lg transition"
          >
            <FileDown className="w-4 h-4" /> Export Report
          </Link>
        </div>
      </div>

      {(summary?.excludedRecords?.length > 0 || summary?.incompleteCount > 0 || summary?.rejectedCount > 0) && (
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl p-4 flex items-start gap-3 text-sm">
          <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-1.5">
            <div>
              <strong>{summary.excludedRecords?.length || (summary.incompleteCount || 0) + (summary.rejectedCount || 0)}</strong>{' '}
              activity record(s) were excluded from emissions totals rather than zeroed out
              {summary.incompleteCount > 0 ? ` (${summary.incompleteCount} incomplete` : ''}
              {summary.rejectedCount > 0
                ? `${summary.incompleteCount > 0 ? ', ' : ' ('}${summary.rejectedCount} rejected`
                : ''}
              {(summary.incompleteCount > 0 || summary.rejectedCount > 0) ? ')' : ''}:
            </div>
            {summary.excludedRecords?.length > 0 && (
              <ul className="list-disc pl-5 space-y-0.5 text-xs text-amber-800">
                {summary.excludedRecords.map((rec, idx) => (
                  <li key={`${rec.activityId}-${idx}`}>
                    <strong>{rec.label}</strong> ({rec.status}): {rec.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {(summary?.hasUnverifiedFactors || summary?.unverifiedCount > 0) && (
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl p-4 flex items-start gap-3 text-sm">
          <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div>
              <strong>{summary.unverifiedCount || summary.unverifiedFactorCodes?.length || 0}</strong>{' '}
              calculated activity record(s) use unverified (<code>TODO_VERIFY</code>) or estimated emission factors
              {summary.unverifiedFactorCodes?.length > 0
                ? `: ${summary.unverifiedFactorCodes.join(', ')}`
                : ''}
              .
            </div>
            {summary.unverifiedActivities?.length > 0 && (
              <div className="text-xs text-amber-800">
                Affected records:{' '}
                {summary.unverifiedActivities
                  .map((a) => `${a.label} (${a.factorCode || a.verificationStatus})`)
                  .join(' · ')}
              </div>
            )}
          </div>
        </div>
      )}

      {/* KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>Total CO₂e Emissions</span>
            <TrendingDown className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="mt-2 text-2xl font-bold text-slate-900">
            {(summary?.total || 0).toLocaleString()} <span className="text-sm font-normal text-slate-500">kg</span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {((summary?.total || 0) / 1000).toFixed(2)} tonnes CO₂e
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>Carbon Intensity</span>
            <Gauge className="w-4 h-4 text-blue-600" />
          </div>
          <div className="mt-2 text-2xl font-bold text-slate-900">
            {summary?.carbonIntensity !== null && summary?.carbonIntensity !== undefined
              ? summary.carbonIntensity
              : '—'}{' '}
            <span className="text-sm font-normal text-slate-500">kg/{summary?.productionUnit || 'unit'}</span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Based on {(summary?.unitsProduced || 0).toLocaleString()} {summary?.productionUnit || 'units'}
            {summary?.productionSource && summary.productionSource !== 'reported' && (
              <span className="ml-1 text-amber-700 font-medium">
                {summary.productionSource === 'capacity_assumed'
                  ? '· based on rated capacity (assumed)'
                  : '· no production figure'}
              </span>
            )}
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>Scope 1 + 2 (Direct & Power)</span>
            <Zap className="w-4 h-4 text-amber-500" />
          </div>
          <div className="mt-2 text-2xl font-bold text-slate-900">
            {((summary?.scope1 || 0) + (summary?.scope2 || 0)).toLocaleString()}{' '}
            <span className="text-sm font-normal text-slate-500">kg</span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            S1: {(summary?.scope1 || 0).toLocaleString()} kg · S2: {(summary?.scope2 || 0).toLocaleString()} kg
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>Identified Annual Savings</span>
            <Lightbulb className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="mt-2 text-2xl font-bold text-emerald-700">
            ₹{totalSavingsOpp.toLocaleString()}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Across {recommendations.length} ranked initiatives
          </div>
        </div>
      </div>

      {/* Charts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-900 mb-4">Scope Breakdown ({selectedPeriod})</h2>
          {scopeData.length === 0 ? (
            <div className="h-60 flex items-center justify-center text-xs text-slate-400">
              No calculated emissions for {selectedPeriod} yet.
            </div>
          ) : (
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={scopeData}
                    dataKey="value"
                    nameKey="name"
                    cx="50%"
                    cy="48%"
                    innerRadius={52}
                    outerRadius={82}
                    paddingAngle={3}
                  >
                    {scopeData.map((_, i) => (
                      <Cell key={i} fill={SCOPE_COLORS[i % SCOPE_COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip formatter={(v) => `${Number(v).toLocaleString()} kg CO₂e`} />
                  <Legend wrapperStyle={{ fontSize: '12px' }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className="lg:col-span-2 bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-900 mb-4">Monthly Emission Trends (kg CO₂e)</h2>
          {trends.length === 0 ? (
            <div className="h-60 flex items-center justify-center text-xs text-slate-400">
              Add activity records to view monthly trends.
            </div>
          ) : (
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={trends}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="period" tick={{ fontSize: 12 }} />
                  <YAxis tick={{ fontSize: 12 }} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: '12px' }} />
                  <Bar dataKey="scope1" name="Scope 1 (Fuel)" stackId="a" fill="#f59e0b" />
                  <Bar dataKey="scope2" name="Scope 2 (Electricity)" stackId="a" fill="#3b82f6" />
                  <Bar dataKey="scope3" name="Scope 3 (Materials)" stackId="a" fill="#10b981" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      {/* Hotspots & Top Recommendations */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Flame className="w-4 h-4 text-amber-500" /> Top 3 Emission Hotspots
            </h2>
            <Link to="/analytics" className="text-xs font-medium text-emerald-700 hover:underline">
              Full Analytics →
            </Link>
          </div>
          {topHotspots.length === 0 ? (
            <p className="text-xs text-slate-400">No hotspots for this period yet.</p>
          ) : (
            <div className="space-y-3">
              {topHotspots.map((h, i) => (
                <div key={i} className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between">
                  <div className="space-y-1">
                    <div className="font-semibold text-sm text-slate-900">{h.label}</div>
                    <div className="flex items-center gap-2">
                      <ScopeBadge scope={h.scope} />
                      <span className="text-[11px] text-slate-500 capitalize">{h.dataQuality?.replace('_', ' ')}</span>
                      {(h.unverified || h.verificationStatus === 'TODO_VERIFY') && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold">
                          TODO_VERIFY
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-bold text-slate-900">{h.emissionsKg.toLocaleString()} kg</div>
                    <div className="text-xs text-slate-500">{h.sharePct}% of total</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Package className="w-4 h-4 text-emerald-600" /> Top Recommended Actions
            </h2>
            <Link to="/recommendations" className="text-xs font-medium text-emerald-700 hover:underline">
              View All & Optimize →
            </Link>
          </div>
          {topRecs.length === 0 ? (
            <p className="text-xs text-slate-400">Generate recommendations from the Recommendations tab.</p>
          ) : (
            <div className="space-y-3">
              {topRecs.map((rec) => (
                <div key={rec._id} className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-semibold text-sm text-slate-900 truncate">{rec.title}</div>
                    <div className="text-xs text-slate-500 mt-0.5">
                      CAPEX ₹{rec.estimatedInvestment.toLocaleString()} · Payback {rec.paybackMonths} mo · Score {rec.priorityScore}/100
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-bold text-emerald-700 text-sm">
                      -{(rec.annualEmissionReduction / 1000).toFixed(1)} t CO₂/yr
                    </div>
                    <div className="text-xs text-slate-600">Save ₹{rec.annualCostSavings.toLocaleString()}/yr</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
