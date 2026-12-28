import React from 'react';
import { getPlainFactorName, isSourcePending } from '../utils/factorLabels';

export function EmissionFactorVerificationBox({ factorSnapshots = [], hasUnverifiedFactors = false }) {
  if (!hasUnverifiedFactors && factorSnapshots.length === 0) return null;

  const checkedFactors = factorSnapshots.filter((s) => !isSourcePending(s));
  const pendingFactors = factorSnapshots.filter(isSourcePending);

  return (
    <div
      className={`rounded-lg p-3 border text-xs space-y-2 ${
        hasUnverifiedFactors
          ? 'bg-amber-50 border-amber-200 text-amber-900'
          : 'bg-slate-50 border-slate-200 text-slate-700'
      }`}
    >
      <div className="font-semibold">Emission Factor Verification Status</div>

      <div className="space-y-1.5">
        <div>
          <div className="text-[11px] font-medium text-emerald-800 mb-1">
            Source checked ({checkedFactors.length})
          </div>
          {checkedFactors.length === 0 ? (
            <span className="text-[11px] text-slate-500">None</span>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {checkedFactors.map((s, idx) => (
                <span
                  key={`${s.code}-checked-${idx}`}
                  title={s.code}
                  className="inline-flex items-baseline gap-1 px-2 py-0.5 rounded border border-emerald-400 bg-white text-emerald-800 text-[11px]"
                >
                  <span>{getPlainFactorName({ factorCode: s.code, sourceName: s.sourceName })}</span>
                  <span className="text-[10px] text-slate-500">{s.region || 'Global'}</span>
                </span>
              ))}
            </div>
          )}
        </div>

        <div>
          <div className="text-[11px] font-medium text-amber-900 mb-1">
              Unverified Factors · Unverified - source pending ({pendingFactors.length})
          </div>
          {pendingFactors.length === 0 ? (
            <span className="text-[11px] text-slate-500">None</span>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {pendingFactors.map((s, idx) => (
                <React.Fragment key={`${s.code}-pending-${idx}`}>
                {idx > 0 && <span aria-hidden="true">·</span>}
                <span
                  title={s.code}
                  className="inline-flex items-baseline gap-1 px-2 py-0.5 rounded border border-amber-300 bg-amber-100 text-amber-900 text-[11px] font-medium"
                >
                  <span>{getPlainFactorName({ factorCode: s.code, sourceName: s.sourceName })}</span>
                  <span className="text-[10px] text-amber-700">{s.region || 'Global'}</span>
                </span>
                </React.Fragment>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
