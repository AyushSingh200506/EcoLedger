import React, { useEffect, useState } from 'react';
import {
  Plus,
  Upload,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Trash2,
  Sparkles,
  FileCheck,
} from 'lucide-react';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { ScopeBadge } from '../components/ScopeBadge';
import { usePageResources } from '../hooks/usePageResources';

const ACTIVITY_PRESETS = {
  electricity: {
    label: 'Electricity (Grid Power · Scope 2)',
    subTypes: [{ value: 'grid', label: 'Grid Electricity', units: ['kWh', 'MWh'] }],
    units: ['kWh', 'MWh'],
  },
  fuel: {
    label: 'Fuel Combustion (Generator / Vehicles · Scope 1)',
    subTypes: [
      { value: 'diesel', label: 'Diesel (DG Set)', units: ['litre'] },
      { value: 'petrol', label: 'Petrol (Vehicles)', units: ['litre'] },
      { value: 'lpg', label: 'LPG (Furnace / Heating)', units: ['kg', 'g', 'tonne'] },
      { value: 'natural_gas', label: 'Natural Gas (Boiler)', units: ['m3'] },
    ],
    units: ['litre', 'kg', 'g', 'tonne', 'm3'],
  },
  purchased_material: {
    label: 'Purchased Raw Materials (Scope 3)',
    subTypes: [
      { value: 'steel', label: 'Steel (Global Avg)', units: ['kg', 'g', 'tonne'] },
      { value: 'recycled_steel', label: 'Recycled Steel (EAF)', units: ['kg', 'g', 'tonne'] },
      { value: 'plastic', label: 'Industrial Plastic (PP/HDPE)', units: ['kg', 'g', 'tonne'] },
      { value: 'packaging', label: 'Cardboard & Packaging', units: ['kg', 'g', 'tonne'] },
      { value: 'aluminum', label: 'Aluminum (Blended Avg)', units: ['kg', 'g', 'tonne'] },
      { value: 'copper', label: 'Copper', units: ['kg', 'g', 'tonne'] },
    ],
    units: ['kg', 'g', 'tonne'],
  },
};

function getCompatibleUnits(activityType, subType) {
  const preset = ACTIVITY_PRESETS[activityType];
  if (!preset) return [];
  const sub = preset.subTypes.find((st) => st.value === subType);
  return sub?.units || preset.units;
}

