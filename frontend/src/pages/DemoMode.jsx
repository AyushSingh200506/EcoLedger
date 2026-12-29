import React, { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ScopeBadge } from '../components/ScopeBadge';
import { sampleCompany, samplePeriods, sampleInvoices, sampleRecommendations, samplePortfolio } from '../data/demoSample';

const sections = ['Overview', 'Invoices', 'Analytics', 'Recommendations', 'Optimizer'];
const number = value => Number(value).toLocaleString('en-IN', { maximumFractionDigits: 1 });
const money = value => `₹${number(value)}`;
const total = rows => rows.reduce((sum, row) => sum + row.emissions, 0);
const latest = samplePeriods[samplePeriods.length - 1];
const currentRows = sampleInvoices.filter(row => row.period === latest);

function ScopeChart({ rows }) {
  const max = Math.max(1, ...rows.map(row => row.value));
  return <div className="space-y-3">
    {rows.map(row => <div key={row.label}>
      <div className="flex justify-between gap-2 text-sm text-slate-700">
        <span>{row.label}</span><strong>{number(row.value)} kg</strong>
      </div>
      <div className="mt-1 h-3 rounded bg-slate-100 overflow-hidden">
        <div className="h-full rounded bg-emerald-500" style={{ width: `${row.value / max * 100}%` }} />
      </div>
    </div>)}
  </div>;
}

export function DemoPanel({ section, budget = 100000, onBudgetChange = () => {} }) {
  const portfolio = samplePortfolio(budget);
  if (section === 'Invoices') return <section className="space-y-3">
    <h2 className="text-xl font-bold">Sample invoice ledger</h2>
    <button disabled className="rounded-lg border px-3 py-2 text-sm opacity-50">Upload invoice · read-only</button>
    <div className="overflow-x-auto rounded-xl border bg-white">
      <table className="w-full text-left text-sm">
        <thead className="bg-slate-100"><tr>{['Invoice', 'Period', 'Activity', 'Scope', 'Quantity', 'Emissions'].map(label =>
          <th key={label} className="p-3">{label}</th>)}</tr></thead>
        <tbody>{sampleInvoices.map(row => <tr key={row.id} className="border-t">
          <td className="p-3">{row.id}</td><td className="p-3">{row.period}</td><td className="p-3">{row.label}</td>
          <td className="p-3"><ScopeBadge scope={row.scope} /></td>
          <td className="p-3">{number(row.quantity)} {row.unit}</td><td className="p-3">{number(row.emissions)} kg</td>
        </tr>)}</tbody>
      </table>
    </div>
  </section>;
  if (section === 'Recommendations') return <section className="space-y-3">
    <h2 className="text-xl font-bold">Sample recommendations</h2>
    <div className="grid gap-3 md:grid-cols-2">{sampleRecommendations.map(action =>
      <article key={action.id} className="rounded-xl border bg-white p-4 space-y-2">
        <h3 className="font-semibold">{action.title}</h3>
        <p className="text-sm text-slate-600">Investment {money(action.cost)} · Annual savings {money(action.savings)}</p>
        <p className="text-sm text-emerald-700">{action.reduction} tonnes CO₂e / year</p>
      </article>)}</div>
  </section>;
  if (section === 'Optimizer') return <section className="rounded-xl border bg-white p-5 space-y-4">
    <h2 className="text-xl font-bold">Illustrative budget optimizer</h2>
    <label className="block text-sm">Scenario budget · {money(budget)}
      <input className="block w-full mt-2 accent-emerald-600" type="range" min="0" max="250000" step="5000"
        value={budget} onChange={event => onBudgetChange(Number(event.target.value))} />
    </label>
    <p className="text-sm">Selected investment {money(portfolio.cost)} · {portfolio.reduction.toFixed(1)} tonnes CO₂e / year</p>
    <ul className="list-disc pl-5 text-sm">{portfolio.actions.map(action => <li key={action.id}>{action.title}</li>)}</ul>
    {!portfolio.actions.length && <p className="text-sm">No actions fit this budget.</p>}
  </section>;
  const rows = section === 'Analytics'
    ? samplePeriods.map(period => ({ label: period, value: total(sampleInvoices.filter(row => row.period === period)) }))
    : [1, 2, 3].map(scope => ({ label: `Scope ${scope}`, value: total(currentRows.filter(row => row.scope === scope)) }));
  return <section className="space-y-4">
    <h2 className="text-xl font-bold">{section === 'Analytics' ? 'Monthly emissions trend' : 'Carbon footprint dashboard'}</h2>
    {section === 'Overview' && <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {[['Total emissions', `${number(total(currentRows))} kg CO₂e`],
        ['Direct fuel', `${number(rows[0].value)} kg`], ['Electricity', `${number(rows[1].value)} kg`],
        ['Materials', `${number(rows[2].value)} kg`]].map(([label, value]) =>
        <div key={label} className="rounded-xl border bg-white p-4"><p className="text-xs text-slate-500">{label}</p>
          <strong className="text-lg text-slate-900">{value}</strong></div>)}
    </div>}
    <div className="rounded-xl border bg-white p-5 space-y-3">
      <h3 className="font-semibold">{section === 'Analytics' ? 'Emissions by month' : `Scope breakdown · ${latest}`}</h3>
      <ScopeChart rows={rows} />
    </div>
    {section === 'Overview' && <div className="rounded-xl border bg-white p-5">
      <h3 className="font-semibold">Top decarbonization ideas</h3>
      <ul className="mt-2 space-y-2 text-sm">{sampleRecommendations.slice(0, 3).map(action =>
        <li key={action.id}>{action.title} · {action.reduction} t CO₂e / year</li>)}</ul>
    </div>}
  </section>;
}

export default function DemoMode() {
  const [params] = useSearchParams();
  const requestedSection = (params.get('section') || '').trim().toLowerCase();
  const section = sections.find(item => item.toLowerCase() === requestedSection) || 'Overview';
  const sectionUrl = item => {
    const next = new URLSearchParams(params);
    if (item === 'Overview') next.delete('section');
    else next.set('section', item.toLowerCase());
    const query = next.toString();
    return `/demo${query ? `?${query}` : ''}`;
  };
  const [budget, setBudget] = useState(100000);
  return <div className="min-h-screen bg-slate-50 text-slate-900">
    <header className="border-b bg-slate-900 text-white">
      <div className="max-w-6xl mx-auto px-4 py-4 flex flex-wrap items-center justify-between gap-3">
        <div><p className="text-sm text-emerald-300 font-semibold">Demo Mode – Sample Data</p>
          <h1 className="text-xl font-bold">{sampleCompany}</h1></div>
        <Link to="/login" className="rounded-lg border border-slate-500 px-4 py-2 text-sm">Back to sign in</Link>
      </div>
    </header>
    <main className="max-w-6xl mx-auto p-4 sm:p-6 space-y-5">
      <p className="text-sm text-slate-600">Fictional manufacturing inventory · March–May 2026 · Read-only presentation</p>
      <nav aria-label="Demo sections" className="flex flex-wrap gap-2">{sections.map(item =>
        <Link key={item} to={sectionUrl(item)} aria-current={section === item ? 'page' : undefined}
          className={`rounded-lg px-3 py-2 text-sm font-medium ${section === item
            ? 'bg-emerald-700 text-white' : 'bg-white border text-slate-700'}`}>{item}</Link>)}</nav>
      <DemoPanel section={section} budget={budget} onBudgetChange={setBudget} />
    </main>
  </div>;
}
