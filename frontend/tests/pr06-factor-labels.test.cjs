const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');
const React = require('react');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function text(node) {
  if (Array.isArray(node)) return node.map(text).join(' ');
  if (React.isValidElement(node)) {
    const typeRendered = typeof node.type === 'function' ? node.type(node.props) : null;
    return [text(node.props.children), text(typeRendered)].join(' ');
  }
  return ['string', 'number'].includes(typeof node) ? String(node) : '';
}

function loadJsxModule(filePath, stubs) {
  const src = fs.readFileSync(filePath, 'utf8');
  const { code } = transformSync(src, {
    loader: 'jsx',
    format: 'cjs',
    target: 'node18',
    jsx: 'transform',
  });
  const mod = { exports: {} };
  const dir = path.dirname(filePath);
  const localRequire = (spec) => {
    if (spec in stubs) return stubs[spec];
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const base = path.resolve(dir, spec);
      if (fs.existsSync(`${base}.js`)) return loadJsxModule(`${base}.js`, stubs);
      if (fs.existsSync(`${base}.jsx`)) return loadJsxModule(`${base}.jsx`, stubs);
      if (fs.existsSync(base)) return loadJsxModule(base, stubs);
    }
    return require(spec);
  };
  new Function('exports', 'require', 'module', code)(mod.exports, localRequire, mod);
  return mod.exports;
}

function renderWithApi(relPagePath, api, extraStubs = {}) {
  const state = [];
  const effects = [];
  let cursor;
  let effectIndex;
  let tree;

  const hooks = {
    ...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], (next) => {
        state[i] = typeof next === 'function' ? next(state[i]) : next;
      }];
    },
    useEffect(fn, deps) {
      const i = effectIndex++;
      const prev = effects[i];
      if (!prev || !deps || deps.some((d, k) => !Object.is(d, prev[k]))) {
        effects[i] = deps || [];
        fn();
      }
    },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useRef(v) { return { current: v }; },
  };

  const iconStub = new Proxy({}, {
    get: (_, prop) => (props) => React.createElement('span', props, String(prop)),
  });

  const stubs = {
    react: hooks,
    'lucide-react': iconStub,
    recharts: new Proxy({}, { get: () => (props) => React.createElement('div', props, props.children) }),
    'react-router-dom': {
      Link: (props) => React.createElement('a', props, props.children),
      useParams: () => ({ token: 'valid-share-token' }),
      useNavigate: () => () => {},
    },
    '../services/api': api,
    '../context/AuthContext': {
      useAuth: () => ({
        user: { name: 'Owner', role: 'owner' },
        organization: { name: 'Test Works', address: { country: 'India' } },
        selectedPeriod: '2026-11',
        setSelectedPeriod: () => {},
      }),
    },
    ...extraStubs,
  };

  const mod = loadJsxModule(path.join(__dirname, '..', 'src', relPagePath), stubs);
  const Component = mod.default;

  const render = () => {
    cursor = 0;
    effectIndex = 0;
    tree = Component({});
    return tree;
  };

  return {
    async mount() {
      render();
      await tick();
      await tick();
      return render();
    },
    text: () => text(tree).replace(/\s+/g, ' ').trim(),
  };
}

