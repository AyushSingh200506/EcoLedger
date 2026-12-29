const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { buildSync, transformSync } = require('esbuild');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { MemoryRouter, Route, Routes } = require('react-router-dom');

const demoFile = path.join(__dirname, '../src/pages/DemoMode.jsx');
const appFile = path.join(__dirname, '../src/App.jsx');
const sampleFile = path.join(__dirname, '../src/data/demoSample.js');

const demoBundle = buildSync({
  entryPoints: [demoFile],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  define: { 'import.meta.env': '{}' },
  write: false,
  metafile: true,
});

const sampleBundle = buildSync({
  entryPoints: [sampleFile],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  write: false,
  metafile: true,
});

function loadModule(bundle, overrides = {}) {
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
    mod,
    mod.exports,
    (id) => overrides[id] || require(id)
  );
  return mod.exports;
}

test('DemoMode reuses the original Layout component with sidebar nav scoped under /demo and demo badge', () => {
  const inputs = Object.keys(demoBundle.metafile.inputs);
  assert.ok(inputs.some((input) => /components[\\/]Layout\.jsx/.test(input)), 'DemoMode must reuse Layout.jsx');
  assert.ok(inputs.some((input) => /data[\\/]demoSample\.js/.test(input)), 'DemoMode must load static demoSample.js');

  const { default: DemoMode } = loadModule(demoBundle);
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/demo'] },
      React.createElement(
        Routes,
        null,
        React.createElement(
          Route,
          { path: '/demo', element: React.createElement(DemoMode) },
          React.createElement(Route, { index: true, element: React.createElement('h1', null, 'Carbon Footprint Dashboard') })
        )
      )
    )
  );

  assert.match(html, /Demo Mode · Sample Data/);
  assert.match(html, /Cedar Forge Precision Works/);
  assert.match(html, /Exit Demo/);
  for (const slug of ['activities', 'documents', 'analytics', 'recommendations', 'simulator', 'reports', 'profile']) {
    assert.match(html, new RegExp(`href="/demo/${slug}"`));
  }
});

test('static demo sample responder serves all dashboard/app sections, simulations, and rejects writes as read-only', async () => {
  const { handleDemoApiRequest } = loadModule(sampleBundle);

  const summaryRes = await handleDemoApiRequest({ method: 'get', url: '/calculations/summary?period=2026-05' });
  assert.equal(summaryRes.status, 200);
  assert.ok(summaryRes.data.total > 0);
  assert.equal(summaryRes.data.hasUnverifiedFactors, true);
  assert.equal(summaryRes.data.hasGeographicProxies, true);

  const activitiesRes = await handleDemoApiRequest({ method: 'get', url: '/activities?period=2026-05' });
  assert.equal(activitiesRes.status, 200);
  assert.equal(activitiesRes.data.length, 5);

  const filteredActivities = await handleDemoApiRequest({ method: 'get', url: '/activities?period=2026-05&scope=2' });
  assert.equal(filteredActivities.data.length, 1);

  for (const endpoint of [
    '/calculations/trends',
    '/calculations/breakdown?period=2026-05',
    '/calculations/intensity?period=2026-05',
    '/calculations/factors',
    '/documents',
    '/recommendations?period=2026-05',
    '/recommendations/investments/all',
    '/reports',
    '/reports/preview?period=2026-05',
    '/reports/demo-passport-2026-05/shares',
    '/organizations/me/members',
  ]) {
    const res = await handleDemoApiRequest({ method: 'get', url: endpoint });
    assert.equal(res.status, 200, `Expected 200 for ${endpoint}`);
  }

  const simRes = await handleDemoApiRequest({
    method: 'post',
    url: '/recommendations/simulate',
    data: { period: '2026-05', electricityReductionPct: 20, dieselReductionPct: 50, materialSubstitutionPct: 50, solarGenerationKwh: 1000 },
  });
  assert.equal(simRes.status, 200);
  assert.ok(simRes.data.projectedTotalKg < simRes.data.baselineTotalKg);

  const optRes = await handleDemoApiRequest({
    method: 'post',
    url: '/recommendations/optimize',
    data: { period: '2026-05', budget: 100000, mode: 'max_co2', maxPaybackMonths: 48 },
  });
  assert.equal(optRes.status, 200);
  assert.ok(optRes.data.selectedActions.length > 0);

  const frRes = await handleDemoApiRequest({
    method: 'post',
    url: '/recommendations/frontier',
    data: { period: '2026-05', maxPaybackMonths: 48 },
  });
  assert.equal(frRes.status, 200);
  assert.ok(frRes.data.points.length >= 2);

  for (const writeReq of [
    { method: 'post', url: '/activities', data: {} },
    { method: 'delete', url: '/activities/demo-act-0501' },
    { method: 'post', url: '/documents/upload' },
    { method: 'put', url: '/organizations/me', data: {} },
    { method: 'post', url: '/calculations/run', data: {} },
    { method: 'post', url: '/recommendations/generate', data: {} },
    { method: 'patch', url: '/recommendations/rec-1/status', data: { status: 'accepted' } },
    { method: 'post', url: '/reports/generate', data: {} },
    { method: 'post', url: '/reports/demo-passport-2026-05/share' },
    { method: 'get', url: '/reports/demo-passport-2026-05/download' },
  ]) {
    await assert.rejects(
      () => handleDemoApiRequest(writeReq),
      (err) => err?.response?.status === 403 && err?.response?.data?.isDemoReadOnly === true
    );
  }
});

test('App routes /demo/* through DemoMode using the real page components without mounting AuthProvider; /login still mounts AuthProvider', () => {
  const { code } = transformSync(fs.readFileSync(appFile, 'utf8'), { loader: 'jsx', format: 'cjs' });
  const router = require('react-router-dom');
  const { default: DemoMode } = loadModule(demoBundle);

  for (const [url, expectedProvider, expectedMarker] of [
    ['/demo', false, /pages\/Dashboard/],
    ['/demo/activities', false, /pages\/Activities/],
    ['/demo/analytics', false, /pages\/Analytics/],
    ['/demo/recommendations', false, /pages\/Recommendations/],
    ['/demo/simulator', false, /pages\/Simulator/],
    ['/demo/reports', false, /pages\/Reports/],
    ['/demo/documents', false, /pages\/Documents/],
    ['/demo/profile', false, /pages\/CompanyProfile/],
    ['/login', true, /pages\/Login/],
  ]) {
    let mounted = false;
    const stubs = {
      'react-router-dom': {
        ...router,
        BrowserRouter: ({ children }) =>
          React.createElement(router.MemoryRouter, { initialEntries: [url] }, children),
      },
      './context/AuthContext': {
        AuthProvider: ({ children }) => {
          mounted = true;
          return children;
        },
        useAuth: () => ({}),
      },
      './pages/DemoMode': DemoMode,
      './services/api': { default: { setDemoHandler: () => {} }, setDemoHandler: () => {} },
    };
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', code)(mod, mod.exports, (id) => {
      if (stubs[id]) return stubs[id];
      if (id.startsWith('./pages/') || id.startsWith('./components/')) {
        return () => React.createElement('p', null, id);
      }
      if (id.startsWith('./')) return () => React.createElement('p', null, id);
      return require(id);
    });
    const html = renderToStaticMarkup(React.createElement(mod.exports.default));
    assert.equal(mounted, expectedProvider, `AuthProvider expectation for ${url}`);
    assert.match(html, expectedMarker, `Page component expectation for ${url}`);
  }
});
