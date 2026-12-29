// Fictional, bundled presentation data. No application services are used.
export const sampleCompany = 'Cedar Forge Sample Works';
export const samplePeriods = ['2026-03', '2026-04', '2026-05'];

const templates = [
  { label: 'Diesel', scope: 1, unit: 'litres', factor: 2.7, quantity: 420, cost: 39000 },
  { label: 'Grid electricity', scope: 2, unit: 'kWh', factor: 0.7, quantity: 4800, cost: 46000 },
  { label: 'Steel', scope: 3, unit: 'kg', factor: 1.8, quantity: 1700, cost: 102000 },
];

export const sampleInvoices = samplePeriods.flatMap((period, index) =>
  templates.map((item, row) => {
    const quantity = Math.round(item.quantity * [0.88, 0.94, 1][index]);
    return { ...item, period, quantity, cost: Math.round(item.cost * [0.88, 0.94, 1][index]),
      id: `SAMPLE-${index + 1}0${row + 1}`, emissions: Math.round(quantity * item.factor * 10) / 10 };
  })
);

export const sampleRecommendations = [
  { id: 'leaks', title: 'Repair compressed-air leaks', cost: 20000, savings: 55000, reduction: 1.8 },
  { id: 'steel', title: 'Source more recycled steel', cost: 35000, savings: 42000, reduction: 3.2 },
  { id: 'lights', title: 'Upgrade workshop lighting', cost: 15000, savings: 18000, reduction: 0.9 },
  { id: 'solar', title: 'Install rooftop solar', cost: 150000, savings: 68000, reduction: 5.1 },
];

export function samplePortfolio(budget) {
  let best = { actions: [], cost: 0, reduction: 0 };
  for (let mask = 0; mask < (1 << sampleRecommendations.length); mask += 1) {
    const actions = sampleRecommendations.filter((_, index) => mask & (1 << index));
    const cost = actions.reduce((sum, action) => sum + action.cost, 0);
    const reduction = actions.reduce((sum, action) => sum + action.reduction, 0);
    if (cost <= budget && reduction > best.reduction) best = { actions, cost, reduction };
  }
  return best;
}
