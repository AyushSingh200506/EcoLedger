const CATEGORY_PLAIN_NAMES = {
  electricity: 'Grid electricity',
  grid: 'Grid electricity',
  diesel: 'Diesel',
  petrol: 'Petrol',
  lpg: 'LPG',
  natural_gas: 'Natural gas',
  steel: 'Virgin steel',
  recycled_steel: 'Recycled steel',
  plastic: 'Plastic',
  packaging: 'Packaging',
  aluminum: 'Aluminium',
  aluminium: 'Aluminium',
  copper: 'Copper',
};

const FACTOR_PLAIN_NAMES = {
  IN_GRID_ELECTRICITY_2026: 'Grid electricity',
  IN_DIESEL_COMBUSTION_2026: 'Diesel',
  IN_PETROL_COMBUSTION_2026: 'Petrol',
  IN_LPG_COMBUSTION_2026: 'LPG',
  IN_NATURAL_GAS_2026: 'Natural gas',
  MAT_STEEL_VIRGIN_2026: 'Virgin steel',
  MAT_STEEL_RECYCLED_2026: 'Recycled steel',
  MAT_PLASTIC_AVG_2026: 'Plastic',
  MAT_PACKAGING_2026: 'Packaging',
  MAT_ALUMINUM_2026: 'Aluminium',
  MAT_COPPER_2026: 'Copper',
};

export function getPlainFactorName({
  factorCode,
  subType,
  materialType,
  fuelType,
  category,
  activityType,
  name,
  sourceName,
} = {}) {
  const rawCat = String(subType || materialType || fuelType || category || activityType || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (rawCat && CATEGORY_PLAIN_NAMES[rawCat]) {
    return CATEGORY_PLAIN_NAMES[rawCat];
  }

  const code = String(factorCode || '').trim().toUpperCase();
  if (code && FACTOR_PLAIN_NAMES[code]) {
    return FACTOR_PLAIN_NAMES[code];
  }

  return name || sourceName || factorCode || 'Emission factor';
}
