const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');
const React = require('react');

const period = '2026-11';
const tick = () => new Promise((resolve) => setImmediate(resolve));

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
}

function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  if (React.isValidElement(node)) return text(node.props.children);
  return ['string', 'number'].includes(typeof node) ? String(node) : '';
}

function mountPage(name, api, extraGlobals = {}) {
  const state = [];
  const refs = [];
  const callbacks = [];
  const effects = [];
  const timers = new Set();
  let cursor;
  let refIndex;
  let cbIndex;
  let effectIndex;
  let tree;

  const hooks = {
    ...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
    useRef(initial) {
      const i = refIndex++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
    useCallback(fn, deps) {
      const i = cbIndex++;
      const previous = callbacks[i];
      if (previous && deps && deps.every((d, k) => Object.is(d, previous.deps[k]))) return previous.fn;
      callbacks[i] = { fn, deps };
      return fn;
    },
    useMemo: (fn) => fn(),
    useEffect(run, deps) {
      const i = effectIndex++;
      const previous = effects[i];
      if (previous && deps && deps.every((d, k) => Object.is(d, previous.deps[k]))) return;
      previous?.cleanup?.();
      effects[i] = { run, deps };
    },
  };

  const moduleCache = new Map();
  function loadRelative(relId) {
    const resolved = path.resolve(__dirname, '../src/pages', relId);
    const fullPath = fs.existsSync(resolved) ? resolved : `${resolved}.js`;
    if (moduleCache.has(fullPath)) return moduleCache.get(fullPath).exports;
    const compiled = transformSync(fs.readFileSync(fullPath, 'utf8'), {
      loader: 'jsx',
      format: 'cjs',
      sourcefile: fullPath,
    });
    const subMod = { exports: {} };
    moduleCache.set(fullPath, subMod);
    new Function('module', 'exports', 'require', compiled.code)(
      subMod,
      subMod.exports,
      (dep) => (dep === 'react' ? hooks : require(dep))
    );
    return subMod.exports;
  }

  const imports = {
    react: hooks,
    '../services/api': api,
    '../context/AuthContext': {
      useAuth: () => ({
        selectedPeriod: period,
        setSelectedPeriod: () => {},
        refreshSession: async () => {},
        organization: api.organization,
      }),
    },
    '../components/ScopeBadge': { ScopeBadge: 'span' },
    '../components/EmissionFactorVerificationBox': { EmissionFactorVerificationBox: 'section' },
    '../components/TransparencyDisclosuresBox': { TransparencyDisclosuresBox: 'section' },
    '../utils/factorLabels': { getPlainFactorName: (item) => item.name, geographicProxyLabels: () => [] },
    'lucide-react': new Proxy({}, { get: () => 'span' }),
  };

  const file = path.join(__dirname, '../src/pages', `${name}.jsx`);
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
    loader: 'jsx',
    format: 'cjs',
    sourcefile: file,
  });
  const mod = { exports: {} };
  const globalNames = Object.keys(extraGlobals);
  const globalValues = Object.values(extraGlobals);
  const load = new Function(
    'module',
    'exports',
    'require',
    'setTimeout',
    'clearTimeout',
    ...globalNames,
    code
  );
  load(
    mod,
    mod.exports,
    (id) => imports[id] || (id.startsWith('../') ? loadRelative(id) : require(id)),
    (fn) => { timers.add(fn); return fn; },
    (fn) => timers.delete(fn),
    ...globalValues
  );
  const Component = mod.exports.default;

  function render() {
    cursor = refIndex = cbIndex = effectIndex = 0;
    tree = Component({});
    for (const effect of effects) {
      if (effect.run) {
        effect.cleanup = effect.run();
        effect.run = null;
      }
    }
  }

  render();

  return {
    render,
    async flush() {
      await tick();
      await tick();
      render();
      await tick();
      render();
    },
    find: (type, pattern = /./) => elements(tree).find((n) => n.type === type && pattern.test(text(n))),
    findAll: (type, pattern = /./) => elements(tree).filter((n) => n.type === type && pattern.test(text(n))),
    text: () => text(tree),
  };
}

