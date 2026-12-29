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
import { geographicProxyLabel, getPlainFactorName } from '../utils/factorLabels';

const SCOPE_COLORS = ['#f59e0b', '#3b82f6', '#10b981'];

export default function Dashboard() {
  const { selectedPeriod, basePath = '' } = useAuth();
  const [summary, setSummary] = useState(null);
  const [periodActivities, setPeriodActivities] = useState([]);
  const [trends, setTrends] = useState([]);
  const [recommendations, setRecommendations] = useState([]);
  const [showUnverifiedDetails, setShowUnverifiedDetails] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setShowUnverifiedDetails(false);
    setSummary(null);
    setTrends([]);
    setRecommendations([]);
    setPeriodActivities([]);
    setLoadError('');
    const requests = [
      [`/calculations/summary?period=${selectedPeriod}`, setSummary, 'Inventory'],
      ['/calculations/trends', setTrends, 'Trends'],
      [`/recommendations?period=${selectedPeriod}`, setRecommendations, 'Recommendations'],
      [`/activities?period=${selectedPeriod}`, setPeriodActivities, 'Activity details'],
    ];
    for (const [url, apply, label] of requests) {
      api.get(url).then(({ data }) => {
        if (active) apply(data);
      }).catch(() => {
        if (active) setLoadError(previous => `${previous} ${label} unavailable.`.trim());
      }).finally(() => {
        if (active && label === 'Inventory') setLoading(false);
      });
    }
    return () => {
      active = false;
    };
  }, [selectedPeriod]);

  if (loading) {
    return <div className="py-16 text-center text-slate-500 text-sm">Loading carbon inventory...</div>;
  }

  if (!summary) return <div role="alert">Inventory unavailable. Reload to retry.</div>;

  const scopeData = [
    { name: 'Scope 1 (Direct Fuel)', value: summary?.scope1 || 0 },
    { name: 'Scope 2 (Electricity)', value: summary?.scope2 || 0 },
    { name: 'Scope 3 (Materials)', value: summary?.scope3 || 0 },
  ].filter((d) => d.value > 0);

  const topHotspots = (summary?.hotspots || []).slice(0, 3);
  const topRecs = recommendations.slice(0, 3);
  const hasCalculatedActivity =
    (summary?.totalEmissionsKg || 0) > 0 ||
    (summary?.scope1 || 0) + (summary?.scope2 || 0) + (summary?.scope3 || 0) > 0;
  const totalSavingsOpp = recommendations
    .filter((r) => r.status !== 'dismissed')
    .reduce((acc, r) => acc + (r.annualCostSavings || 0), 0);

  const calculatedRecords = periodActivities.filter((a) => a.calculation?.status === 'calculated');
  const unverifiedRecords = calculatedRecords.filter(
    (a) =>
      a.calculation?.emissionFactor?.unverified ||
      a.calculation?.emissionFactor?.verificationStatus === 'TODO_VERIFY' ||
      a.calculation?.emissionFactor?.sourceStatus === 'TODO_VERIFY'
  );
  const unverifiedRecordCount =
    unverifiedRecords.length > 0 ? unverifiedRecords.length : summary?.unverifiedCount || 0;
  const totalRecordCount =
    calculatedRecords.length > 0 ? calculatedRecords.length : unverifiedRecordCount;
  const unverifiedKg = Number(
    (unverifiedRecords.length > 0
      ? unverifiedRecords.reduce((sum, a) => sum + (Number(a.calculation?.emissions?.value) || 0), 0)
      : (summary?.unverifiedActivities || []).reduce((sum, a) => sum + (Number(a.emissionsKg) || 0), 0)
    ).toFixed(2)
  );
  const totalKgForPct = Number(summary?.total || 0);
  const unverifiedPct =
    totalKgForPct > 0 ? Number(((unverifiedKg / totalKgForPct) * 100).toFixed(1)) : 0;

  const affectedFactorTags = [];
  const seenAffectedFactors = new Set();
  const tagSourceList =
    unverifiedRecords.length > 0 ? unverifiedRecords : summary?.unverifiedActivities || [];
  for (const item of tagSourceList) {
    const factorCode = item.calculation?.emissionFactor?.code || item.factorCode || '';
    const plainName = getPlainFactorName({
      factorCode,
      subType: item.subType,
      materialType: item.materialType,
      fuelType: item.fuelType,
      category: item.category,
      activityType: item.activityType,
      name: item.calculation?.emissionFactor?.name || item.factorName || item.label,
    });
    const key = factorCode || plainName;
    if (seenAffectedFactors.has(key)) continue;
    seenAffectedFactors.add(key);
    affectedFactorTags.push({ factorCode, plainName });
  }

  return (
    <div className="space-y-6">
      {loadError && <div role="alert" className="text-amber-800">{loadError}</div>}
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
            to={`${basePath}/activities`}
            className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-medium rounded-lg shadow-sm transition"
          >
            <UploadCloud className="w-4 h-4" /> Add Activity / Upload Bill
          </Link>
          <Link
            to={`${basePath}/reports`}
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
          <div className="space-y-2 flex-1 min-w-0">
            <div className="font-semibold">Some figures are estimates</div>
            <div>
              {unverifiedRecordCount} of {totalRecordCount} records use factors whose source is still pending.
              They make up {unverifiedKg.toLocaleString()} kg ({unverifiedPct}%) of the total.
            </div>
            {affectedFactorTags.length > 0 && (
              <>
              <div className="font-medium">Unverified Factors · source pending</div>
              <div className="flex flex-wrap gap-1.5">
                {affectedFactorTags.map((tag, index) => (
                  <React.Fragment key={tag.factorCode || tag.plainName}>
                  {index > 0 && <span aria-hidden="true">·</span>}
                  <span
                    title={tag.factorCode}
                    className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300 text-xs font-medium"
                  >
                    {tag.plainName}
                  </span>
                  </React.Fragment>
                ))}
              </div>
              </>
            )}
            {summary.unverifiedActivities?.length > 0 && (
              <div className="space-y-1">
                <button
                  type="button"
                  onClick={() => setShowUnverifiedDetails((v) => !v)}
                  className="text-xs font-medium text-amber-800 underline hover:text-amber-950"
                >
                  {showUnverifiedDetails ? 'Hide details' : 'Show details'}
                </button>
                {showUnverifiedDetails && (
                  <div className="text-xs text-amber-800">
                    Affected records:{' '}
                    {summary.unverifiedActivities
                      .map((a) => `${a.label} (${a.factorCode || a.verificationStatus})`)
                      .join(' · ')}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {summary?.hasGeographicProxies && summary?.geographicProxyActivities?.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl px-4 py-3 flex items-start gap-3 text-xs">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <strong>Geographic Proxy Factors:</strong>{' '}
            {summary.geographicProxyActivities
              .map(geographicProxyLabel)
              .join(' · ')}
          </div>
        </div>
      )}

      {/* KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="min-w-0 bg-white rounded-xl border border-slate-200 p-3 sm:p-5 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>Total CO₂e Emissions</span>
            <TrendingDown className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="mt-2 text-lg sm:text-2xl font-bold text-slate-900 break-words">
            {(summary?.total || 0).toLocaleString()} <span className="text-sm font-normal text-slate-500">kg</span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {((summary?.total || 0) / 1000).toFixed(2)} tonnes CO₂e
          </div>
        </div>

        <div className="min-w-0 bg-white rounded-xl border border-slate-200 p-3 sm:p-5 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>Carbon Intensity</span>
            <Gauge className="w-4 h-4 text-blue-600" />
          </div>
          <div className="mt-2 text-lg sm:text-2xl font-bold text-slate-900 break-words">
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

        <div className="min-w-0 bg-white rounded-xl border border-slate-200 p-3 sm:p-5 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>Scope 1 + 2 (Direct & Power)</span>
            <Zap className="w-4 h-4 text-amber-500" />
          </div>
          <div className="mt-2 text-lg sm:text-2xl font-bold text-slate-900 break-words">
            {((summary?.scope1 || 0) + (summary?.scope2 || 0)).toLocaleString()}{' '}
            <span className="text-sm font-normal text-slate-500">kg</span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            S1: {(summary?.scope1 || 0).toLocaleString()} kg · S2: {(summary?.scope2 || 0).toLocaleString()} kg
          </div>
        </div>

        <div className="min-w-0 bg-white rounded-xl border border-slate-200 p-3 sm:p-5 shadow-sm">
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>Identified Annual Savings</span>
            <Lightbulb className="w-4 h-4 text-emerald-600" />
          </div>
          {hasCalculatedActivity ? (
            <>
              <div className="mt-2 text-lg sm:text-2xl font-bold text-emerald-700 break-words">
                ₹{totalSavingsOpp.toLocaleString()}
              </div>
              <div className="mt-1 text-xs text-slate-500">
                Across {recommendations.length} ranked initiatives
              </div>
            </>
          ) : (
            <div className="mt-2 text-xs text-slate-500">
              No activity data for {selectedPeriod}. Showing nothing until records are added.
            </div>
          )}
        </div>
      </div>

      {/* Charts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="min-w-0 bg-white rounded-xl border border-slate-200 p-3 sm:p-5 shadow-sm">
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

        <div className="min-w-0 lg:col-span-2 bg-white rounded-xl border border-slate-200 p-3 sm:p-5 shadow-sm">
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
        <div className="min-w-0 bg-white rounded-xl border border-slate-200 p-4 sm:p-5 shadow-sm">
          <div className="flex items-center justify-between gap-2 mb-4">
            <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Flame className="w-4 h-4 text-amber-500 shrink-0" /> Top 3 Emission Hotspots
            </h2>
            <Link to={`${basePath}/analytics`} className="text-xs font-medium text-emerald-700 hover:underline shrink-0">
              Full Analytics →
            </Link>
          </div>
          {topHotspots.length === 0 ? (
            <p className="text-xs text-slate-400">No hotspots for this period yet.</p>
          ) : (
            <div className="space-y-3">
              {topHotspots.map((h, i) => (
                <div key={i} className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 sm:gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="font-semibold text-sm text-slate-900 break-words">{h.label}</div>
                    <div className="flex flex-wrap items-center gap-2">
                      <ScopeBadge scope={h.scope} />
                      <span className="text-[11px] text-slate-500 capitalize">{h.dataQuality?.replace('_', ' ')}</span>
                      {(h.unverified || h.verificationStatus === 'TODO_VERIFY') && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold">
                          Unverified - source pending
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-bold text-slate-900">{h.emissionsKg.toLocaleString()} kg</div>
                    <div className="text-xs text-slate-500">{h.sharePct}% of total</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="min-w-0 bg-white rounded-xl border border-slate-200 p-4 sm:p-5 shadow-sm">
          <div className="flex items-center justify-between gap-2 mb-4">
            <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Package className="w-4 h-4 text-emerald-600 shrink-0" /> Top Recommended Actions
            </h2>
            <Link to={`${basePath}/recommendations`} className="text-xs font-medium text-emerald-700 hover:underline shrink-0">
              View All & Optimize →
            </Link>
          </div>
          {topRecs.length === 0 ? (
            <p className="text-xs text-slate-400">Generate recommendations from the Recommendations tab.</p>
          ) : (
            <div className="space-y-3">
              {topRecs.map((rec) => (
                <div key={rec._id} className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-3">
                  <div className="min-w-0">
                    <div className="font-semibold text-sm text-slate-900 break-words sm:truncate">{rec.title}</div>
                    <div className="text-xs text-slate-500 mt-0.5">
                      CAPEX ₹{rec.estimatedInvestment.toLocaleString()} · Payback {rec.paybackMonths == null ? 'never' : `${rec.paybackMonths} mo`} · Score {rec.priorityScore}/100
                    </div>
                  </div>
                  <div className="sm:text-right shrink-0">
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
