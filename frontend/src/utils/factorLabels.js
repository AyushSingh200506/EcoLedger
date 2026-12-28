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
  const code = String(factorCode || '').trim().toUpperCase();
  if (code && FACTOR_PLAIN_NAMES[code]) {
    return FACTOR_PLAIN_NAMES[code];
  }
  if (rawCat && CATEGORY_PLAIN_NAMES[rawCat]) {
    return CATEGORY_PLAIN_NAMES[rawCat];
  }

  return name || sourceName || factorCode || 'Emission factor';
}

export function isSourcePending(factor) {
  return Boolean(factor?.unverified || factor?.verificationStatus === 'TODO_VERIFY' ||
    factor?.sourceStatus === 'TODO_VERIFY');
}

export function pendingFactorNames(snapshots = []) {
  return [...new Set((Array.isArray(snapshots) ? snapshots : [])
    .filter(isSourcePending)
    .map(s => getPlainFactorName({ factorCode: s.code, sourceName: s.sourceName })))];
}

export function geographicProxyLabel(proxy) {
  const code = proxy.code || proxy.factorCode;
  const name = code && FACTOR_PLAIN_NAMES[code] ? FACTOR_PLAIN_NAMES[code] : proxy.activity || proxy.label || code || 'Emission factor';
  const region = proxy.reportingRegion || 'the reporting region';
  if (code === 'IN_DIESEL_COMBUSTION_2026' && String(proxy.factorRegion).toLowerCase() === 'uk') {
    return `${name} uses UK DESNZ 2026 as a geographic proxy for ${region}`;
  }
  return `${name} (${proxy.factorRegion || 'Unknown region'} factor for ${region})`;
}

export function geographicProxyLabels(proxies = [], ukFactors = [], reportingRegion) {
  if (proxies?.length) return proxies.map(geographicProxyLabel);
  return (ukFactors || []).map(entry => {
    const code = String(entry).split(' ')[0];
    return geographicProxyLabel({ code, activity: entry, factorRegion: 'UK', reportingRegion });
  });
}
