import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Lightbulb, RefreshCw, CheckCircle, XCircle, Wallet, ChevronDown, ChevronUp } from 'lucide-react';
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ReferenceDot,
  ReferenceLine,
} from 'recharts';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { usePageResources } from '../hooks/usePageResources';

const EMPTY = [];

export default function Recommendations() {
  const { selectedPeriod } = useAuth();
  const { data, errors, loading, reload } = usePageResources(selectedPeriod, {
    recs: async () => (await api.get(`/recommendations?period=${selectedPeriod}`)).data,
    investments: async () => (await api.get('/recommendations/investments/all')).data,
    summary: async () => (await api.get(`/calculations/summary?period=${selectedPeriod}`)).data,
  });
  const recs = data.recs || EMPTY;
  const investments = data.investments || EMPTY;
  const sumData = data.summary;
  const hasCalculatedActivity = !!sumData && ((sumData.totalEmissionsKg || 0) > 0 ||
    (sumData.scope1 || 0) + (sumData.scope2 || 0) + (sumData.scope3 || 0) > 0);
  const [budget, setBudget] = useState(100000);
  const [mode, setMode] = useState('max_co2');
  const [maxPaybackMonths, setMaxPaybackMonths] = useState('48');
  const [optResult, setOptResult] = useState(null);
  const [optimizerError, setOptimizerError] = useState('');
  const [optRetryCount, setOptRetryCount] = useState(0);
  const [optBusy, setOptBusy] = useState(false);
  const [frontier, setFrontier] = useState(null);
  const [frontierError, setFrontierError] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [generationFailed, setGenerationFailed] = useState(false);
  const generating = useRef(false);
  const optAbortRef = useRef(null);
  const optImmediateRef = useRef(false);
  const [expandedAssumptions, setExpandedAssumptions] = useState({});

  const toggleAssumptions = (id) => {
    setExpandedAssumptions((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const maxCapex = useMemo(() => {
    const latestPeriod = recs
      .map((r) => r.reportingPeriod)
      .filter(Boolean)
      .sort((a, b) => b.localeCompare(a))[0];
    const excluded = new Set(['dismissed', 'in_progress', 'implemented']);
    const totalEligibleCapex = recs
      .filter((r) => (!latestPeriod || r.reportingPeriod === latestPeriod) && !excluded.has(r.status))
      .reduce((sum, r) => sum + (Number(r.estimatedInvestment) || 0), 0);
    return Math.max(5000, Math.ceil(totalEligibleCapex / 5000) * 5000 || 100000);
  }, [recs]);

  useEffect(() => {
    if (budget > maxCapex) {
      setBudget(maxCapex);
    }
  }, [maxCapex, budget]);

  useEffect(() => {
    let active = true;
    optAbortRef.current?.abort?.();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    optAbortRef.current = controller;

    setOptResult(null);
    setFrontier(null);
    setOptimizerError('');
    setFrontierError('');
    if (!hasCalculatedActivity || recs.length === 0) {
      setOptBusy(false);
      return () => {
        active = false;
        controller?.abort?.();
      };
    }

    const trimmedPayback = String(maxPaybackMonths ?? '').trim();
    const paybackVal = trimmedPayback === '' ? null : Number(trimmedPayback);
    if (paybackVal !== null && (!Number.isFinite(paybackVal) || paybackVal <= 0)) {
      setOptBusy(false);
      setOptimizerError('Enter a positive payback cap or leave it blank.');
      return () => {
        active = false;
        controller?.abort?.();
      };
    }

    const rawBudget = Number(budget);
    if (!Number.isFinite(rawBudget) || rawBudget < 0) {
      setOptBusy(false);
      setOptimizerError('Enter a valid non-negative capital budget.');
      return () => {
        active = false;
        controller?.abort?.();
      };
    }
    const cleanBudget = Math.min(rawBudget, maxCapex);
    const delayMs = optImmediateRef.current ? 0 : 150;
    optImmediateRef.current = false;

    const timer = setTimeout(async () => {
      setOptBusy(true);
      const reqConfig = controller ? { signal: controller.signal } : {};
      try {
        const [optSettled, frSettled] = await Promise.allSettled([
          api.post(
            '/recommendations/optimize',
            {
              period: selectedPeriod,
              budget: cleanBudget,
              mode,
              maxPaybackMonths: paybackVal,
            },
            reqConfig
          ),
          api.post(
            '/recommendations/frontier',
            {
              period: selectedPeriod,
              maxPaybackMonths: paybackVal,
            },
            reqConfig
          ),
        ]);
        if (!active) return;

        if (optSettled.status !== 'fulfilled') {
          const err = optSettled.reason;
          const serverMsg = err?.response?.data?.error;
          setOptResult(null);
          setFrontier(null);
          setOptimizerError(
            typeof serverMsg === 'string' && serverMsg.trim()
              ? serverMsg
              : err?.code === 'ECONNABORTED'
              ? 'Optimization timed out. Please retry.'
              : 'Optimization failed. Please retry.'
          );
          return;
        }

        setOptResult(optSettled.value.data);
        if (frSettled.status === 'fulfilled') {
          setFrontier(frSettled.value.data);
        } else {
          setFrontier(null);
          setFrontierError('Pareto frontier chart could not be loaded.');
        }
      } finally {
        if (active) setOptBusy(false);
      }
    }, delayMs);

    return () => {
      active = false;
      clearTimeout(timer);
      controller?.abort?.();
    };
  }, [budget, maxCapex, mode, maxPaybackMonths, recs, hasCalculatedActivity, selectedPeriod, optRetryCount]);

  const handleRetryOptimize = () => {
    optAbortRef.current?.abort?.();
    setOptimizerError('');
    setFrontierError('');
    const trimmed = String(maxPaybackMonths ?? '').trim();
    if (trimmed !== maxPaybackMonths) {
      setMaxPaybackMonths(trimmed);
    }
    const rawBudget = Number(budget);
    if (!Number.isFinite(rawBudget) || rawBudget < 0) {
      setBudget(Math.min(100000, maxCapex));
    } else if (rawBudget > maxCapex) {
      setBudget(maxCapex);
    }
    optImmediateRef.current = true;
    setOptRetryCount((c) => c + 1);
  };

  const handleGenerate = async () => {
    if (generating.current) return;
    generating.current = true;
    setBusy(true);
    setActionError('');
    setGenerationFailed(false);
    try {
      await api.post('/recommendations/generate', { period: selectedPeriod });
      await reload(true);
    } catch (err) {
      if (err?.response?.data?.isDemoReadOnly) {
        setActionError(err.response.data.error);
      } else {
        setActionError('Recommendation generation failed. Please retry.');
        setGenerationFailed(true);
      }
    } finally {
      generating.current = false;
      setBusy(false);
    }
  };

  const handleStatus = async (id, status) => {
    setActionError('');
    setGenerationFailed(false);
    try {
      await api.patch(`/recommendations/${id}/status`, { status });
      await reload(true);
    } catch (err) {
      setActionError(err?.response?.data?.isDemoReadOnly ? err.response.data.error : 'Could not update recommendation. Please retry.');
    }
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

      {loading && <p role="status" className="text-sm text-slate-600">Loading recommendations…</p>}
      {Object.keys(errors).length > 0 && (
        <div role="alert" className="bg-amber-50 border border-amber-200 p-3 rounded-lg text-sm text-amber-900 flex flex-wrap items-center justify-between gap-2">
          <span>
            Unavailable:{' '}
            {Object.keys(errors)
              .map((k) => (k === 'recs' ? 'Recommendations' : k === 'summary' ? 'Inventory summary' : k === 'investments' ? 'Investments' : k))
              .join(', ')}.
          </span>
          <button
            type="button"
            onClick={() => reload()}
            disabled={loading}
            className="underline font-semibold disabled:opacity-50"
          >
            Retry
          </button>
        </div>
      )}
      {actionError && (
        <div role="alert" className="rounded-lg bg-red-50 border border-red-200 p-3 text-sm text-red-700 flex flex-wrap items-center justify-between gap-2">
          <span>{actionError}</span>
          {generationFailed && (
            <button
              type="button"
              onClick={handleGenerate}
              disabled={busy}
              className="underline font-semibold disabled:opacity-50"
            >
              Retry
            </button>
          )}
        </div>
      )}
      {/* Live Portfolio Optimizer & Pareto Frontier */}
      {optimizerError && (
        <div role="alert" className="rounded-lg bg-amber-50 border border-amber-200 p-3 text-sm text-amber-900 flex flex-wrap items-center justify-between gap-2">
          <span>{optimizerError}</span>
          <button
            type="button"
            onClick={handleRetryOptimize}
            disabled={optBusy}
            className="underline font-semibold disabled:opacity-50"
          >
            Retry
          </button>
        </div>
      )}
      <div className="min-w-0 bg-gradient-to-r from-slate-900 to-emerald-950 text-white rounded-xl p-3 sm:p-5 shadow-md space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-emerald-400 flex items-center gap-2">
              <Wallet className="w-4 h-4" /> Live Capital Portfolio Optimizer
              {optResult && (
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                    optResult.exact
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/40'
                      : 'bg-amber-500/20 text-amber-300 border border-amber-400/40'
                  }`}
                >
                  {optResult.exact ? 'exact' : 'approximate'}
                </span>
              )}
            </div>
            <h2 className="text-lg font-bold mt-1">
              {mode === 'max_npv'
                ? 'Maximize Net Present Value (NPV) Within Budget'
                : 'Maximize CO₂e Reduction Within Budget & Payback Cap'}
            </h2>
          </div>

          <div className="flex flex-col items-start sm:flex-row sm:flex-wrap sm:items-center gap-3">
            {/* Mode Toggle */}
            <div className="inline-flex rounded-lg bg-slate-800 p-1 border border-slate-700 text-xs">
              <button
                type="button"
                onClick={() => setMode('max_co2')}
                className={`px-3 py-1.5 rounded-md font-semibold transition ${
                  mode === 'max_co2' ? 'bg-emerald-500 text-slate-950' : 'text-slate-300 hover:text-white'
                }`}
              >
                Max CO₂
              </button>
              <button
                type="button"
                onClick={() => setMode('max_npv')}
                className={`px-3 py-1.5 rounded-md font-semibold transition ${
                  mode === 'max_npv' ? 'bg-emerald-500 text-slate-950' : 'text-slate-300 hover:text-white'
                }`}
              >
                Max NPV
              </button>
            </div>

            {/* Payback Cap Input */}
            <label className="flex items-center gap-2 text-xs text-slate-300 bg-slate-800 border border-slate-700 rounded-lg px-3 py-1.5">
              <span>Payback Cap (mo):</span>
              <input
                type="number"
                min="1"
                placeholder="None"
                value={maxPaybackMonths}
                onChange={(e) => setMaxPaybackMonths(e.target.value)}
                className="w-16 bg-slate-900 border border-slate-600 rounded px-2 py-0.5 text-white text-xs focus:outline-none focus:border-emerald-400"
              />
            </label>
          </div>
        </div>

        {/* Budget Slider */}
        <div className="bg-white/5 border border-white/10 rounded-lg p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-slate-300 font-medium">Available Capital Budget</span>
            <strong className="text-base text-emerald-300">₹{Number(budget).toLocaleString()}</strong>
          </div>
          <input
            type="range"
            min={0}
            max={maxCapex}
            step={5000}
            value={budget}
            onChange={(e) => setBudget(Number(e.target.value))}
            className="w-full accent-emerald-400 cursor-pointer"
          />
          <div className="flex flex-wrap justify-between gap-1 text-[11px] text-slate-400">
            <span>₹0</span>
            <span>Eligible CAPEX Pool: ₹{maxCapex.toLocaleString()}</span>
          </div>
        </div>

        {optResult && (
          <>
            {/* 5 Portfolio KPI Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-5 gap-3">
              <div className="bg-white/10 border border-white/15 rounded-lg p-3">
                <span className="text-slate-300 text-[11px] block">Total CO₂e Cut</span>
                <strong className="text-lg text-emerald-300">
                  {(optResult.totalAnnualEmissionReductionKg / 1000).toFixed(2)} t/yr
                </strong>
                <span className="text-[11px] text-slate-400 block">
                  {optResult.totalAnnualEmissionReductionKg.toLocaleString()} kg/yr
                </span>
              </div>
              <div className="bg-white/10 border border-white/15 rounded-lg p-3">
                <span className="text-slate-300 text-[11px] block">Annual Savings</span>
                <strong className="text-lg text-emerald-300">
                  ₹{optResult.totalAnnualCostSavingsInr.toLocaleString()}
                </strong>
                <span className="text-[11px] text-slate-400 block">
                  CAPEX: ₹{optResult.totalInvestment.toLocaleString()}
                </span>
              </div>
              <div className="bg-white/10 border border-white/15 rounded-lg p-3">
                <span className="text-slate-300 text-[11px] block">Portfolio Payback</span>
                <strong className="text-lg text-white">
                  {optResult.portfolioPaybackMonths !== null ? `${optResult.portfolioPaybackMonths} mo` : '—'}
                </strong>
                <span className="text-[11px] text-slate-400 block">
                  Left: ₹{optResult.remainingBudget.toLocaleString()}
                </span>
              </div>
              <div className="bg-white/10 border border-white/15 rounded-lg p-3">
                <span className="text-slate-300 text-[11px] block">Portfolio NPV</span>
                <strong className={`text-lg ${optResult.npv >= 0 ? 'text-emerald-300' : 'text-amber-300'}`}>
                  ₹{optResult.npv.toLocaleString()}
                </strong>
                <span className="text-[11px] text-slate-400 block">
                  {optResult.assumptions?.horizonYears || 7} yr @ {Math.round((optResult.assumptions?.discountRate ?? 0.1) * 100)}%
                </span>
              </div>
              <div className="bg-white/10 border border-white/15 rounded-lg p-3">
                <span className="text-slate-300 text-[11px] block">Lifetime Cost / Tonne</span>
                <strong className="text-lg text-white">
                  {optResult.costPerTonneCo2 !== null
                    ? `₹${Math.round(optResult.costPerTonneCo2).toLocaleString()}/t`
                    : '—'}
                </strong>
                <span className="text-[11px] text-slate-400 block">CAPEX / lifetime tCO₂e</span>
              </div>
            </div>

            {/* Assumptions Bar */}
            {optResult.assumptions && (
              <div className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-400/25 rounded-lg px-3 py-2 space-y-1">
                <div>
                  <strong>Assumptions:</strong> Mode <code>{optResult.assumptions.mode}</code> · Payback cap{' '}
                  {optResult.assumptions.maxPaybackMonths !== null
                    ? `${optResult.assumptions.maxPaybackMonths} mo`
                    : 'none'}{' '}
                  · Discount rate {(optResult.assumptions.discountRate * 100).toFixed(0)}% · Horizon{' '}
                  {optResult.assumptions.horizonYears} years (annuity factor {optResult.assumptions.annuityFactor}x).
                </div>
                {optResult.uncertainty?.ranges && (
                  <div className="text-emerald-200">
                    <strong>Monte Carlo P10–P90 ({optResult.uncertainty.draws} draws):</strong>{' '}
                    CAPEX ₹{Math.round(optResult.uncertainty.ranges.capex.p10).toLocaleString()}–₹
                    {Math.round(optResult.uncertainty.ranges.capex.p90).toLocaleString()} · Saving ₹
                    {Math.round(optResult.uncertainty.ranges.annualSaving.p10).toLocaleString()}–₹
                    {Math.round(optResult.uncertainty.ranges.annualSaving.p90).toLocaleString()}/yr · CO₂{' '}
                    {(optResult.uncertainty.ranges.annualCo2.p10 / 1000).toFixed(2)}–
                    {(optResult.uncertainty.ranges.annualCo2.p90 / 1000).toFixed(2)} t/yr · Payback{' '}
                    {optResult.uncertainty.ranges.paybackMonths.p10}–
                    {optResult.uncertainty.ranges.paybackMonths.p90} mo (P under cap:{' '}
                    {Math.round((optResult.uncertainty.probabilityPaybackUnderCap || 0) * 100)}%) —{' '}
                    <em>{optResult.uncertaintyNote || optResult.uncertainty.disclosure}</em>
                  </div>
                )}
              </div>
            )}

            {/* Pareto Frontier Chart + Selected Actions Table */}
            {(() => {
              const rawPoints = Array.isArray(frontier?.points) ? frontier.points : [];
              const frontierPoints = rawPoints
                .map((p) => ({ capex: Number(p?.capex), co2Kg: Number(p?.co2Kg) }))
                .filter((p) => Number.isFinite(p.capex) && p.capex >= 0 && Number.isFinite(p.co2Kg) && p.co2Kg >= 0)
                .sort((a, b) => a.capex - b.capex);
              const budgetNum = Number(budget);
              const optCapex = Number(optResult.totalInvestment);
              const optCo2 = Number(optResult.totalAnnualEmissionReductionKg);
              const maxFrontierCapex = Math.max(
                1000,
                Number.isFinite(budgetNum) ? budgetNum : 0,
                Number.isFinite(optCapex) ? optCapex : 0,
                ...frontierPoints.map((p) => p.capex)
              );
              const maxFrontierCo2 = Math.max(
                100,
                Number.isFinite(optCo2) ? optCo2 : 0,
                ...frontierPoints.map((p) => p.co2Kg)
              );
              return (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="min-w-0 bg-white/5 border border-white/10 rounded-lg p-3 sm:p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <span className="text-xs font-semibold text-slate-200">
                    CO₂e vs. CAPEX Pareto Frontier
                  </span>
                  <span className="text-[11px] text-amber-300">● Current portfolio</span>
                </div>
                {frontierError ? (
                  <div className="h-56 flex items-center justify-center text-xs text-amber-200 text-center px-3">
                    {frontierError}
                  </div>
                ) : !frontier && optBusy ? (
                  <div className="h-56 flex items-center justify-center text-xs text-slate-300 text-center px-3">
                    Calculating Pareto frontier...
                  </div>
                ) : frontierPoints.length === 0 ? (
                  <div className="h-56 flex items-center justify-center text-xs text-slate-300 text-center px-3">
                    No Pareto frontier points available for these constraints.
                  </div>
                ) : (
                  <div className="min-w-0 w-full h-56">
                  <ResponsiveContainer width="100%" height={224} minWidth={0}>
                    <LineChart data={frontierPoints}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                      <XAxis
                        dataKey="capex"
                        type="number"
                        domain={[0, maxFrontierCapex]}
                        tick={{ fontSize: 11, fill: '#cbd5e1' }}
                        tickFormatter={(v) => `₹${Math.round(v / 1000)}k`}
                      />
                      <YAxis
                        domain={[0, maxFrontierCo2]}
                        tick={{ fontSize: 11, fill: '#cbd5e1' }}
                        tickFormatter={(v) => `${(v / 1000).toFixed(1)}t`}
                      />
                      <Tooltip
                        contentStyle={{ backgroundColor: '#0f172a', borderColor: '#334155', fontSize: '12px' }}
                        formatter={(v) => [`${Number(v).toLocaleString()} kg CO₂e/yr`, 'CO₂e Cut']}
                        labelFormatter={(l) => `CAPEX: ₹${Number(l).toLocaleString()}`}
                      />
                      <Line
                        type="stepAfter"
                        dataKey="co2Kg"
                        stroke="#34d399"
                        strokeWidth={2.5}
                        dot={{ r: 3, fill: '#34d399' }}
                        isAnimationActive={false}
                      />
                      {Number.isFinite(budgetNum) && (
                        <ReferenceLine x={budgetNum} stroke="#94a3b8" strokeDasharray="4 4" />
                      )}
                      {Number.isFinite(optCapex) && Number.isFinite(optCo2) && (
                        <ReferenceDot
                          x={optCapex}
                          y={optCo2}
                          r={6}
                          fill="#f59e0b"
                          stroke="#ffffff"
                          strokeWidth={2}
                        />
                      )}
                    </LineChart>
                  </ResponsiveContainer>
                  </div>
                )}
              </div>

              <div className="min-w-0 bg-white/5 border border-white/10 rounded-lg p-3 sm:p-4 overflow-x-auto">
                <div className="text-xs font-semibold text-slate-200 mb-2">
                  Selected Actions ({optResult.selectedActions.length}) & Marginal Contribution
                </div>
                {optResult.selectedActions.length === 0 ? (
                  <div className="h-44 flex items-center justify-center text-xs text-slate-400">
                    No eligible actions fit within this budget and payback cap.
                  </div>
                ) : (
                  <table className="w-full text-left text-xs">
                    <thead className="text-[11px] text-slate-400 border-b border-white/10">
                      <tr>
                        <th className="py-1.5 pr-2">Action</th>
                        <th className="py-1.5 px-2 text-right">CAPEX</th>
                        <th className="py-1.5 px-2 text-right">Marginal CO₂</th>
                        <th className="py-1.5 pl-2 text-right">Marginal NPV</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/10">
                      {optResult.selectedActions.map((a) => (
                        <tr key={a.id}>
                          <td className="py-2 pr-2 text-slate-100">
                            <div className="font-medium">{a.title}</div>
                            {a.group && (
                              <span className="text-[10px] text-emerald-300">group: {a.group}</span>
                            )}
                          </td>
                          <td className="py-2 px-2 text-right whitespace-nowrap">
                            ₹{a.estimatedInvestment.toLocaleString()}
                          </td>
                          <td className="py-2 px-2 text-right text-emerald-300 whitespace-nowrap">
                            {a.marginalCo2Kg.toLocaleString()} kg
                          </td>
                          <td className="py-2 pl-2 text-right whitespace-nowrap">
                            ₹{a.marginalNpvInr.toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
              );
            })()}
          </>
        )}
      </div>

      {/* Recommendation Cards */}
      {errors.summary && !sumData ? (
        <div role="alert" className="bg-amber-50 border border-amber-200 rounded-xl p-5 text-sm text-amber-900">
          Inventory summary unavailable.{' '}
          <button type="button" onClick={() => reload()} disabled={loading} className="underline font-semibold">
            Retry
          </button>
        </div>
      ) : !sumData ? (
        <p className="text-sm text-slate-500">Loading inventory summary…</p>
      ) : errors.recs && !data.recs ? (
        <div role="alert" className="bg-amber-50 border border-amber-200 rounded-xl p-5 text-sm text-amber-900">
          Recommendations unavailable.{' '}
          <button type="button" onClick={() => reload()} disabled={loading} className="underline font-semibold">
            Retry
          </button>
        </div>
      ) : !hasCalculatedActivity ? (
        <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-500 shadow-sm">
          No activity data for {selectedPeriod}. Showing nothing until records are added.
        </div>
      ) : recs.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-500 shadow-sm">
          No recommendations for {selectedPeriod} yet. Click Re-evaluate to generate initiatives from calculated activity.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {recs.map((rec) => (
          <div
            key={rec._id}
            className={`min-w-0 bg-white rounded-xl border p-4 sm:p-5 shadow-sm flex flex-col justify-between space-y-4 ${
              rec.status === 'dismissed' ? 'opacity-60 border-slate-200' : 'border-slate-200'
            }`}
          >
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Lightbulb className="w-5 h-5 text-emerald-600 shrink-0" />
                  <h3 className="font-bold text-slate-900 text-base">{rec.title}</h3>
                </div>
                <div className="flex flex-col items-end gap-1 shrink-0">
                  <span className="px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-200 text-xs font-bold">
                    Score {rec.priorityScore}/100
                  </span>
                  {rec.assumptionsStatus !== 'sourced' && (
                    <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold">
                      Assumptions not yet verified
                    </span>
                  )}
                </div>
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
                {rec.ranges?.capex && (
                  <span className="block text-[10px] text-slate-400">
                    (₹{Math.round(rec.ranges.capex.p10).toLocaleString()} to ₹
                    {Math.round(rec.ranges.capex.p90).toLocaleString()})
                  </span>
                )}
              </div>
              <div>
                <span className="text-slate-400 block">Annual Savings</span>
                <strong className="text-emerald-700">₹{rec.annualCostSavings.toLocaleString()}</strong>
                {rec.ranges?.annualSaving && (
                  <span className="block text-[10px] text-slate-400">
                    (₹{Math.round(rec.ranges.annualSaving.p10).toLocaleString()} to ₹
                    {Math.round(rec.ranges.annualSaving.p90).toLocaleString()})
                  </span>
                )}
              </div>
              <div>
                <span className="text-slate-400 block">CO₂ Reduction</span>
                <strong className="text-emerald-700">{(rec.annualEmissionReduction / 1000).toFixed(2)} t/yr</strong>
                {rec.ranges?.annualCo2 && (
                  <span className="block text-[10px] text-slate-400">
                    ({(rec.ranges.annualCo2.p10 / 1000).toFixed(2)} to{' '}
                    {(rec.ranges.annualCo2.p90 / 1000).toFixed(2)} t)
                  </span>
                )}
              </div>
              <div>
                <span className="text-slate-400 block">Payback / ROI</span>
                <strong className="text-slate-900">{rec.paybackMonths == null ? 'never' : `${rec.paybackMonths} mo`} ({rec.roiPct}%)</strong>
                {rec.ranges?.paybackMonths && (
                  <span className="block text-[10px] text-slate-400">
                    ({rec.ranges.paybackMonths.p10} to {rec.ranges.paybackMonths.p90} mo)
                  </span>
                )}
              </div>
            </div>

            {Array.isArray(rec.assumptionDetails) && rec.assumptionDetails.length > 0 && (
              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => toggleAssumptions(rec._id)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-slate-900"
                >
                  {expandedAssumptions[rec._id] ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                  Show assumptions
                </button>
                {expandedAssumptions[rec._id] && (
                  <div className="mt-2 bg-slate-50 border border-slate-200 rounded-lg p-2.5 space-y-1 text-[11px] text-slate-600">
                    {rec.assumptionDetails.map((ad, i) => (
                      <div key={i} className="flex flex-col sm:flex-row sm:justify-between gap-1">
                        <span>
                          <strong>{ad.parameter}:</strong> {ad.low} / {ad.likely} / {ad.high} ({ad.unit})
                        </span>
                        <span className={ad.source === 'TODO_VERIFY' ? 'text-amber-700 font-semibold' : 'text-slate-500'}>
                          {ad.sourceDisplay || (typeof ad.source === 'string' ? ad.source : ad.source?.name)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
              <span className="text-xs font-medium capitalize text-slate-500">
                Status: <strong className="text-slate-800">{rec.status.replace('_', ' ')}</strong>
              </span>
              <div className="flex flex-wrap gap-2">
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
      )}

      {/* Investments Tracker */}
      {investments.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-900 mb-3">Committed Reduction Investments</h2>
          <div className="space-y-2">
            {investments.map((inv) => (
              <div key={inv._id} className="p-3 rounded-lg bg-slate-50 border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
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