test('Dashboard displays verified/TODO_VERIFY estimate tags and country-driven geographic proxy notice', async () => {
  const api = {
    get: async (url) => {
      if (url.startsWith('/calculations/summary')) {
        return {
          data: {
            total: 4000,
            scope1: 500,
            scope2: 3000,
            scope3: 500,
            carbonIntensity: 0.8,
            productionSource: 'reported',
            productionUnit: 'pieces',
            unitsProduced: 5000,
            reportingRegion: 'India',
            hasGeographicProxies: true,
            geographicProxyActivities: [
              { activityId: 'd1', factorCode: 'IN_DIESEL_COMBUSTION_2026', label: 'Diesel', factorRegion: 'UK', reportingRegion: 'India' },
              { activityId: 'p1', label: 'US Fuel', factorRegion: 'US', reportingRegion: 'India' },
            ],
            hasUnverifiedFactors: true,
            unverifiedCount: 1,
            unverifiedActivities: [
              { activityId: 's1', label: 'Plastic', factorCode: 'MAT_PLASTIC_AVG_2026', verificationStatus: 'TODO_VERIFY', emissionsKg: 500 },
            ],
            hotspots: [
              { label: 'Grid', scope: 2, emissionsKg: 3000, sharePct: 75, unverified: false },
              { label: 'Plastic', scope: 3, emissionsKg: 500, sharePct: 12.5, unverified: true, verificationStatus: 'TODO_VERIFY' },
            ],
          },
        };
      }
      if (url.startsWith('/activities')) {
        return {
          data: [
            { _id: 'e1', activityType: 'electricity', subType: 'grid', calculation: { status: 'calculated', emissions: { value: 3000 }, emissionFactor: { unverified: false, verificationStatus: 'verified' } } },
            { _id: 's1', activityType: 'purchased_material', materialType: 'plastic', calculation: { status: 'calculated', emissions: { value: 500 }, emissionFactor: { code: 'MAT_PLASTIC_AVG_2026', unverified: true, verificationStatus: 'TODO_VERIFY' } } },
          ],
        };
      }
      return { data: [] };
    },
  };

  const view = renderWithApi('pages/Dashboard.jsx', api);
  await view.mount();
  const out = view.text();
  assert.match(out, /Some figures are estimates/);
  assert.match(out, /Unverified - source pending/);
  assert.match(out, /Geographic Proxy Factors:/);
  assert.match(out, /Diesel uses UK DESNZ 2026 as a geographic proxy for India/);
  assert.match(out, /US Fuel \(US factor for India\)/);
});

test('Passport displays verified, TODO_VERIFY, UK secondary, and non-UK proxy labels consistently', async () => {
  const api = {
    get: async () => ({
      data: {
        title: 'Supplier Carbon Passport',
        notice: 'Self-reported estimate. Not third-party verified.',
        organizationName: 'Pune Precision Works',
        industry: 'manufacturing',
        companySize: 'small',
        reportingRegion: 'India',
        reportingPeriod: '2026-11',
        generatedDate: '2026-12-27',
        summary: {
          total: 1500,
          scope1: 500,
          scope2: 675,
          scope3: 325,
          carbonIntensity: 0.3,
          singularUnit: 'piece',
          intensityBasis: 'actual production',
        },
        hasUnverifiedFactors: true,
        hasIllustrativeFactor: true,
        ukSecondaryFactors: ['IN_DIESEL_COMBUSTION_2026 (UK DESNZ 2026)'],
        geographicProxyFactors: [
          { code: 'IN_DIESEL_COMBUSTION_2026', activity: 'Diesel', factorRegion: 'UK', reportingRegion: 'India' },
          { code: 'US_FUEL', activity: 'US Fuel', factorRegion: 'US', reportingRegion: 'India' },
        ],
        factorSnapshots: [
          { code: 'IN_GRID_ELECTRICITY_2026', region: 'India', sourceStatus: 'verified', verificationStatus: 'verified', unverified: false, sourceName: 'CEA v22.0' },
          { code: 'MAT_PLASTIC_AVG_2026', region: 'Global', sourceStatus: 'TODO_VERIFY', verificationStatus: 'TODO_VERIFY', unverified: true, sourceName: 'DEFRA / EcoInvent' },
        ],
        activityRows: [
          { periodLabel: 'Nov 2026', category: 'electricity (grid)', quantity: 1000, unit: 'kWh', status: 'calculated', factorValue: 0.675, factorUnit: 'kgCO2e/kWh', factorSourceName: 'CEA v22.0', factorVersion: 1, factorRegion: 'India', geographicProxy: false, unverifiedFactor: false, emissionsKg: 675 },
          { periodLabel: 'Nov 2026', category: 'fuel (diesel)', quantity: 100, unit: 'litre', status: 'calculated', factorValue: 2.66155, factorUnit: 'kgCO2e/litre', factorSourceName: 'UK DESNZ 2026', factorVersion: 1, factorRegion: 'UK', geographicProxy: true, unverifiedFactor: false, emissionsKg: 266.16 },
          { periodLabel: 'Nov 2026', category: 'fuel (us_test)', quantity: 50, unit: 'litre', status: 'calculated', factorValue: 2.5, factorUnit: 'kgCO2e/litre', factorSourceName: 'US EPA', factorVersion: 1, factorRegion: 'US', geographicProxy: true, unverifiedFactor: false, emissionsKg: 125 },
          { periodLabel: 'Nov 2026', category: 'purchased_goods (plastic)', quantity: 100, unit: 'kg', status: 'calculated', factorValue: 3.1, factorUnit: 'kgCO2e/kg', factorSourceName: 'DEFRA / EcoInvent', factorVersion: 1, factorRegion: 'Global', geographicProxy: false, unverifiedFactor: true, markedIllustrative: true, emissionsKg: 310 },
        ],
        evidenceDocuments: [],
        dataQuality: { confirmedInvoiceCount: 0, confirmedInvoiceSharePct: 0, manualEntryCount: 4, manualEntrySharePct: 100, estimatedCount: 1, estimatedSharePct: 25, rejectedCount: 0, incompleteCount: 0 },
        roadmap: { items: [] },
        disclosures: ['Scope 2 Methodology: Location-based grid emission accounting applied per GHG Protocol.'],
      },
    }),
  };

  const view = renderWithApi('pages/Passport.jsx', api);
  await view.mount();
  const out = view.text();
  assert.match(out, /Unverified Factors Applied:/);
  assert.match(out, /Diesel uses UK DESNZ 2026 as a geographic proxy for India/);
  assert.match(out, /Geographic Proxy Factors:/);
  assert.match(out, /US Fuel \(US factor for India\)/);
  assert.match(out, /Source checked\s*\(\s*1\s*\)/);
  assert.match(out, /Unverified - source pending\s*\(\s*1\s*\)/);
  assert.match(out, /UK secondary factor/);
  assert.match(out, /US proxy factor/);
});

