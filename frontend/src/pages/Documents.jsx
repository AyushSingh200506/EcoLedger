import React, { useEffect, useState } from 'react';
import { FileText, CheckCircle2, Clock, AlertTriangle } from 'lucide-react';
import api from '../services/api';

export default function Documents() {
  const [docs, setDocs] = useState([]);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const { data } = await api.get('/documents');
      setDocs(data);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Uploaded Documents & OCR Audit</h1>
        <p className="text-sm text-slate-500">
          Review uploaded utility bills, fuel invoices, and supplier purchase records with extraction confidence and duplicate checks.
        </p>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500 uppercase border-b border-slate-200">
              <tr>
                <th className="px-4 py-3">File Name</th>
                <th className="px-4 py-3">Document Type</th>
                <th className="px-4 py-3">Extracted Summary</th>
                <th className="px-4 py-3">Processing</th>
                <th className="px-4 py-3">Verification</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-xs text-slate-400">
                    Loading documents...
                  </td>
                </tr>
              ) : docs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-xs text-slate-400">
                    No documents uploaded yet. Upload an invoice from Activity Records → Upload Bill / Invoice.
                  </td>
                </tr>
              ) : (
                docs.map((d) => (
                  <tr key={d._id} className="hover:bg-slate-50">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2 font-medium text-slate-900">
                        <FileText className="w-4 h-4 text-slate-400 shrink-0" />
                        <span>{d.file?.originalName}</span>
                      </div>
                      {d.isDuplicate && (
                        <span className="inline-flex items-center gap-1 mt-1 text-[11px] text-amber-700 font-medium">
                          <AlertTriangle className="w-3 h-3" /> Duplicate file hash
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 capitalize text-xs text-slate-700">
                      {(d.documentType || 'other').replace(/_/g, ' ')}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-700">
                      {d.extractedData ? (
                        <div>
                          <span className="font-semibold">
                            {d.extractedData.quantity ?? '—'} {d.extractedData.unit}
                          </span>{' '}
                          · ₹{(d.extractedData.amount || 0).toLocaleString()}
                          <div className="text-[11px] text-slate-400">
                            Confidence: {Math.round((d.extractedData.confidence || 0) * 100)}% ({d.extractedData.extractionMethod})
                          </div>
                        </div>
                      ) : (
                        <span className="text-slate-400">Not extracted</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs capitalize">
                      {d.processingStatus}
                      {d.errorMessage && (
                        <div className="text-[11px] text-red-700 normal-case mt-0.5">{d.errorMessage}</div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {d.verificationStatus === 'verified' ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-800">
                          <CheckCircle2 className="w-3 h-3" /> Confirmed
                        </span>
                      ) : d.verificationStatus === 'rejected' ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-800">
                          <AlertTriangle className="w-3 h-3" /> Rejected
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800">
                          <Clock className="w-3 h-3" /> Pending Review
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
