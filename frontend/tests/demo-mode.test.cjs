const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { buildSync, transformSync } = require('esbuild');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { MemoryRouter } = require('react-router-dom');

const file = path.join(__dirname, '../src/pages/DemoMode.jsx');
const bundle = buildSync({ entryPoints: [file], bundle: true, platform: 'node',
  format: 'cjs', packages: 'external', write: false, metafile: true });
function loadDemo(overrides = {}) {
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
    mod, mod.exports, id => overrides[id] || require(id));
  return mod.exports;
}

test('demo uses only bundled sample data and renders its public entry', () => {
  const inputs = Object.keys(bundle.metafile.inputs);
  assert.ok(inputs.every(input => !/services[\\/]api|AuthContext|localModel/.test(input)));
  const { default: DemoMode } = loadDemo();
  const html = renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(DemoMode)));
  assert.match(html, /Demo Mode – Sample Data/);
  assert.match(html, /Cedar Forge Sample Works/);
  assert.match(html, /Carbon footprint dashboard/);
  assert.match(html, /href="\/login"/);
});

test('sample sections render read-only invoices, analytics and budget scenarios', () => {
  const { DemoPanel } = loadDemo();
  const render = (section, budget) => renderToStaticMarkup(React.createElement(DemoPanel, { section, budget }));
  assert.match(render('Invoices'), /disabled=""/);
  assert.match(render('Invoices'), /SAMPLE-101/);
  assert.match(render('Analytics'), /Monthly emissions trend/);
  assert.match(render('Recommendations'), /Repair compressed-air leaks/);
  assert.match(render('Optimizer', 0), /No actions fit this budget/);
  assert.match(render('Optimizer', 100000), /Source more recycled steel/);
  assert.doesNotMatch(render('Recommendations'), /<button/);
});

test('demo navigation persists sections in URL query parameters without an authentication call', () => {
  const { default: DemoMode } = loadDemo();
  const cases = [
    ['/demo', 'Overview', /Carbon footprint dashboard/],
    ['/demo?section=invoices', 'Invoices', /Sample invoice ledger/],
    ['/demo?section=Analytics', 'Analytics', /Monthly emissions trend/],
    ['/demo?section=recommendations', 'Recommendations', /Sample recommendations/],
    ['/demo?section=optimizer', 'Optimizer', /Illustrative budget optimizer/],
  ];
  for (const [entry, section, heading] of cases) {
    const html = renderToStaticMarkup(
      React.createElement(MemoryRouter, { initialEntries: [entry] }, React.createElement(DemoMode))
    );
    assert.match(html, heading);
    assert.match(
      html,
      new RegExp(`aria-current="page"[^>]*>${section}<`)
    );
  }
  const overviewHtml = renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ['/demo'] }, React.createElement(DemoMode))
  );
  for (const slug of ['invoices', 'analytics', 'recommendations', 'optimizer']) {
    assert.match(overviewHtml, new RegExp(`href="/demo\\?section=${slug}"`));
  }
});

test('the public demo route does not mount the session provider; login still does', () => {
  const appFile = path.join(__dirname, '../src/App.jsx');
  const { code } = transformSync(fs.readFileSync(appFile, 'utf8'), { loader: 'jsx', format: 'cjs' });
  const router = require('react-router-dom');
  const { default: DemoMode } = loadDemo();
  for (const [url, expectedProvider] of [['/demo', false], ['/login', true]]) {
    let mounted = false;
    const stubs = {
      'react-router-dom': { ...router, BrowserRouter: ({ children }) =>
        React.createElement(router.MemoryRouter, { initialEntries: [url] }, children) },
      './context/AuthContext': { AuthProvider: ({ children }) => { mounted = true; return children; },
        useAuth: () => ({}) },
      './pages/DemoMode': DemoMode,
    };
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => {
      if (stubs[id]) return stubs[id];
      if (id.startsWith('./')) return () => React.createElement('p', null, id);
      return require(id);
    });
    const html = renderToStaticMarkup(React.createElement(mod.exports.default));
    assert.equal(mounted, expectedProvider);
    assert.match(html, expectedProvider ? /pages\/Login/ : /Demo Mode – Sample Data/);
  }
});
