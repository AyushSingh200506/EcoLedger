import React, { useEffect, useState } from 'react';
import { Calendar, FileDown, Link2, PlusCircle, Trash2 } from 'lucide-react';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { EmissionFactorVerificationBox } from '../components/EmissionFactorVerificationBox';
import { TransparencyDisclosuresBox } from '../components/TransparencyDisclosuresBox';
import { geographicProxyLabels } from '../utils/factorLabels';
import { isPdfBlob } from '../utils/pdfDownload';
import { formatShareExpiry } from '../utils/shareExpiry';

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
  const [previewError, setPreviewError] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [requests] = useState(() => ({ preview: 0, period, mounted: true }));
  requests.period = period;
  const [reports, setReports] = useState([]);
  const [sharesByReport, setSharesByReport] = useState({});
  const [createdLinks, setCreatedLinks] = useState({});
  const [shareNotice, setShareNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [downloadingId, setDownloadingId] = useState(null);
  const [regeneratedMsg, setRegeneratedMsg] = useState('');
  const [reportsError, setReportsError] = useState('');
  const [downloadError, setDownloadError] = useState(null);

  useEffect(() => {
    setPeriod(selectedPeriod);
  }, [selectedPeriod]);

  const loadReports = async () => {
    setReportsError('');
    try {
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
    } catch {
      setReportsError('Passport list unavailable. Please retry.');
    }
  };

  const loadPreview = async (targetPeriod, isActive = () => true) => {
    if (!isActive()) return;
    const requestId = ++requests.preview;
    const current = () => isActive() && requests.mounted && requests.period === targetPeriod && requests.preview === requestId;
    setPreviewError(false);
    setPreviewLoading(true);
    setPreview(null);
    try {
      const { data } = await api.get(`/reports/preview?period=${targetPeriod}`);
      if (current()) setPreview(data);
    } catch {
      if (current()) {
        setPreview(null);
        setPreviewError(true);
      }
    } finally {
      if (current()) setPreviewLoading(false);
    }
  };

  useEffect(() => {
    requests.mounted = true;
    loadReports();
    return () => { requests.mounted = false; requests.preview++; };
  }, []);

  useEffect(() => {
    let active = true;
    setPreview(null);
    if (period) {
      loadPreview(period, () => active);
    }
    return () => { active = false; };
  }, [period]);

  const handlePeriodChange = (val) => {
    setPeriod(val);
    setSelectedPeriod(val);
  };

  const handleGenerate = async () => {
    const targetPeriod = period;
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
      if (requests.period === targetPeriod && requests.mounted) {
        await loadPreview(targetPeriod);
        setRegeneratedMsg('Passport regenerated');
      }
    } catch (err) {
      if (requests.mounted) {
        setRegeneratedMsg(err?.response?.data?.isDemoReadOnly ? err.response.data.error : 'Passport generation failed. Please retry.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async (report) => {
    if (!report?._id || downloadingId === report._id) return;
    setDownloadError(null);
    setDownloadingId(report._id);
    let url;
    let a;
    try {
      const res = await api.get(`/reports/${report._id}/download`, { responseType: 'blob' });
      const contentType = String(res?.headers?.['content-type'] || '').toLowerCase();
      const nonPdfMime =
        contentType &&
        (contentType.includes('application/json') || contentType.includes('text/html'));
      if (res?.status != null && (res.status < 200 || res.status >= 300)) {
        const err = new Error(`PDF download failed with HTTP ${res.status}. Please retry.`);
        err.isHttpFailure = true;
        throw err;
      }
      if (nonPdfMime || !(await isPdfBlob(res?.data))) {
        const err = new Error('Downloaded response was not a valid PDF file. Please retry.');
        err.isInvalidPdf = true;
        throw err;
      }
      url = window.URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
      a = document.createElement('a');
      a.href = url;
      a.download = `Supplier-Carbon-Passport-${report.reportingPeriod}.pdf`;
      document.body.appendChild(a);
      a.click();
    } catch (err) {
      let message = 'PDF download failed or returned an invalid file. Please retry.';
      if (err?.isInvalidPdf || err?.isHttpFailure) {
        message = err.message;
      } else if (err?.response) {
        let detail = '';
        if (err.response.data && typeof err.response.data.text === 'function') {
          try {
            const parsed = JSON.parse(await err.response.data.text());
            if (typeof parsed?.error === 'string') detail = parsed.error;
          } catch {
            // Ignore non-JSON error blob bodies
          }
        } else if (typeof err.response.data?.error === 'string') {
          detail = err.response.data.error;
        }
        message = detail
          ? `PDF download failed (${detail}). Please retry.`
          : `PDF download failed (HTTP ${err.response.status}). Please retry.`;
      } else {
        message = 'Network error while downloading PDF. Check your connection and retry.';
      }
      setDownloadError({ report, message });
    } finally {
      setDownloadingId(null);
      a?.remove();
      if (url) window.URL.revokeObjectURL(url);
    }
  };

  const handleShare = async (reportId) => {
    try {
      const { data } = await api.post(`/reports/${reportId}/share`);
      if (typeof data?.sharePath !== 'string' || !/^\/passport\/[a-f0-9]{48}$/i.test(data.sharePath)) {
        setShareNotice({ reportId, message: 'The link was created, but its URL was unavailable. Create a new link to retry.' });
        return;
      }
      const link = {
        id: data.id || null,
        sharePath: data.sharePath,
        createdAt: data.createdAt || null,
        expiresAt: data.expiresAt,
        token: data.token,
      };
      setCreatedLinks(prev => ({
        ...prev, [reportId]: [link, ...(prev[reportId] || []).filter(item => item.sharePath !== link.sharePath)],
      }));
      setShareNotice({ reportId, message: 'Share link created successfully.' });
      await loadReports().catch(() => {});
    } catch (err) {
      setShareNotice({
        reportId,
        message: err?.response?.data?.isDemoReadOnly
          ? err.response.data.error
          : 'Could not create the share link. Please retry.',
      });
    }
  };

  const handleCopyLink = async (reportId, sharePath) => {
    try {
      await navigator.clipboard.writeText(new URL(sharePath, window.location.origin).href);
      setShareNotice({ reportId, message: 'Link copied to clipboard.' });
    } catch {
      setShareNotice({ reportId, message: 'Copy unavailable. Select the displayed URL to copy it.' });
    }
  };

  const handleRevoke = async (reportId, token) => {
    await api.delete(`/reports/${reportId}/share/${token}`);
    setCreatedLinks(prev => ({
      ...prev, [reportId]: (prev[reportId] || []).filter(item => item.token !== token),
    }));
    await loadReports();
  };

  return (
    <div className="space-y-6">
      {downloadError && (
        <div role="alert" className="rounded-lg bg-red-50 border border-red-200 p-3 text-sm text-red-700 flex flex-wrap items-center justify-between gap-2">
          <span>{downloadError.message}</span>
          <button
            type="button"
            onClick={() => handleDownload(downloadError.report)}
            disabled={downloadingId === downloadError.report?._id}
            className="underline font-semibold disabled:opacity-50"
          >
            Retry Download
          </button>
        </div>
      )}
      {reportsError && (
        <div role="alert" className="rounded-lg bg-amber-50 border border-amber-200 p-3 text-sm text-amber-900 flex flex-wrap items-center justify-between gap-2">
          <span>{reportsError}</span>
          <button type="button" onClick={loadReports} className="underline font-semibold">
            Retry
          </button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Supplier Carbon Passport</h1>
          <p className="text-sm text-slate-500">
            Generate self-reported PDF carbon passports with factor sources, data quality, and decarbonization ranges.
          </p>
        </div>

        <div className="flex flex-col items-start sm:flex-row sm:flex-wrap sm:items-center gap-3">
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
      {previewLoading && <div role="status">Loading passport preview...</div>}
      {!previewLoading && !previewError && !preview && <div>No preview available for this period.</div>}
      {previewError && <div role="alert" className="text-sm text-amber-800">
        Preview unavailable. <button type="button" onClick={() => loadPreview(period)}>Retry</button>
      </div>}
      {preview && (
        <div className="min-w-0 bg-white rounded-xl border border-slate-200 p-3 sm:p-5 shadow-sm space-y-4">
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

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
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
            <div className="text-xs text-slate-600 space-y-1">
              <div className="font-semibold text-slate-800">
                Decarbonization ideas (unverified - estimates, not commitments)
              </div>
              <ul className="list-disc pl-5 space-y-0.5">
                {preview.roadmap.items.map((r, idx) => (
                  <li key={r.id || idx}>{r.title}</li>
                ))}
              </ul>
              {preview.roadmap.disclaimer && (
                <div className="text-[11px] text-slate-500 italic">{preview.roadmap.disclaimer}</div>
              )}
            </div>
          )}

          {(preview.ukSecondaryFactors?.length > 0 || preview.geographicProxyFactors?.length > 0) && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
              <strong>Geographic Proxy Factors:</strong>{' '}
              {geographicProxyLabels(preview.geographicProxyFactors, preview.ukSecondaryFactors, preview.reportingRegion).join(' · ')}
            </div>
          )}

          <EmissionFactorVerificationBox
            factorSnapshots={preview.factorSnapshots}
            hasUnverifiedFactors={preview.hasUnverifiedFactors}
          />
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
            const recentLinks = createdLinks[r._id] || [];
            const shares = (sharesByReport[r._id] || []).filter(
              (s) =>
                !recentLinks.some(
                  (link) =>
                    !s.revokedAt &&
                    ((link.id && s._id && String(link.id) === String(s._id)) ||
                      link.expiresAt === s.expiresAt)
                )
            );
            return (
              <div key={r._id} className="min-w-0 bg-white rounded-xl border border-slate-200 p-3 sm:p-5 shadow-sm space-y-3">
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
                      disabled={downloadingId === r._id}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-lg disabled:opacity-50"
                    >
                      <FileDown className="w-4 h-4" /> {downloadingId === r._id ? 'Downloading...' : 'Download PDF'}
                    </button>
                  </div>
                </div>

                {shareNotice?.reportId === r._id && (
                  <p role="status" className="text-xs font-medium text-emerald-700">{shareNotice.message}</p>
                )}
                {(shares.length > 0 || recentLinks.length > 0) && (
                  <div className="bg-emerald-50/70 border border-emerald-200 rounded-lg p-3 space-y-1.5 text-xs">
                    <div className="font-semibold text-emerald-900">Buyer Share Links (Token-Protected)</div>
                    {recentLinks.map(link => {
                      const url = new URL(link.sharePath, window.location.origin).href;
                      return (
                        <div key={link.sharePath} className="space-y-1.5">
                          <div className="font-mono text-emerald-800 break-all">{url}</div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-slate-500">Expires {formatShareExpiry(link.expiresAt)}</span>
                            <button type="button" onClick={() => handleCopyLink(r._id, link.sharePath)}
                              className="text-emerald-800 font-medium underline">Copy Link</button>
                            <a href={url} target="_blank" rel="noreferrer"
                              className="text-emerald-800 font-medium underline">Open Link</a>
                            {link.token && (
                              <button type="button" onClick={() => handleRevoke(r._id, link.token)}
                                className="text-red-700 font-medium">Revoke</button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {shares.map((s) => {
                      const isRevoked = Boolean(s.revokedAt);
                      const isExpired = new Date(s.expiresAt) < new Date();
                      const shareKey = s._id || s.token;
                      return (
                        <div key={shareKey} className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            {s.token ? (
                              <a
                                href={`/passport/${s.token}`}
                                target="_blank"
                                rel="noreferrer"
                                className={`underline font-mono ${isRevoked || isExpired ? 'line-through text-slate-400' : 'text-emerald-800'}`}
                              >
                                /passport/{s.token}
                              </a>
                            ) : (
                              <span className={`font-mono ${isRevoked || isExpired ? 'line-through text-slate-400' : 'text-emerald-800'}`}>
                                Share link ({String(shareKey).slice(-6)})
                              </span>
                            )}{' '}
                            <span className="text-slate-500">
                              (expires {formatShareExpiry(s.expiresAt)}
                              {isRevoked ? ' · Revoked' : isExpired ? ' · Expired' : ''})
                            </span>
                          </div>
                          {!isRevoked && !isExpired && (
                            <button
                              onClick={() => handleRevoke(r._id, shareKey)}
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

                <TransparencyDisclosuresBox
                  disclosures={r.disclosures}
                  factorSnapshots={r.passportData?.factorSnapshots}
                  className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-3"
                />
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