test('Finding 1 (Analytics): renders loading state, prevents false zero emissions on failure, preserves partial data, and retries', async () => {
  const rejectors = [];

  const ui = mountPage('Analytics', {
    get: () => new Promise((_, reject) => {
      rejectors.push(() => reject(new Error('Network down')));
    }),
  });

  // Loading state visible before requests resolve
  assert.match(ui.text(), /Loading analytics…/);
  assert.match(ui.text(), /Loading breakdown…/);
  assert.match(ui.text(), /Loading emission factors…/);

  // Complete failure must not show legitimate zeros or "No data for this period"
  for (const rejectOne of rejectors) rejectOne();
  await ui.flush();
  assert.match(ui.text(), /Analytics unavailable:.*Carbon intensity/);
  assert.match(ui.text(), /Carbon intensity unavailable/);
  assert.match(ui.text(), /Emissions breakdown unavailable/);
  assert.match(ui.text(), /Trend data unavailable/);
  assert.match(ui.text(), /Reference emission factors unavailable/);
  assert.ok(!ui.text().includes('No data for this period'));

  // Retry succeeds partially: breakdown fails, other sections succeed and display
  const retryUi = mountPage('Analytics', {
    get: (url) => {
      if (url.includes('/breakdown')) return Promise.reject(new Error('Breakdown down'));
      if (url.includes('/intensity')) {
        return Promise.resolve({
          data: { carbonIntensityKgPerUnit: 1.72, totalEmissionsKg: 8600, unitsProduced: 5000, productionUnit: 'piece', productionSource: 'reported' },
        });
      }
      if (url.includes('/trends')) {
        return Promise.resolve({ data: [{ period: '2026-11', carbonIntensity: 1.72 }] });
      }
      return Promise.resolve({
        data: [{ _id: 'f1', name: 'Grid Electricity', scope: '2', region: 'India', value: 0.675, unit: 'kgCO2e/kWh', dataQuality: 'measured', source: { name: 'CEA' }, version: 1 }],
      });
    },
  });
  await retryUi.flush();
  assert.match(retryUi.text(), /Analytics unavailable: Emissions breakdown/);
  assert.match(retryUi.text(), /Emissions breakdown unavailable/);
  assert.match(retryUi.text(), /1\.72/);
  assert.match(retryUi.text(), /Grid Electricity/);
});

test('Finding 2 (Activities): surfaces loading, handles list vs summary failures independently, and retries cleanly', async () => {
  let summaryShouldFail = true;
  let listCalls = 0;
  let summaryCalls = 0;

  const ui = mountPage('Activities', {
    get: (url) => {
      if (url.startsWith('/activities')) {
        listCalls += 1;
        return Promise.resolve({
          data: [{ _id: 'act-1', activityType: 'electricity', subType: 'grid', quantity: 100, unit: 'kWh', cost: { amount: 800 }, sourceType: 'manual', calculation: { status: 'calculated', scope: '2', emissions: { value: 67.5 }, emissionFactor: { value: 0.675, unit: 'kgCO2e/kWh', version: 1 } } }],
        });
      }
      summaryCalls += 1;
      return summaryShouldFail
        ? Promise.reject(new Error('Summary unavailable'))
        : Promise.resolve({ data: { total: 67.5, excludedRecords: [] } });
    },
  });

  assert.match(ui.text(), /Loading activities…/);
  await ui.flush();

  // Summary failed independently: ledger still renders while summary failure banner + Retry appear
  assert.match(ui.text(), /Unavailable: Emissions summary/);
  assert.match(ui.text(), /Activity ledger remains available/);
  assert.match(ui.text(), /67\.5 kg CO₂e/);

  // Retry restores summary cleanly
  summaryShouldFail = false;
  await ui.find('button', /^Retry$/).props.onClick();
  await ui.flush();
  assert.equal(listCalls, 2);
  assert.equal(summaryCalls, 2);
  assert.doesNotMatch(ui.text(), /Unavailable:/);

  // List fails independently: activity list error row + Retry shown
  const listFailUi = mountPage('Activities', {
    get: (url) => url.startsWith('/activities')
      ? Promise.reject(new Error('List down'))
      : Promise.resolve({ data: { total: 0, excludedRecords: [] } }),
  });
  await listFailUi.flush();
  assert.match(listFailUi.text(), /Unavailable: Activity list/);
  assert.match(listFailUi.text(), /Activity list unavailable/);
});

