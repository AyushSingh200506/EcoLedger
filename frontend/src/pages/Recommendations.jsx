import React, { useEffect, useState } from 'react';
import { Lightbulb, RefreshCw, CheckCircle, XCircle, Wallet, Sparkles } from 'lucide-react';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';

export default function Recommendations() {
  const { selectedPeriod } = useAuth();
  const [recs, setRecs] = useState([]);
  const [investments, setInvestments] = useState([]);
  const [budget, setBudget] = useState('100000');
  const [optResult, setOptResult] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const [rRes, iRes] = await Promise.all([
      api.get('/recommendations'),
      api.get('/recommendations/investments/all'),
    ]);
    setRecs(rRes.data);
    setInvestments(iRes.data);
  };

  useEffect(() => {
    load();
  }, []);

  const handleGenerate = async () => {
    setBusy(true);
    try {
      await api.post('/recommendations/generate', { period: selectedPeriod });
      await load();
    } finally {
      setBusy(false);
    }
  };

  const handleStatus = async (id, status) => {
    await api.patch(`/recommendations/${id}/status`, { status });
    await load();
  };

  const handleOptimize = async (e) => {
    e.preventDefault();
    const { data } = await api.post('/recommendations/optimize', { budget: Number(budget) });
    setOptResult(data);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Balanced Decarbonization Recommendations</h1>
          <p className="text-sm text-slate-500">
            Ranked via balanced scoring (40% Financial ROI + 40% Carbon Reduction + 20% Feasibility).
          </p>
        </div>
        <button
          onClick={handleGenerate}
          disabled={busy}
          className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-lg shadow-sm disabled:opacity-50"
        >
          <RefreshCw className={`w-4 h-4 ${busy ? 'animate-spin' : ''}`} />
          Re-evaluate for {selectedPeriod}
        </button>
      </div>

      {/* Budget-Constrained Knapsack Optimizer */}
      <div className="bg-gradient-to-r from-slate-900 to-emerald-950 text-white rounded-xl p-5 shadow-md space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-emerald-400 flex items-center gap-1.5">
              <Wallet className="w-4 h-4" /> Capital Budget Optimizer (0/1 Knapsack)
            </div>
            <h2 className="text-lg font-bold mt-1">Maximize CO₂e Reduction Within Your Available Budget</h2>
          </div>

          <form onSubmit={handleOptimize} className="flex items-center gap-2">
            <div className="relative">
              <span className="absolute left-3 top-2.5 text-slate-400 text-sm">₹</span>
              <input
                type="number"
                min="0"
                step="1000"
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
                className="pl-7 pr-3 py-2 rounded-lg bg-slate-800 border border-slate-700 text-white text-sm w-40 focus:outline-none focus:border-emerald-400"
              />
            </div>
            <button
              type="submit"
              className="px-4 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold text-sm rounded-lg flex items-center gap-1.5"
            >
              <Sparkles className="w-4 h-4" /> Optimize Plan
            </button>
          </form>
        </div>

        {optResult && (
          <div className="bg-white/10 border border-white/15 rounded-lg p-4 space-y-2.5">
            <div className="flex flex-wrap gap-6 text-sm">
              <div>
                <span className="text-slate-300 text-xs block">Selected Actions</span>
                <strong>{optResult.selectedActions.length} initiatives</strong>
              </div>
              <div>
                <span className="text-slate-300 text-xs block">Total CAPEX Used</span>
                <strong>₹{optResult.totalInvestment.toLocaleString()}</strong>{' '}
                <span className="text-xs text-slate-300">(₹{optResult.remainingBudget.toLocaleString()} left)</span>
              </div>
              <div>
                <span className="text-slate-300 text-xs block">Annual CO₂e Reduction</span>
                <strong className="text-emerald-300">
                  {(optResult.totalAnnualEmissionReductionKg / 1000).toFixed(2)} tonnes/yr
                </strong>
              </div>
              <div>
                <span className="text-slate-300 text-xs block">Annual Cost Savings</span>
                <strong className="text-emerald-300">₹{optResult.totalAnnualCostSavingsInr.toLocaleString()}/yr</strong>
              </div>
            </div>
            {optResult.selectedActions.length > 0 && (
              <div className="text-xs text-emerald-100 flex flex-wrap gap-2 pt-1">
                {optResult.selectedActions.map((a) => (
                  <span key={a.id} className="px-2.5 py-1 rounded-full bg-emerald-500/20 border border-emerald-400/30">
                    ✓ {a.title} (₹{a.estimatedInvestment.toLocaleString()})
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Recommendation Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {recs.map((rec) => (
          <div
            key={rec._id}
            className={`bg-white rounded-xl border p-5 shadow-sm flex flex-col justify-between space-y-4 ${
              rec.status === 'dismissed' ? 'opacity-60 border-slate-200' : 'border-slate-200'
            }`}
          >
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Lightbulb className="w-5 h-5 text-emerald-600 shrink-0" />
                  <h3 className="font-bold text-slate-900 text-base">{rec.title}</h3>
                </div>
                <span className="px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-200 text-xs font-bold shrink-0">
                  Score {rec.priorityScore}/100
                </span>
              </div>

              {rec.problemIdentified && (
                <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5">
                  <strong>Hotspot:</strong> {rec.problemIdentified}
                </div>
              )}

              <p className="text-xs text-slate-600 leading-relaxed">{rec.description}</p>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-100 text-xs">
              <div>
                <span className="text-slate-400 block">Investment</span>
                <strong className="text-slate-900">₹{rec.estimatedInvestment.toLocaleString()}</strong>
              </div>
              <div>
                <span className="text-slate-400 block">Annual Savings</span>
                <strong className="text-emerald-700">₹{rec.annualCostSavings.toLocaleString()}</strong>
              </div>
              <div>
                <span className="text-slate-400 block">CO₂ Reduction</span>
                <strong className="text-emerald-700">{(rec.annualEmissionReduction / 1000).toFixed(2)} t/yr</strong>
              </div>
              <div>
                <span className="text-slate-400 block">Payback / ROI</span>
                <strong className="text-slate-900">{rec.paybackMonths} mo ({rec.roiPct}%)</strong>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-slate-100">
              <span className="text-xs font-medium capitalize text-slate-500">
                Status: <strong className="text-slate-800">{rec.status.replace('_', ' ')}</strong>
              </span>
              <div className="flex gap-2">
                {rec.status !== 'implemented' && (
                  <button
                    onClick={() => handleStatus(rec._id, rec.status === 'accepted' ? 'implemented' : 'accepted')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                  >
                    <CheckCircle className="w-3.5 h-3.5" />
                    {rec.status === 'accepted' ? 'Mark Implemented' : 'Accept Plan'}
                  </button>
                )}
                {rec.status === 'suggested' && (
                  <button
                    onClick={() => handleStatus(rec._id, 'dismissed')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-600 text-xs font-medium"
                  >
                    <XCircle className="w-3.5 h-3.5" /> Dismiss
                  </button>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Investments Tracker */}
      {investments.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-900 mb-3">Committed Reduction Investments</h2>
          <div className="space-y-2">
            {investments.map((inv) => (
              <div key={inv._id} className="p-3 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between text-xs">
                <div>
                  <div className="font-semibold text-slate-900">{inv.title}</div>
                  <div className="text-slate-500">
                    CAPEX: ₹{inv.actualInvestment.toLocaleString()} · Expected Savings: ₹{inv.expectedAnnualSavings.toLocaleString()}/yr
                  </div>
                </div>
                <span className="px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 font-semibold capitalize">
                  {inv.status.replace('_', ' ')}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
