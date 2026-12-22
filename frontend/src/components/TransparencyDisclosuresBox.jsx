import React, { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { getPlainFactorName } from '../utils/factorLabels';

const HOW_CALCULATED_LABELS = new Set(['scope 3 disclosure', 'scope 2 methodology']);

function splitDisclosure(text) {
  const raw = String(text || '');
  const idx = raw.indexOf(':');
  if (idx <= 0) {
    return { label: '', body: raw };
  }
  return {
    label: raw.slice(0, idx).trim(),
    body: raw.slice(idx + 1).trimStart(),
  };
}

function parseFactorSnapshotEntries(factorSnapshots, snapshotBody) {
  if (Array.isArray(factorSnapshots) && factorSnapshots.length > 0) {
    return {
      structured: factorSnapshots.map((f) => ({
        plainName: getPlainFactorName({ factorCode: f.code, sourceName: f.sourceName }),
        valueUnit: `${f.value} ${f.unit}`,
        sourceName: f.sourceName,
        version: `v${f.version}`,
      })),
      fallbackText: null,
    };
  }

  if (!snapshotBody) {
    return { structured: [], fallbackText: null };
  }

  const trimmed = snapshotBody.trim().replace(/\.$/, '');
  const parts = trimmed.split('; ').filter(Boolean);
  if (parts.length === 0) {
    return { structured: [], fallbackText: snapshotBody };
  }

  const parsed = [];
  for (const part of parts) {
    const match = part.match(/^([A-Z0-9_]+)\s+v(\d+)\s+\(([^,]+),\s*(.+)\)$/);
    if (!match) {
      return { structured: [], fallbackText: snapshotBody };
    }
    parsed.push({
      plainName: getPlainFactorName({ factorCode: match[1] }),
      valueUnit: match[3].trim(),
      sourceName: match[4].trim(),
      version: `v${match[2]}`,
    });
  }

  return { structured: parsed, fallbackText: null };
}

function DisclosureRow({ item, rowKey, dotClass, expanded, onToggle }) {
  const isLong = item.body.length > 200;

  return (
    <div className="flex items-start gap-2.5 text-xs">
      <span className={`w-2 h-2 rounded-full shrink-0 mt-1.5 ${dotClass}`} />
      <div className="min-w-0 flex-1 space-y-0.5">
        {item.label && <div className="font-semibold text-slate-800">{item.label}</div>}
        <p className={`text-slate-600 leading-relaxed ${isLong && !expanded ? 'line-clamp-2' : ''}`}>
          {item.body}
        </p>
        {isLong && (
          <button
            type="button"
            onClick={() => onToggle(rowKey)}
            className="text-[11px] font-medium text-emerald-700 hover:underline"
          >
            {expanded ? 'Show less' : 'Show more'}
          </button>
        )}
      </div>
    </div>
  );
}

export function TransparencyDisclosuresBox({
  disclosures = [],
  factorSnapshots = [],
  className = 'bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-4',
}) {
  const [showFactors, setShowFactors] = useState(false);
  const [expandedRows, setExpandedRows] = useState({});

  if (!Array.isArray(disclosures) || disclosures.length === 0) return null;

  const calculatedItems = [];
  const warningItems = [];
  let factorSnapshotBody = '';

  disclosures.forEach((raw, idx) => {
    const item = splitDisclosure(raw);
    const normalized = item.label.toLowerCase();
    if (normalized === 'factor snapshot') {
      factorSnapshotBody = item.body;
      return;
    }
    if (HOW_CALCULATED_LABELS.has(normalized)) {
      calculatedItems.push({ ...item, key: `calc-${idx}` });
    } else {
      warningItems.push({ ...item, key: `warn-${idx}` });
    }
  });

  const { structured: factorLines, fallbackText } = parseFactorSnapshotEntries(
    factorSnapshots,
    factorSnapshotBody
  );
  const hasFactorToggle = factorLines.length > 0 || Boolean(fallbackText);
  const factorCount = factorLines.length > 0 ? factorLines.length : fallbackText ? 1 : 0;

  const toggleRow = (key) => {
    setExpandedRows((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className={className}>
      <div className="text-xs font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
        <ShieldCheck className="w-4 h-4 text-emerald-600" /> Transparency disclosures
      </div>

      {(calculatedItems.length > 0 || hasFactorToggle) && (
        <div className="space-y-2.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            How this was calculated
          </div>
          <div className="space-y-2.5">
            {calculatedItems.map((item) => (
              <DisclosureRow
                key={item.key}
                item={item}
                rowKey={item.key}
                dotClass="bg-emerald-500"
                expanded={Boolean(expandedRows[item.key])}
                onToggle={toggleRow}
              />
            ))}

            {hasFactorToggle && (
              <div className="flex items-start gap-2.5 text-xs">
                <span className="w-2 h-2 rounded-full shrink-0 mt-1.5 bg-emerald-500" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <button
                    type="button"
                    onClick={() => setShowFactors((v) => !v)}
                    className="font-semibold text-slate-800 hover:text-emerald-700 inline-flex items-center gap-1.5"
                  >
                    <span>
                      Factor sources ({factorCount}) - {showFactors ? 'Hide' : 'Show'}
                    </span>
                  </button>

                  {showFactors && (
                    <div className="pl-2 border-l border-slate-200 space-y-1 text-slate-600">
                      {factorLines.length > 0 ? (
                        factorLines.map((f, idx) => (
                          <div key={idx} className="leading-relaxed">
                            <span className="font-medium text-slate-800">{f.plainName}</span> · {f.valueUnit} ·{' '}
                            {f.sourceName} ({f.version})
                          </div>
                        ))
                      ) : (
                        <p className="leading-relaxed">{fallbackText}</p>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {warningItems.length > 0 && (
        <div className="space-y-2.5 pt-2 border-t border-slate-200/80">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Things to know
          </div>
          <div className="space-y-2.5">
            {warningItems.map((item) => (
              <DisclosureRow
                key={item.key}
                item={item}
                rowKey={item.key}
                dotClass="bg-amber-500"
                expanded={Boolean(expandedRows[item.key])}
                onToggle={toggleRow}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
