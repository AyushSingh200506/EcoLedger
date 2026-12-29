import React, { useEffect, useState } from 'react';
import { Sliders, RotateCcw } from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';

export default function Simulator() {
  const { selectedPeriod } = useAuth();
  const [params, setParams] = useState({
    electricityReductionPct: 12,
    dieselReductionPct: 25,
    materialSubstitutionPct: 30,
    solarGenerationKwh: 1200,
  });
  const [result, setResult] = useState(null);
  const [error, setError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let timeoutId = null;

    setError(false);

    const timer = setTimeout(async () => {
      let timedOut = false;
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 10000);

      try {
        const { data } = await api.post(
          '/recommendations/simulate',
          {
            period: selectedPeriod,
            ...params,
          },
          {
            timeout: 10000,
            signal: controller.signal,
          }
        );
        if (cancelled) return;
        setResult(data);
        setError(false);
      } catch {
        if (cancelled) return;
        if (!timedOut && controller.signal.aborted) return;
        setResult(null);
        setError(true);
      } finally {
        clearTimeout(timeoutId);
      }
    }, 150);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [params, selectedPeriod, retryCount]);

  const reset = () =>
    setParams({
      electricityReductionPct: 0,
      dieselReductionPct: 0,
      materialSubstitutionPct: 0,
      solarGenerationKwh: 0,
    });

  const baselineKg = Number(result?.baselineTotalKg);
  const projectedKg = Number(result?.projectedTotalKg);
  const hasValidChartData =
    Boolean(result) &&
    Number.isFinite(baselineKg) &&
    Number.isFinite(projectedKg) &&
    baselineKg >= 0 &&
    projectedKg >= 0;

  const chartData =
    hasValidChartData && (baselineKg > 0 || projectedKg > 0)
      ? [
          {
            name: 'Monthly Total CO₂e (kg)',
            Baseline: baselineKg,
            Projected: projectedKg,
          },
        ]
      : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">What-If Decarbonization Simulator</h1>
          <p className="text-sm text-slate-500">
            Adjust operational levers for <strong>{selectedPeriod}</strong> to model projected emissions and INR savings.
          </p>
        </div>
        <button
          onClick={reset}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
        >
          <RotateCcw className="w-3.5 h-3.5" /> Reset Levers
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Controls */}
        <div className="min-w-0 bg-white rounded-xl border border-slate-200 p-4 sm:p-6 shadow-sm space-y-5">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Sliders className="w-4 h-4 text-emerald-600" /> Operational Reduction Levers
          </div>

          <div>
            <div className="flex justify-between text-xs font-medium mb-1.5">
              <span>Electricity Efficiency Reduction (LEDs + VFDs)</span>
              <strong className="text-emerald-700">{params.electricityReductionPct}%</strong>
            </div>
            <input
              type="range"
              min="0"
              max="60"
              value={params.electricityReductionPct}
              onChange={(e) => setParams((p) => ({ ...p, electricityReductionPct: Number(e.target.value) }))}
              className="w-full accent-emerald-600"
            />
          </div>

          <div>
            <div className="flex justify-between text-xs font-medium mb-1.5">
              <span>Diesel Generator Runtime Reduction</span>
              <strong className="text-emerald-700">{params.dieselReductionPct}%</strong>
            </div>
            <input
              type="range"
              min="0"
              max="100"
              value={params.dieselReductionPct}
              onChange={(e) => setParams((p) => ({ ...p, dieselReductionPct: Number(e.target.value) }))}
              className="w-full accent-emerald-600"
            />
          </div>

          <div>
            <div className="flex justify-between text-xs font-medium mb-1.5">
              <span>Recycled Material Substitution (Scope 3)</span>
              <strong className="text-emerald-700">{params.materialSubstitutionPct}%</strong>
            </div>
            <input
              type="range"
              min="0"
              max="100"
              value={params.materialSubstitutionPct}
              onChange={(e) => setParams((p) => ({ ...p, materialSubstitutionPct: Number(e.target.value) }))}
              className="w-full accent-emerald-600"
            />
          </div>

          <div>
            <div className="flex justify-between text-xs font-medium mb-1.5">
              <span>Captive Rooftop Solar Generation (kWh / month)</span>
              <strong className="text-emerald-700">{params.solarGenerationKwh.toLocaleString()} kWh</strong>
            </div>
            <input
              type="range"
              min="0"
              max="5000"
              step="100"
              value={params.solarGenerationKwh}
              onChange={(e) => setParams((p) => ({ ...p, solarGenerationKwh: Number(e.target.value) }))}
              className="w-full accent-emerald-600"
            />
          </div>
        </div>

        {/* Live Projection */}
        <div className="min-w-0 bg-white rounded-xl border border-slate-200 p-4 sm:p-6 shadow-sm space-y-5">
          {error ? (
            <div className="h-64 flex flex-col items-center justify-center text-center space-y-3 px-4">
              <p className="text-sm text-slate-700">
                Calculation service unavailable. Please check that the Python service is running, then retry.
              </p>
              <button
                type="button"
                onClick={() => {
                  setError(false);
                  setRetryCount((c) => c + 1);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Retry
              </button>
            </div>
          ) : result ? (
            result.baselineTotalKg <= 0 ? (
              <>
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-600">
                  No activity data for {selectedPeriod}. Showing nothing until records are added.
                </div>
                <div className="h-52 flex items-center justify-center text-xs text-slate-400">
                  No data for this period
                </div>
              </>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200">
                  <div className="text-xs text-emerald-800 font-medium">Projected Footprint Cut</div>
                  <div className="text-2xl font-bold text-emerald-900 mt-1">-{result.reductionPct}%</div>
                  <div className="text-xs text-emerald-700 mt-0.5">
                    {(result.annualEmissionReductionKg / 1000).toFixed(2)} tonnes CO₂e saved/yr
                  </div>
                </div>
                <div className="p-4 rounded-xl bg-blue-50 border border-blue-200">
                  <div className="text-xs text-blue-800 font-medium">Projected Expense Savings</div>
                  <div className="text-2xl font-bold text-blue-900 mt-1">
                    ₹{result.annualCostSavingsInr.toLocaleString()}
                  </div>
                  <div className="text-xs text-blue-700 mt-0.5">
                    ₹{result.monthlyCostSavingsInr.toLocaleString()} / month
                  </div>
                </div>
              </div>

              {result.baselineIntensity !== null && (
                <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3 flex justify-between">
                  <span>Carbon Intensity Improvement:</span>
                  <span>
                    <strong>{result.baselineIntensity}</strong> →{' '}
                    <strong className="text-emerald-700">{result.projectedIntensity}</strong> kg CO₂e / unit
                  </span>
                </div>
              )}

              {result.usedDefaults && result.defaultsUsed?.length > 0 && (
                <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  Illustrative default factor(s) used for missing DB entries: {result.defaultsUsed.join(', ')}.
                </div>
              )}

              <div className="min-w-0 w-full h-52">
                {!hasValidChartData ? (
                  <div className="h-full flex items-center justify-center text-xs text-slate-400">
                    Projection chart data unavailable.
                  </div>
                ) : chartData.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-xs text-slate-400">
                    No data for this period
                  </div>
                ) : (
                  <ResponsiveContainer width="100%" height={208} minWidth={0}>
                    <BarChart data={chartData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="name" tick={{ fontSize: 12 }} />
                      <YAxis domain={[0, 'auto']} tick={{ fontSize: 12 }} />
                      <Tooltip />
                      <Legend wrapperStyle={{ fontSize: '12px' }} />
                      <Bar dataKey="Baseline" fill="#94a3b8" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                      <Bar dataKey="Projected" fill="#059669" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                    </BarChart>
                  </ResponsiveContainer>
                )}
              </div>
              </>
            )
          ) : (
            <div className="h-64 flex items-center justify-center text-xs text-slate-400">
              Calculating projection...
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