test('Finding 3 (Recommendations): handles initial failure, generation failure retry, and deduplicates concurrent generate calls', async () => {
  const recFailUi = mountPage('Recommendations', {
    get: (url) => {
      if (url.includes('/summary')) return Promise.resolve({ data: { totalEmissionsKg: 1000, scope2: 1000 } });
      if (url.includes('/recommendations/investments')) return Promise.resolve({ data: [] });
      return Promise.reject(new Error('Recs offline'));
    },
    post: () => Promise.resolve({ data: {} }),
  });
  await recFailUi.flush();
  assert.match(recFailUi.text(), /Recommendations unavailable/);
  assert.doesNotMatch(recFailUi.text(), /No recommendations for 2026-11 yet/);

  let genCalls = 0;
  let resolveSlowGen;
  let slowMode = false;
  const genUi = mountPage('Recommendations', {
    get: (url) => {
      if (url.includes('/summary')) return Promise.resolve({ data: { totalEmissionsKg: 1000, scope2: 1000 } });
      return Promise.resolve({ data: [] });
    },
    post: (url) => {
      if (url === '/recommendations/generate') {
        genCalls += 1;
        if (slowMode) {
          return new Promise((resolve) => { resolveSlowGen = () => resolve({ data: [] }); });
        }
        return Promise.reject(new Error('Python down'));
      }
      return Promise.resolve({ data: {} });
    },
  });
  await genUi.flush();

  // Failure surfaces generation error AND Retry button
  await genUi.find('button', /Re-evaluate/).props.onClick();
  await genUi.flush();
  assert.equal(genCalls, 1);
  assert.match(genUi.text(), /Recommendation generation failed\. Please retry\./);
  const retryBtn = genUi.find('button', /^Retry$/);
  assert.ok(retryBtn, 'Expected Retry button on generation failure');

  // While generation is in-flight, duplicate clicks do not fire a second POST
  slowMode = true;
  const pendingGen = retryBtn.props.onClick();
  genUi.render();
  await genUi.find('button', /Re-evaluate/).props.onClick();
  assert.equal(genCalls, 2);
  resolveSlowGen();
  await pendingGen;
  await genUi.flush();
  assert.doesNotMatch(genUi.text(), /Recommendation generation failed/);
});

test('Finding 4 (Reports): handles network errors, HTTP errors, invalid PDFs, and preserves valid PDF downloads', async () => {
  const report = {
    _id: 'rep-1',
    title: 'Supplier Carbon Passport',
    reportingPeriod: '2026-11',
    totalEmissions: 1000,
    scope1Emissions: 200,
    scope2Emissions: 500,
    scope3Emissions: 300,
  };
  let mode = 'network';
  let createdUrls = [];
  let revokedUrls = [];
  let clickedDownloads = [];

  const ui = mountPage(
    'Reports',
    {
      get: (url) => {
        if (url === '/reports') return Promise.resolve({ data: [report] });
        if (url.endsWith('/shares')) return Promise.resolve({ data: [] });
        if (url.includes('/preview')) return Promise.resolve({ data: null });
        if (url.endsWith('/download')) {
          if (mode === 'network') return Promise.reject(new Error('ECONNRESET'));
          if (mode === 'http') {
            return Promise.reject({
              response: { status: 404, data: new Blob([JSON.stringify({ error: 'Report file missing' })], { type: 'application/json' }) },
            });
          }
          if (mode === 'invalid-pdf') {
            return Promise.resolve({
              status: 200,
              headers: { 'content-type': 'text/html' },
              data: new Blob(['<html><body>Not a PDF</body></html>'], { type: 'text/html' }),
            });
          }
          return Promise.resolve({
            status: 200,
            headers: { 'content-type': 'application/pdf' },
            data: new Blob(['%PDF-1.4\n%fake\n%%EOF'], { type: 'application/pdf' }),
          });
        }
        return Promise.resolve({ data: [] });
      },
    },
    {
      window: {
        location: { origin: 'https://ecoledger.example' },
        URL: {
          createObjectURL: () => {
            const u = `blob:test-${createdUrls.length + 1}`;
            createdUrls.push(u);
            return u;
          },
          revokeObjectURL: (u) => revokedUrls.push(u),
        },
      },
      document: {
        createElement: () => ({
          href: '',
          download: '',
          click() { clickedDownloads.push(this.download); },
          remove() {},
        }),
        body: { appendChild() {} },
      },
    }
  );
  await ui.flush();

  // 1. Network error
  await ui.find('button', /Download PDF/).props.onClick();
  await ui.flush();
  assert.match(ui.text(), /Network error while downloading PDF/);
  assert.equal(clickedDownloads.length, 0);

  // 2. Unsuccessful HTTP response with JSON Blob error body
  mode = 'http';
  await ui.find('button', /Retry Download/).props.onClick();
  await ui.flush();
  assert.match(ui.text(), /Report file missing/);
  assert.equal(clickedDownloads.length, 0);

  // 3. Invalid non-PDF response payload
  mode = 'invalid-pdf';
  await ui.find('button', /Retry Download/).props.onClick();
  await ui.flush();
  assert.match(ui.text(), /not a valid PDF file/i);
  assert.equal(clickedDownloads.length, 0);

  // 4. Valid PDF succeeds and triggers download + cleanup
  mode = 'valid';
  await ui.find('button', /Retry Download/).props.onClick();
  await ui.flush();
  assert.deepEqual(clickedDownloads, ['Supplier-Carbon-Passport-2026-11.pdf']);
  assert.equal(revokedUrls.length, 1);
  assert.doesNotMatch(ui.text(), /not a valid PDF|Network error/);
});
