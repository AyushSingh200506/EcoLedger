import React, { useEffect, useState } from 'react';
import { FileDown, PlusCircle, ShieldCheck } from 'lucide-react';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';

export default function Reports() {
  const { selectedPeriod } = useAuth();
  const [reports, setReports] = useState([]);
  const [busy, setBusy] = useState(false);

  const loadReports = async () => {
    const { data } = await api.get('/reports');
    setReports(data);
  };

  useEffect(() => {
    loadReports();
  }, []);

  const handleGenerate = async () => {
    setBusy(true);
    try {
      await api.post('/reports/generate', { period: selectedPeriod });
      await loadReports();
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async (report) => {
    const res = await api.get(`/reports/${report._id}/download`, { responseType: 'blob' });
    const url = window.URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `EcoLedger-Report-${report.reportingPeriod}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Supplier Sustainability Reports</h1>
          <p className="text-sm text-slate-500">
            Generate buyer-ready PDF carbon footprint disclosures with methodology, factor snapshots, and reduction roadmaps.
          </p>
        </div>
        <button
          onClick={handleGenerate}
          disabled={busy}
          className="inline-flex items-center gap-2 px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-lg shadow-sm disabled:opacity-50"
        >
          <PlusCircle className="w-4 h-4" />
          {busy ? 'Generating PDF...' : `Generate Report (${selectedPeriod})`}
        </button>
      </div>

      <div className="space-y-4">
        {reports.length === 0 ? (
          <div className="bg-white rounded-xl border border-slate-200 p-10 text-center text-sm text-slate-500">
            No reports generated yet. Click <strong>Generate Report</strong> above to export a PDF for your corporate buyers.
          </div>
        ) : (
          reports.map((r) => (
            <div key={r._id} className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-bold text-slate-900 text-base">{r.title}</h2>
                  <p className="text-xs text-slate-500">
                    Generated {new Date(r.generatedAt).toLocaleString()} · Total:{' '}
                    <strong>{r.totalEmissions.toLocaleString()} kg CO₂e</strong> (S1: {r.scope1Emissions.toLocaleString()} · S2:{' '}
                    {r.scope2Emissions.toLocaleString()} · S3: {r.scope3Emissions.toLocaleString()})
                  </p>
                </div>
                <button
                  onClick={() => handleDownload(r)}
                  className="inline-flex items-center gap-2 px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-lg"
                >
                  <FileDown className="w-4 h-4" /> Download PDF
                </button>
              </div>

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
          ))
        )}
      </div>
    </div>
  );
}
