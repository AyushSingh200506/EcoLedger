import React, { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Leaf, ShieldAlert } from 'lucide-react';
import api from '../services/api';
import { EmissionFactorVerificationBox } from '../components/EmissionFactorVerificationBox';
import { TransparencyDisclosuresBox } from '../components/TransparencyDisclosuresBox';
import { geographicProxyLabels, pendingFactorNames } from '../utils/factorLabels';
import { formatShareExpiry } from '../utils/shareExpiry';

export default function Passport() {
  const { token } = useParams();
  const [passport, setPassport] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    api
      .get(`/passport/${token}`)
      .then((res) => {
        if (!active) return;
        setPassport(res.data);
      })
      .catch((err) => {
        if (!active) return;
        setError(err.response?.data?.error || 'This Supplier Carbon Passport link is invalid, expired, or revoked.');
      })
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [token]);

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        Loading Supplier Carbon Passport...
      </div>
    );
  }

  if (error || !passport) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white rounded-xl border border-slate-200 p-6 text-center space-y-3 shadow-sm">
          <ShieldAlert className="w-8 h-8 text-amber-600 mx-auto" />
          <h1 className="text-lg font-bold text-slate-900">Passport Unavailable</h1>
          <p className="text-sm text-slate-600">{error}</p>
        </div>
      </div>
    );
  }

  const { summary, dataQuality, activityRows, evidenceDocuments, ukSecondaryFactors, roadmap, disclosures } = passport;
  const pendingNames = pendingFactorNames(passport.factorSnapshots);
  const proxyLabels = geographicProxyLabels(
    passport.geographicProxyFactors, ukSecondaryFactors, passport.reportingRegion
  );

  return (
    <div className="min-h-screen bg-slate-50 py-4 px-3 sm:py-8 sm:px-4">
      <div className="max-w-5xl mx-auto space-y-6">
        {/* Header */}
        <div className="bg-white rounded-xl border border-slate-200 p-3 sm:p-6 shadow-sm space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-lg bg-emerald-600 flex items-center justify-center text-white">
                <Leaf className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-xl font-bold text-slate-900">{passport.title || 'Supplier Carbon Passport'}</h1>
                <p className="text-xs text-slate-500 break-words">
                  {passport.organizationName} · Period: <strong>{passport.reportingPeriod}</strong> · Report ID:{' '}
                  <code>{passport.reportId}</code>
                </p>
              </div>
            </div>
            <span className="px-3 py-1 rounded-full bg-amber-100 text-amber-900 border border-amber-300 text-xs font-semibold">
              {passport.notice || 'Self-reported estimate. Not third-party verified.'}
            </span>
          </div>

          <div className="text-xs text-slate-600 flex flex-wrap gap-4 pt-2 border-t border-slate-100">
            <span>Industry: {passport.industry} ({passport.companySize})</span>
            {passport.location && <span>Location: {passport.location}</span>}
            <span>Generated: {passport.generatedDate}</span>
            {passport.expiresAt && <span>Link expires: {formatShareExpiry(passport.expiresAt)}</span>}
          </div>
        </div>

        {/* Unverified / Geographic Proxy Factor Notices */}
        {(passport.hasUnverifiedFactors || ukSecondaryFactors?.length > 0 || passport.geographicProxyFactors?.length > 0) && (
          <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl px-4 py-3 text-xs space-y-1">
            {passport.hasUnverifiedFactors && (
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0" />
                <span>
                  <strong>Unverified Factors Applied:</strong> One or more activities in this period use{' '}
                  <code>Unverified factor - source pending</code> emission factors and are flagged in the ledger below.
                  {pendingNames.length > 0 && <> Source pending: {pendingNames.join(', ')}.</>}
                </span>
              </div>
            )}
            {proxyLabels.length > 0 && (
              <div className="text-amber-800 pl-6">
                <strong>Geographic Proxy Factors:</strong>{' '}
                {proxyLabels.join(' · ')}
              </div>
            )}
          </div>
        )}

        {/* Summary KPIs */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
            <div className="text-xs text-slate-500">Total GHG Emissions</div>
            <div className="text-2xl font-bold text-slate-900 mt-1">
              {(summary?.total || 0).toLocaleString()} <span className="text-xs font-normal">kg CO₂e</span>
            </div>
            <div className="text-xs text-slate-500 mt-0.5">
              Excludes {dataQuality?.rejectedCount || 0} rejected & {dataQuality?.incompleteCount || 0} incomplete
            </div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
            <div className="text-xs text-slate-500">Scope Breakdown</div>
            <div className="text-sm font-semibold text-slate-900 mt-1">
              S1: {(summary?.scope1 || 0).toLocaleString()} kg · S2: {(summary?.scope2 || 0).toLocaleString()} kg
            </div>
            <div className="text-xs text-slate-600 mt-0.5">
              S3 (Materials): {(summary?.scope3 || 0).toLocaleString()} kg
            </div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
            <div className="text-xs text-slate-500">Carbon Intensity</div>
            <div className="text-xl font-bold text-slate-900 mt-1">
              {summary?.carbonIntensity !== null && summary?.carbonIntensity !== undefined
                ? `${summary.carbonIntensity} kg CO₂e per ${summary.singularUnit || 'unit'}`
                : '—'}
            </div>
            <div className="text-xs text-slate-500 mt-0.5">{summary?.intensityBasis}</div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
            <div className="text-xs text-slate-500">Data Quality</div>
            <div className="text-xs text-slate-700 mt-1 space-y-0.5">
              <div>Invoices: {dataQuality?.confirmedInvoiceCount || 0} ({dataQuality?.confirmedInvoiceSharePct || 0}%)</div>
              <div>Manual: {dataQuality?.manualEntryCount || 0} ({dataQuality?.manualEntrySharePct || 0}%)</div>
              <div>Estimated: {dataQuality?.estimatedCount || 0} ({dataQuality?.estimatedSharePct || 0}%)</div>
            </div>
          </div>
        </div>

        <EmissionFactorVerificationBox
          factorSnapshots={passport.factorSnapshots}
          hasUnverifiedFactors={passport.hasUnverifiedFactors}
        />

        {/* Activity Table */}
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="p-4 border-b border-slate-200">
            <h2 className="text-sm font-semibold text-slate-900">Activity & Emission Factor Ledger</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-xs">
              <thead className="bg-slate-50 text-slate-500 uppercase border-b border-slate-200">
                <tr>
                  <th className="px-4 py-2.5">Period</th>
                  <th className="px-4 py-2.5">Category</th>
                  <th className="px-4 py-2.5">Qty & Unit</th>
                  <th className="px-4 py-2.5">Factor</th>
                  <th className="px-4 py-2.5">Source & Version</th>
                  <th className="px-4 py-2.5 text-right">CO₂e (kg)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(activityRows || []).map((r, i) => (
                  <tr key={i}>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <div>{r.periodLabel || r.date}</div>
                      {r.dateNote && (
                        <div className={`text-[11px] ${r.dateMismatch ? 'text-amber-700' : 'text-slate-500'}`}>
                          {r.dateNote}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5">{r.category}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap">{r.quantity} {r.unit}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      {r.status === 'calculated' ? `${r.factorValue} ${r.factorUnit}` : r.status}
                    </td>
                    <td className="px-4 py-2.5">
                      {r.status === 'calculated' ? (
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          <span>
                            {r.factorSourceName} (v{r.factorVersion}
                            {r.geographicProxy
                              ? r.factorRegion === 'UK'
                                ? ' · UK secondary factor'
                                : ` · ${r.factorRegion} proxy factor`
                              : ''}
                            )
                            {r.markedIllustrative ? ' *' : ''}
                          </span>
                          {(r.unverifiedFactor || r.sourceStatus === 'TODO_VERIFY') && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold">
                              Unverified - source pending
                            </span>
                          )}
                        </span>
                      ) : (
                        r.errorMessage || 'Excluded'
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right font-semibold whitespace-nowrap">
                      {r.status === 'calculated' ? `${Number(r.emissionsKg).toLocaleString()}${r.markedIllustrative ? ' *' : ''}` : 'Excluded'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {passport.hasIllustrativeFactor && (
            <div className="px-4 py-2 bg-amber-50 border-t border-amber-200 text-[11px] text-amber-800">
              * Indicates a factor marked Unverified factor - source pending, an estimated secondary factor, or a factor year mismatch fallback.
            </div>
          )}
        </div>

        {/* Supporting Evidence */}
        {evidenceDocuments?.some((ev) => ev.sourceType === 'document' || ev.invoiceNumber) && (
          <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-2">
            <h2 className="text-sm font-semibold text-slate-900">Supporting Evidence & Invoices</h2>
            <ul className="space-y-1 text-xs text-slate-600">
              {evidenceDocuments
                .filter((ev) => ev.sourceType === 'document' || ev.invoiceNumber)
                .map((ev, idx) => (
                  <li key={`${ev.activityId}-${idx}`}>
                    • <strong>{ev.originalName || ev.category}</strong>
                    {ev.invoiceNumber ? ` · Invoice #${ev.invoiceNumber}` : ''}
                    {ev.supplierName ? ` · ${ev.supplierName}` : ''} ({ev.verificationLabel || (ev.verificationStatus === 'verified' ? 'confirmed by user' : ev.verificationStatus)})
                  </li>
                ))}
            </ul>
          </div>
        )}

        {/* Roadmap */}
        {roadmap?.items?.length > 0 && (
          <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Decarbonization ideas (unverified - estimates, not commitments)
              </h2>
              <p className="text-xs text-slate-500">
                Period: {passport.reportingPeriod} · Assumptions Status: <strong>{roadmap.assumptionsStatus}</strong> · Projected unless marked implemented · {passport.roadmap.disclaimer}
              </p>
            </div>
            <ul className="list-disc pl-5 space-y-1.5 text-xs text-slate-700">
              {roadmap.items.map((rec) => (
                <li key={rec.id} className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-slate-900">{rec.title}</span>
                    <span className="px-2 py-0.5 rounded bg-slate-50 border border-slate-300 text-[10px] font-semibold uppercase text-slate-700">
                      {String(rec.status || 'suggested').replace('_', ' ')}
                    </span>
                  </div>
                  <div className="text-slate-600">
                    CAPEX: ₹{rec.estimatedInvestment.toLocaleString()} · Savings: ₹{rec.annualCostSavings.toLocaleString()}/yr ·
                    CO₂ Cut: {rec.annualEmissionReduction.toLocaleString()} kg/yr · Payback: {rec.paybackMonths == null ? 'never' : `${rec.paybackMonths} mo`}
                    {rec.ranges?.paybackMonths && (
                      <span className="text-slate-500">
                        {' '}({rec.ranges.paybackMonths.p10} to {rec.ranges.paybackMonths.p90} mo P10–P90)
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Disclosures */}
        <TransparencyDisclosuresBox
          disclosures={disclosures}
          factorSnapshots={passport.factorSnapshots}
        />
      </div>
    </div>
  );
}
