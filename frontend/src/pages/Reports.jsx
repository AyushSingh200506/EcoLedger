import React, { useEffect, useState } from 'react';
import { Calendar, FileDown, Link2, PlusCircle, ShieldCheck, Trash2 } from 'lucide-react';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';

function formatPassportDate(report) {
  const raw = report?.generatedAt || report?.createdAt;
  if (!raw) return 'Date not recorded';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return 'Date not recorded';
  return dt.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export default function Reports() {
  const { selectedPeriod, setSelectedPeriod } = useAuth();
  const [period, setPeriod] = useState(selectedPeriod);
  const [preview, setPreview] = useState(null);
  const [reports, setReports] = useState([]);
  const [sharesByReport, setSharesByReport] = useState({});
  const [busy, setBusy] = useState(false);
  const [regeneratedMsg, setRegeneratedMsg] = useState('');

  useEffect(() => {
    setPeriod(selectedPeriod);
  }, [selectedPeriod]);

  const loadReports = async () => {
    const { data } = await api.get('/reports');
    setReports(data);
    const shareEntries = await Promise.all(
      data.map(async (r) => {
        try {
          const sRes = await api.get(`/reports/${r._id}/shares`);
          return [r._id, sRes.data];
        } catch {
          return [r._id, []];
        }
      })
    );
    setSharesByReport(Object.fromEntries(shareEntries));
  };

  const loadPreview = async (targetPeriod) => {
    try {
      const { data } = await api.get(`/reports/preview?period=${targetPeriod}`);
      setPreview(data);
    } catch {
      setPreview(null);
    }
  };

  useEffect(() => {
    loadReports();
  }, []);

  useEffect(() => {
    if (period) {
      loadPreview(period);
    }
  }, [period]);

  const handlePeriodChange = (val) => {
    setPeriod(val);
    setSelectedPeriod(val);
  };

  const handleGenerate = async () => {
    setBusy(true);
    setRegeneratedMsg('');
    try {
      const { data: generated } = await api.post('/reports/generate', { period });
      if (generated) {
        setReports((prev) => [
          generated,
          ...prev.filter((item) => item.reportingPeriod !== generated.reportingPeriod && item._id !== generated._id),
        ]);
      }
      await loadReports();
      await loadPreview(period);
      setRegeneratedMsg('Passport regenerated');
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async (report) => {
    const res = await api.get(`/reports/${report._id}/download`, { responseType: 'blob' });
    const url = window.URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `Supplier-Carbon-Passport-${report.reportingPeriod}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  };

  const handleShare = async (reportId) => {
    await api.post(`/reports/${reportId}/share`);
    await loadReports();
  };

  const handleRevoke = async (reportId, token) => {
    await api.delete(`/reports/${reportId}/share/${token}`);
    await loadReports();
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Supplier Carbon Passport</h1>
          <p className="text-sm text-slate-500">
            Generate self-reported PDF carbon passports with factor sources, data quality, and decarbonization ranges.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs font-medium text-slate-700 bg-white px-3 py-2 rounded-lg border border-slate-300">
            <Calendar className="w-4 h-4 text-emerald-600" />
            <span>Period:</span>
            <input
              type="month"
              value={period}
              onChange={(e) => handlePeriodChange(e.target.value)}
              className="bg-transparent font-semibold text-slate-900 focus:outline-none"
            />
          </label>
          <button
            onClick={handleGenerate}
            disabled={busy}
            className="inline-flex items-center gap-2 px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-lg shadow-sm disabled:opacity-50"
          >
            <PlusCircle className="w-4 h-4" />
            {busy ? 'Generating PDF...' : `Generate Passport (${period})`}
          </button>
          {regeneratedMsg && (
            <span className="text-xs font-medium text-emerald-700">{regeneratedMsg}</span>
          )}
        </div>
      </div>

      {/* Live Preview of Selected Period Figures */}
      {preview && (
        <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-emerald-700">
                Passport Preview ({preview.reportingPeriod})
              </div>
              <h2 className="font-bold text-slate-900 text-base">{preview.organizationName} — {preview.title}</h2>
            </div>
            <span className="px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 border border-amber-300 text-xs font-semibold">
              {preview.notice}
            </span>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
              <div className="text-slate-500">Total GHG Emissions</div>
              <div className="text-lg font-bold text-slate-900">
                {(preview.summary?.total || 0).toLocaleString()} kg CO₂e
              </div>
              <div className="text-slate-500">
                Excludes {preview.dataQuality?.rejectedCount || 0} rejected, {preview.dataQuality?.incompleteCount || 0} incomplete
              </div>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
              <div className="text-slate-500">Scope 1 / 2 / 3</div>
              <div className="font-semibold text-slate-900 mt-1">
                S1: {(preview.summary?.scope1 || 0).toLocaleString()} kg
              </div>
              <div className="text-slate-600">
                S2: {(preview.summary?.scope2 || 0).toLocaleString()} kg · S3: {(preview.summary?.scope3 || 0).toLocaleString()} kg
              </div>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
              <div className="text-slate-500">Carbon Intensity</div>
              <div className="text-base font-bold text-slate-900 mt-0.5">
                {preview.summary?.carbonIntensity !== null && preview.summary?.carbonIntensity !== undefined
                  ? `${preview.summary.carbonIntensity} kg CO₂e per ${preview.summary.singularUnit}`
                  : '—'}
              </div>
              <div className="text-slate-500">{preview.summary?.intensityBasis}</div>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
              <div className="text-slate-500">Data Quality</div>
              <div className="text-slate-700 mt-0.5">
                Invoices: {preview.dataQuality?.confirmedInvoiceCount || 0} ({preview.dataQuality?.confirmedInvoiceSharePct || 0}%)
              </div>
              <div className="text-slate-600">
                Manual: {preview.dataQuality?.manualEntryCount || 0} ({preview.dataQuality?.manualEntrySharePct || 0}%) · Est: {preview.dataQuality?.estimatedCount || 0}
              </div>
            </div>
          </div>

          {preview.roadmap?.items?.length > 0 && (
            <div className="text-xs text-slate-600">
              <strong>Roadmap ({preview.roadmap.assumptionsStatus}):</strong>{' '}
              {preview.roadmap.items.map((r) => r.title).join('; ')} — <em>{preview.roadmap.disclaimer}</em>
            </div>
          )}

          {(preview.hasUnverifiedFactors || preview.factorSnapshots?.length > 0) && (
            <div
              className={`rounded-lg p-3 border text-xs space-y-1.5 ${
                preview.hasUnverifiedFactors
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-slate-50 border-slate-200 text-slate-700'
              }`}
            >
              <div className="font-semibold">
                Emission Factor Verification Status{' '}
                {preview.hasUnverifiedFactors
                  ? '— Contains unverified (Unverified - source pending) factors'
                  : '— All applied factors source checked'}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(preview.factorSnapshots || []).map((s, idx) => (
                  <span
                    key={`${s.code}-${idx}`}
                    className={`px-2 py-0.5 rounded border text-[11px] ${
                      s.unverified || s.verificationStatus === 'TODO_VERIFY'
                        ? 'bg-amber-100 text-amber-900 border-amber-300 font-semibold'
                        : 'bg-white text-slate-700 border-slate-300'
                    }`}
                  >
                    {s.code} ({s.region || 'Global'}): {s.unverified ? 'Unverified - source pending' : 'Source checked'}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Generated PDF Passports List */}
      <div className="space-y-4">
        {reports.length === 0 ? (
          <div className="bg-white rounded-xl border border-slate-200 p-10 text-center text-sm text-slate-500">
            No passports generated yet. Click <strong>Generate Passport</strong> above to export a PDF for your corporate buyers.
          </div>
        ) : (
          reports.map((r) => {
            const shares = sharesByReport[r._id] || [];
            return (
              <div key={r._id} className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="font-bold text-slate-900 text-base">{r.title}</h2>
                    <p className="text-xs text-slate-500">
                      ID: <code>{r._id}</code> · Generated {formatPassportDate(r)} · Total:{' '}
                      <strong>{r.totalEmissions.toLocaleString()} kg CO₂e</strong> (S1: {r.scope1Emissions.toLocaleString()} · S2:{' '}
                      {r.scope2Emissions.toLocaleString()} · S3: {r.scope3Emissions.toLocaleString()})
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      onClick={() => handleShare(r._id)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-semibold rounded-lg"
                    >
                      <Link2 className="w-3.5 h-3.5" /> Create 30-day Share Link
                    </button>
                    <button
                      onClick={() => handleDownload(r)}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-lg"
                    >
                      <FileDown className="w-4 h-4" /> Download PDF
                    </button>
                  </div>
                </div>

                {shares.length > 0 && (
                  <div className="bg-emerald-50/70 border border-emerald-200 rounded-lg p-3 space-y-1.5 text-xs">
                    <div className="font-semibold text-emerald-900">Buyer Share Links (Token-Protected)</div>
                    {shares.map((s) => {
                      const isRevoked = Boolean(s.revokedAt);
                      const isExpired = new Date(s.expiresAt) < new Date();
                      return (
                        <div key={s.token} className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <a
                              href={`/passport/${s.token}`}
                              target="_blank"
                              rel="noreferrer"
                              className={`underline font-mono ${isRevoked || isExpired ? 'line-through text-slate-400' : 'text-emerald-800'}`}
                            >
                              /passport/{s.token}
                            </a>{' '}
                            <span className="text-slate-500">
                              (expires {new Date(s.expiresAt).toLocaleDateString()}
                              {isRevoked ? ' · Revoked' : isExpired ? ' · Expired' : ''})
                            </span>
                          </div>
                          {!isRevoked && !isExpired && (
                            <button
                              onClick={() => handleRevoke(r._id, s.token)}
                              className="inline-flex items-center gap-1 text-red-700 hover:text-red-900 font-medium"
                            >
                              <Trash2 className="w-3.5 h-3.5" /> Revoke
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {r.disclosures?.length > 0 && (
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-1">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1">
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" /> Transparency Disclosures
                    </div>
                    {r.disclosures.map((d, i) => (
                      <p key={i} className="text-xs text-slate-600">
                        • {d}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