export default function Activities() {
  const { selectedPeriod, setSelectedPeriod } = useAuth();
  const [tab, setTab] = useState('manual'); // 'manual' | 'upload'
  const [scopeFilter, setScopeFilter] = useState('');
  const { data, errors, loading, reload } = usePageResources(`${selectedPeriod}:${scopeFilter}`, {
    activities: async () => {
      const params = new URLSearchParams();
      if (selectedPeriod) params.set('period', selectedPeriod);
      if (scopeFilter) params.set('scope', scopeFilter);
      return (await api.get(`/activities?${params.toString()}`)).data;
    },
    summary: async () => (await api.get(selectedPeriod ? `/calculations/summary?period=${selectedPeriod}` : '/calculations/summary')).data,
  });
  const { activities = [], summary } = data;
  const [banner, setBanner] = useState(null);

  // Manual form
  const [manual, setManual] = useState({
    activityType: 'electricity',
    subType: 'grid',
    quantity: '',
    unit: 'kWh',
    reportingPeriodKey: selectedPeriod,
    costAmount: '',
    supplierName: '',
    notes: '',
  });

  // Upload & OCR verification state
  const [selectedFile, setSelectedFile] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [uploadedDoc, setUploadedDoc] = useState(null);
  const [verifyForm, setVerifyForm] = useState(null);

  useEffect(() => {
    setManual((m) => ({ ...m, reportingPeriodKey: selectedPeriod }));
  }, [selectedPeriod]);

  const fetchActivities = () => reload(true);

  const handleActivityTypeChange = (newType) => {
    const preset = ACTIVITY_PRESETS[newType];
    const firstSubType = preset.subTypes[0].value;
    const compatUnits = getCompatibleUnits(newType, firstSubType);
    setManual((m) => ({
      ...m,
      activityType: newType,
      subType: firstSubType,
      unit: compatUnits[0],
    }));
  };

  const handleManualSubmit = async (e) => {
    e.preventDefault();
    setBanner(null);
    try {
      const payload = {
        activityType: manual.activityType,
        subType: manual.subType,
        fuelType: manual.activityType === 'fuel' ? manual.subType : null,
        materialType: manual.activityType === 'purchased_material' ? manual.subType : null,
        quantity: Number(manual.quantity),
        unit: manual.unit,
        reportingPeriodKey: manual.reportingPeriodKey,
        costAmount: Number(manual.costAmount) || 0,
        supplierName: manual.supplierName || null,
        notes: manual.notes,
      };
      const { data } = await api.post('/activities', payload);
      const calc = data?.calculation;
      const calcStatus = calc?.status;
      if (calcStatus === 'calculated') {
        setBanner({
          type: 'success',
          text: `Saved & calculated: ${calc?.emissions?.value || 0} kg CO₂e (${calcStatus})`,
        });
      } else {
        const excludedMatch = data?.summary?.excludedRecords?.find(
          (r) => String(r.activityId) === String(data?.activity?._id)
        );
        const reason = calc?.errorMessage || excludedMatch?.message || calcStatus || 'Calculation did not complete';
        setBanner({
          type: 'warning',
          text: `Not counted in totals: ${reason}`,
        });
      }
      setManual((m) => ({ ...m, quantity: '', costAmount: '', supplierName: '', notes: '' }));
      if (payload.reportingPeriodKey && payload.reportingPeriodKey !== selectedPeriod) {
        setSelectedPeriod(payload.reportingPeriodKey, { manual: false });
      } else {
        fetchActivities();
      }
    } catch (err) {
      setBanner({ type: 'error', text: err.response?.data?.error || 'Failed to save activity' });
    }
  };

  const handleUploadAndExtract = async (e) => {
    e.preventDefault();
    if (!selectedFile) return;
    setUploading(true);
    setBanner(null);
    setUploadedDoc(null);
    setVerifyForm(null);

    try {
      const fd = new FormData();
      fd.append('file', selectedFile);
      const upRes = await api.post('/documents/upload', fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      const doc = upRes.data;

      const procRes = await api.post(`/documents/${doc._id}/process`);
      const processed = procRes.data;
      setUploadedDoc(processed);

      const ext = processed.extractedData || {};
      const extType = ext.activityType || 'electricity';
      const defaultSubType = ACTIVITY_PRESETS[extType]?.subTypes?.[0]?.value || '';
      setVerifyForm({
        activityType: extType,
        subType: ext.subType || ext.fuelType || ext.materialType || defaultSubType,
        quantity: ext.quantity ?? '',
        unit: ext.unit || ACTIVITY_PRESETS[extType]?.units?.[0] || 'kWh',
        reportingPeriodKey: ext.billingMonth || selectedPeriod,
        amount: ext.amount ?? '',
        supplierName: ext.supplierName || '',
        invoiceNumber: ext.invoiceNumber || '',
        allowDuplicate: false,
      });
    } catch (err) {
      setBanner({ type: 'error', text: err.response?.data?.error || 'Extraction failed' });
    } finally {
      setUploading(false);
    }
  };

  const handleConfirmExtracted = async (e) => {
    e.preventDefault();
    if (!uploadedDoc || !verifyForm) return;
    setBanner(null);
    try {
        const { data } = await api.patch(`/documents/${uploadedDoc._id}/confirm`, {
        ...verifyForm,
        fuelType: verifyForm.activityType === 'fuel' ? verifyForm.subType : null,
        materialType: verifyForm.activityType === 'purchased_material' ? verifyForm.subType : null,
        quantity: Number(verifyForm.quantity),
        amount: Number(verifyForm.amount) || 0,
      });
        const excluded = data?.summary?.excludedRecords?.find(
          (record) => String(record.activityId) === String(data?.activity?._id)
        );
        let calculation = data?.calculation;
        if (!calculation && !excluded && data?.activity?._id) {
          try {
            const result = await api.get(`/activities/${data.activity._id}`);
            calculation = result.data?.calculation;
          } catch { /* The evidence was saved even if status retrieval is unavailable. */ }
        }
        const calculated = !excluded && calculation?.status === 'calculated';
        setBanner(calculated
          ? { type: 'success', text: 'Verified invoice saved to the activity ledger.' }
          : { type: 'warning', text: 'Invoice saved. Calculation pending or not counted; review the ledger status.' });
      const targetPeriod = verifyForm.reportingPeriodKey;
      setUploadedDoc(null);
      setVerifyForm(null);
      setSelectedFile(null);
      if (targetPeriod && targetPeriod !== selectedPeriod) {
        setSelectedPeriod(targetPeriod, { manual: false });
      } else {
        fetchActivities();
      }
    } catch (err) {
      setBanner({ type: 'error', text: err.response?.data?.error || 'Confirmation failed' });
    }
  };

  const handleRejectExtracted = async () => {
    if (!uploadedDoc) return;
    setBanner(null);
    try {
      await api.patch(`/documents/${uploadedDoc._id}/reject`, {
        reason: 'Rejected during invoice review',
      });
      setBanner({
        type: 'error',
        text: 'Document rejected and recorded in Uploaded Documents audit trail.',
      });
      setUploadedDoc(null);
      setVerifyForm(null);
      setSelectedFile(null);
    } catch (err) {
      setBanner({ type: 'error', text: err.response?.data?.error || 'Could not reject document' });
    }
  };

  const handleDelete = async (id) => {
    try {
      await api.delete(`/activities/${id}`);
      await fetchActivities();
    } catch (err) {
      setBanner({
        type: 'error',
        text: err?.response?.data?.isDemoReadOnly
          ? err.response.data.error
          : 'Could not delete activity. Please retry.',
      });
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Activity Records & Bill Upload</h1>
        <p className="text-sm text-slate-500">
          Enter electricity, fuel, or material records manually or extract directly from PDF/image invoices.
        </p>
      </div>

      {loading && <p role="status" className="text-xs text-slate-500">Loading activities…</p>}
      {Object.keys(errors).length > 0 && (
        <div role="alert" className="rounded-lg bg-amber-50 border border-amber-200 p-3 text-sm text-amber-900 flex flex-wrap items-center justify-between gap-2">
          <span>
            Unavailable:{' '}
            {Object.keys(errors)
              .map((k) => (k === 'activities' ? 'Activity list' : k === 'summary' ? 'Emissions summary' : k))
              .join(', ')}.
            {errors.summary && !errors.activities ? ' Activity ledger remains available; excluded-record warnings could not be verified.' : ''}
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
      {banner && (
        <div
          className={`p-3.5 rounded-xl border text-sm flex items-center gap-2.5 ${
            banner.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : banner.type === 'warning'
              ? 'bg-amber-50 border-amber-200 text-amber-900'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          {banner.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : banner.type === 'warning' ? (
            <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0" />
          )}
          <span>{banner.text}</span>
        </div>
      )}

      {(summary?.excludedRecords?.length > 0 || summary?.incompleteCount > 0 || summary?.rejectedCount > 0) && (
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl p-4 flex items-start gap-3 text-sm">
          <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-1.5">
            <div>
              <strong>{summary.excludedRecords?.length || (summary.incompleteCount || 0) + (summary.rejectedCount || 0)}</strong>{' '}
              activity record(s) in {selectedPeriod} were excluded from emissions totals:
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

      {/* Dual Entry Card */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="border-b border-slate-200 flex flex-col sm:flex-row">
          <button
            onClick={() => setTab('manual')}
            className={`px-5 py-3 text-sm font-medium flex items-center gap-2 border-b-2 transition ${
              tab === 'manual'
                ? 'border-emerald-600 text-emerald-700 bg-emerald-50/40'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            <Plus className="w-4 h-4" /> Manual Activity Entry
          </button>
          <button
            onClick={() => setTab('upload')}
            className={`px-5 py-3 text-sm font-medium flex items-center gap-2 border-b-2 transition ${
              tab === 'upload'
                ? 'border-emerald-600 text-emerald-700 bg-emerald-50/40'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            <Upload className="w-4 h-4" /> Upload Bill / Invoice (OCR + AI)
          </button>
        </div>

        <div className="p-3 sm:p-5">
          {tab === 'manual' ? (
            <form onSubmit={handleManualSubmit} className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Activity Type</label>
                <select
                  value={manual.activityType}
                  onChange={(e) => handleActivityTypeChange(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
                >
                  {Object.entries(ACTIVITY_PRESETS).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Category / Material / Fuel</label>
                <select
                  value={manual.subType}
                  onChange={(e) => {
                    const nextSub = e.target.value;
                    const compatUnits = getCompatibleUnits(manual.activityType, nextSub);
                    setManual((m) => ({
                      ...m,
                      subType: nextSub,
                      unit: compatUnits.includes(m.unit) ? m.unit : compatUnits[0],
                    }));
                  }}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
                >
                  {ACTIVITY_PRESETS[manual.activityType].subTypes.map((st) => (
                    <option key={st.value} value={st.value}>
                      {st.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Reporting Month</label>
                <input
                  type="month"
                  required
                  value={manual.reportingPeriodKey}
                  onChange={(e) => setManual((m) => ({ ...m, reportingPeriodKey: e.target.value }))}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Quantity *</label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  required
                  value={manual.quantity}
                  onChange={(e) => setManual((m) => ({ ...m, quantity: e.target.value }))}
                  placeholder="e.g., 5000"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Unit</label>
                <select
                  value={manual.unit}
                  onChange={(e) => setManual((m) => ({ ...m, unit: e.target.value }))}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
                >
                  {getCompatibleUnits(manual.activityType, manual.subType).map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Total Cost (INR)</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={manual.costAmount}
                  onChange={(e) => setManual((m) => ({ ...m, costAmount: e.target.value }))}
                  placeholder="e.g., 42000"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">Supplier / Utility Name</label>
                <input
                  value={manual.supplierName}
                  onChange={(e) => setManual((m) => ({ ...m, supplierName: e.target.value }))}
                  placeholder="e.g., HPSEB State Grid / XYZ Steel Traders"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm"
                />
              </div>

              <div className="flex items-end">
                <button
                  type="submit"
                  className="w-full py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-lg transition"
                >
                  Save & Calculate Emissions
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-5">
              <form onSubmit={handleUploadAndExtract} className="flex flex-col sm:flex-row gap-4 items-stretch sm:items-end">
                <div className="flex-1 w-full">
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Select Electricity Bill, Fuel Invoice, or Raw Material Invoice (PDF / PNG / JPG / CSV)
                  </label>
                  <input
                    type="file"
                    accept=".pdf,.png,.jpg,.jpeg,.csv"
                    onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
                    className="block w-full text-sm text-slate-600 file:mr-4 file:py-2 file:px-4 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-emerald-50 file:text-emerald-700 hover:file:bg-emerald-100 border border-slate-300 rounded-lg p-1.5"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!selectedFile || uploading}
                  className="px-5 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold rounded-lg flex items-center gap-2 transition disabled:opacity-50"
                >
                  <Sparkles className="w-4 h-4" />
                  {uploading ? 'Extracting...' : 'Extract Invoice Data'}
                </button>
              </form>

              {/* Human-in-the-loop Verification Screen */}
              {uploadedDoc && verifyForm && (
                <form
                  onSubmit={handleConfirmExtracted}
                  className="bg-emerald-50/60 border border-emerald-200 rounded-xl p-5 space-y-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <FileCheck className="w-5 h-5 text-emerald-700" />
                      <div>
                        <h3 className="text-sm font-bold text-slate-900">
                          Review Extracted Invoice Details Before Saving
                        </h3>
                        <p className="text-xs text-slate-600">
                          Engine: {uploadedDoc.extractionEngine} · Method: {uploadedDoc.extractedData?.extractionMethod} · Confidence:{' '}
                            <strong>{Math.round((uploadedDoc.extractedData?.confidence ?? 0.7) * 100)}%</strong>
                        </p>
                      </div>
                    </div>
                    {uploadedDoc.isDuplicate && (
                      <span className="px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 text-xs font-semibold border border-amber-300">
                        Duplicate File Detected
                      </span>
                    )}
                  </div>

                  {uploadedDoc.extractedData?.warnings?.length > 0 && (
                    <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5">
                      {uploadedDoc.extractedData.warnings.join(' ')}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Activity Type</label>
                      <select
                        value={verifyForm.activityType}
                        onChange={(e) => {
                          const t = e.target.value;
                          const firstSub = ACTIVITY_PRESETS[t].subTypes[0].value;
                          const compatUnits = getCompatibleUnits(t, firstSub);
                          setVerifyForm((v) => ({
                            ...v,
                            activityType: t,
                            subType: firstSub,
                            unit: compatUnits[0],
                          }));
                        }}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
                      >
                        {Object.entries(ACTIVITY_PRESETS).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Sub-Type / Material</label>
                      <select
                        value={verifyForm.subType}
                        onChange={(e) => {
                          const nextSub = e.target.value;
                          const compatUnits = getCompatibleUnits(verifyForm.activityType, nextSub);
                          setVerifyForm((v) => ({
                            ...v,
                            subType: nextSub,
                            unit: compatUnits.includes(v.unit) ? v.unit : compatUnits[0],
                          }));
                        }}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
                      >
                        {ACTIVITY_PRESETS[verifyForm.activityType]?.subTypes.map((st) => (
                          <option key={st.value} value={st.value}>
                            {st.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Billing Month</label>
                      <input
                        type="month"
                        required
                        value={verifyForm.reportingPeriodKey}
                        onChange={(e) => setVerifyForm((v) => ({ ...v, reportingPeriodKey: e.target.value }))}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Extracted Quantity *</label>
                      <input
                        type="number"
                        step="any"
                        min="0"
                        required
                        value={verifyForm.quantity}
                        onChange={(e) => setVerifyForm((v) => ({ ...v, quantity: e.target.value }))}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Unit</label>
                      <select
                        value={verifyForm.unit}
                        onChange={(e) => setVerifyForm((v) => ({ ...v, unit: e.target.value }))}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
                      >
                        {(() => {
                          const compat = getCompatibleUnits(verifyForm.activityType, verifyForm.subType);
                          const options =
                            verifyForm.unit && !compat.includes(verifyForm.unit)
                              ? [verifyForm.unit, ...compat]
                              : compat;
                          return options.map((u) => (
                            <option key={u} value={u}>
                              {u}
                            </option>
                          ));
                        })()}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Invoice Amount (INR)</label>
                      <input
                        type="number"
                        step="any"
                        min="0"
                        value={verifyForm.amount}
                        onChange={(e) => setVerifyForm((v) => ({ ...v, amount: e.target.value }))}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white"
                      />
                    </div>
                    {['supplierName', 'invoiceNumber'].map((field) => (
                      <div key={field}>
                        <label className="block text-xs font-medium text-slate-700 mb-1">
                          {field === 'supplierName' ? 'Supplier / Utility Name' : 'Invoice Number'}
                        </label>
                        <input value={verifyForm[field] ?? ''}
                          onChange={(e) => setVerifyForm((v) => ({ ...v, [field]: e.target.value }))}
                          className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white" />
                      </div>
                    ))}
                  </div>

                  {uploadedDoc.isDuplicate && (
                    <label className="flex items-center gap-2 text-xs text-amber-900">
                      <input
                        type="checkbox"
                        checked={verifyForm.allowDuplicate}
                        onChange={(e) => setVerifyForm((v) => ({ ...v, allowDuplicate: e.target.checked }))}
                      />
                      Confirm saving even though this file matches a previously uploaded document
                    </label>
                  )}

                  <div className="flex flex-wrap justify-end gap-3">
                    <button
                      type="button"
                      onClick={handleRejectExtracted}
                      className="px-4 py-2 text-xs font-medium text-red-700 hover:text-red-900 border border-red-200 rounded-lg bg-white"
                    >
                      Reject Document
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setUploadedDoc(null);
                        setVerifyForm(null);
                      }}
                      className="px-4 py-2 text-xs font-medium text-slate-600 hover:text-slate-900"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-lg"
                    >
                      Verify & Add to Carbon Ledger
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Activity Ledger Table */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-900">
            Activity Ledger ({selectedPeriod}) — {activities.length} records
          </h2>
          <select
            value={scopeFilter}
            onChange={(e) => setScopeFilter(e.target.value)}
            className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs bg-white"
          >
            <option value="">All Scopes</option>
            <option value="1">Scope 1 (Fuel)</option>
            <option value="2">Scope 2 (Electricity)</option>
            <option value="3">Scope 3 (Materials)</option>
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] text-left text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500 uppercase border-b border-slate-200">
              <tr>
                <th className="px-4 py-3">Activity</th>
                <th className="px-4 py-3">Scope</th>
                <th className="px-4 py-3">Quantity</th>
                <th className="px-4 py-3">Cost (INR)</th>
                <th className="px-4 py-3">Emissions</th>
                <th className="px-4 py-3">Source</th>
                <th className="px-4 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-xs text-slate-400">
                    Loading records...
                  </td>
                </tr>
              ) : errors.activities && !data.activities ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-sm text-amber-800">
                    Activity list unavailable.{' '}
                    <button type="button" onClick={() => reload()} disabled={loading} className="underline font-semibold">
                      Retry
                    </button>
                  </td>
                </tr>
              ) : activities.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-xs text-slate-400">
                    No records for {selectedPeriod}. Add an activity or upload an invoice above.
                  </td>
                </tr>
              ) : (
                activities.map((a) => (
                  <tr key={a._id} className="hover:bg-slate-50">
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-900 capitalize">
                        {(a.subType || a.activityType).replace(/_/g, ' ')}
                      </div>
                      {a.supplierName && <div className="text-xs text-slate-500">{a.supplierName}</div>}
                    </td>
                    <td className="px-4 py-3">
                      <ScopeBadge scope={a.calculation?.scope} />
                    </td>
                    <td className="px-4 py-3 font-medium">
                      {a.quantity.toLocaleString()} {a.unit}
                    </td>
                    <td className="px-4 py-3 text-slate-600">
                      ₹{(a.cost?.amount || 0).toLocaleString()}
                    </td>
                    <td className="px-4 py-3">
                      {a.calculation?.status === 'calculated' ? (
                        <div>
                          <span className="font-semibold text-slate-900">
                            {a.calculation.emissions?.value?.toLocaleString()} kg CO₂e
                          </span>
                          <div className="text-[11px] text-slate-500">
                            EF: {a.calculation.emissionFactor?.value} {a.calculation.emissionFactor?.unit || ''} (v{a.calculation.emissionFactor?.version})
                            {a.calculation.emissionFactor?.sourceName && (
                              <span> · {a.calculation.emissionFactor.sourceName}</span>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-1 mt-1">
                            {a.calculation.emissionFactor?.sourceStatus === 'TODO_VERIFY' && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold">
                                Unverified - source pending
                              </span>
                            )}
                            {a.calculation.dataQuality === 'estimated' && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-300 text-[10px] font-medium">
                                estimated
                              </span>
                            )}
                            {a.calculation.warning && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-medium">
                                {a.calculation.warning}
                              </span>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div>
                          <span className="text-xs text-amber-700 font-medium">
                            {a.calculation?.status || 'Pending'}
                          </span>
                          {a.calculation?.errorMessage && (
                            <div className="text-[11px] text-amber-700">{a.calculation.errorMessage}</div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs capitalize text-slate-600">{a.sourceType}</td>
                    <td className="px-4 py-3 text-right">
                      <button
                        onClick={() => handleDelete(a._id)}
                        className="p-1.5 text-slate-400 hover:text-red-600 rounded transition"
                        title="Delete record"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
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