test('source-pending names stay distinct from the diesel geographic proxy', () => {
  const labels = loadJsxModule(path.join(__dirname, '../src/utils/factorLabels.js'), {});
  const { EmissionFactorVerificationBox } = loadJsxModule(
    path.join(__dirname, '../src/components/EmissionFactorVerificationBox.jsx'), {}
  );
  const snapshots = [
    { code: 'IN_LPG_COMBUSTION_2026', verificationStatus: 'TODO_VERIFY' },
    { code: 'MAT_STEEL_VIRGIN_2026', verificationStatus: 'TODO_VERIFY' },
    { code: 'MAT_STEEL_RECYCLED_2026', verificationStatus: 'TODO_VERIFY' },
    { code: 'IN_DIESEL_COMBUSTION_2026', verificationStatus: 'verified' },
  ];
  assert.deepEqual(labels.pendingFactorNames(snapshots), ['LPG', 'Virgin steel', 'Recycled steel']);
  const rendered = text(React.createElement(EmissionFactorVerificationBox, {
    factorSnapshots: snapshots, hasUnverifiedFactors: true,
  })).replace(/\s+/g, ' ');
  assert.match(rendered, /LPG/);
  assert.match(rendered, /Virgin steel/);
  assert.match(rendered, /Recycled steel/);
  assert.doesNotMatch(rendered, /Recycled steelVirgin steelLPG/);
  assert.deepEqual(labels.geographicProxyLabels([
    { code: 'IN_DIESEL_COMBUSTION_2026', factorRegion: 'UK', reportingRegion: 'India' },
  ]), ['Diesel uses UK DESNZ 2026 as a geographic proxy for India']);
});

test('Reports shows pending sources separately from the diesel proxy', async () => {
  const api = {
    get: async url => ({ data: url.startsWith('/reports/preview') ? {
      reportingRegion: 'India',
      hasUnverifiedFactors: true,
      factorSnapshots: [
        { code: 'IN_LPG_COMBUSTION_2026', sourceStatus: 'TODO_VERIFY' },
        { code: 'MAT_STEEL_VIRGIN_2026', sourceStatus: 'TODO_VERIFY' },
        { code: 'MAT_STEEL_RECYCLED_2026', sourceStatus: 'TODO_VERIFY' },
        { code: 'IN_DIESEL_COMBUSTION_2026', sourceStatus: 'verified' },
      ],
      geographicProxyFactors: [
        { code: 'IN_DIESEL_COMBUSTION_2026', factorRegion: 'UK', reportingRegion: 'India' },
      ],
    } : [] }),
  };
  const view = renderWithApi('pages/Reports.jsx', api);
  await view.mount();
  const out = view.text();
  assert.match(out, /Unverified Factors/);
  assert.match(out, /LPG/);
  assert.match(out, /Virgin steel/);
  assert.match(out, /Recycled steel/);
  assert.match(out, /Diesel uses UK DESNZ 2026 as a geographic proxy for India/);
  assert.doesNotMatch(out, /LPG uses UK/);
});
