const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');
const React = require('react');

const tick = () => new Promise(resolve => setImmediate(resolve));

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
}

function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  if (React.isValidElement(node)) return text(node.props.children);
  return ['string', 'number'].includes(typeof node) ? String(node) : '';
}

function renderReports(api, clipboard) {
  const state = [], effects = [];
  let cursor, effectIndex, tree;
  const hooks = {
    ...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
    useEffect(run, deps) {
      const i = effectIndex++, previous = effects[i];
      if (!previous || !deps || deps.some((d, k) => !Object.is(d, previous.deps[k]))) {
        previous?.cleanup?.();
        effects[i] = { run, deps };
      }
    },
  };
  const pdfDownloadPath = path.join(__dirname, '../src/utils/pdfDownload.js');
  const pdfMod = { exports: {} };
  const pdfCompiled = transformSync(fs.readFileSync(pdfDownloadPath, 'utf8'), { loader: 'js', format: 'cjs' });
  new Function('module', 'exports', 'require', pdfCompiled.code)(pdfMod, pdfMod.exports, require);

  const shareExpiryPath = path.join(__dirname, '../src/utils/shareExpiry.js');
  const shareExpiryMod = { exports: {} };
  const shareExpiryCompiled = transformSync(fs.readFileSync(shareExpiryPath, 'utf8'), { loader: 'js', format: 'cjs' });
  new Function('module', 'exports', 'require', shareExpiryCompiled.code)(shareExpiryMod, shareExpiryMod.exports, require);

  const stubs = {
    react: hooks,
    '../services/api': api,
    '../context/AuthContext': { useAuth: () => ({ selectedPeriod: '2026-11' }) },
    '../components/EmissionFactorVerificationBox': { EmissionFactorVerificationBox: 'section' },
    '../components/TransparencyDisclosuresBox': { TransparencyDisclosuresBox: 'section' },
    '../utils/factorLabels': require('../src/utils/factorLabels.js'),
    '../utils/pdfDownload': pdfMod.exports,
    '../utils/shareExpiry': shareExpiryMod.exports,
    'lucide-react': new Proxy({}, { get: () => 'span' }),
  };
  const file = path.join(__dirname, '../src/pages/Reports.jsx');
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'jsx', format: 'cjs' });
  const mod = { exports: {} };
  new Function('module', 'require', 'window', 'navigator', code)(
    mod, id => stubs[id] || require(id),
    { location: { origin: 'https://ecoledger.example' } }, { clipboard }
  );
  function render() {
    cursor = effectIndex = 0;
    tree = mod.exports.default();
    for (const effect of effects) {
      if (effect.run) {
        effect.cleanup = effect.run();
        effect.run = null;
      }
    }
  }
  render();
  return {
    async flush() { await tick(); render(); },
    find(type, label) { return elements(tree).find(n => n.type === type && text(n).trim() === label); },
    text() { return text(tree); },
  };
}

test('created share link displays its full URL and expiry and can be copied and opened', async () => {
  const token = 'a'.repeat(48);
  const sharePath = '/passport/' + token;
  const expiresAt = '2026-12-31T12:00:00.000Z';
  const report = { _id: 'report', title: 'Passport', totalEmissions: 1,
    scope1Emissions: 1, scope2Emissions: 0, scope3Emissions: 0 };
  const calls = [], copied = [];
  const api = {
    get: async url => ({ data: url === '/reports' ? [report] :
      url.endsWith('/shares') ? [{ _id: 'link', expiresAt }] : null }),
    post: async url => { calls.push(url); return { data: { token, sharePath, expiresAt } }; },
  };
  const ui = renderReports(api, { writeText: async value => { copied.push(value); } });
  await ui.flush();
  await ui.find('button', 'Create 30-day Share Link').props.onClick();
  await ui.flush();
  const url = 'https://ecoledger.example' + sharePath;
  assert.deepEqual(calls, ['/reports/report/share']);
  assert.ok(ui.text().includes(url));
  assert.ok(ui.text().includes('Share link created successfully.'));
  assert.ok(ui.text().includes(new Date(expiresAt).toLocaleDateString()));
  assert.equal(ui.find('a', 'Open Link').props.href, url);
  await ui.find('button', 'Copy Link').props.onClick();
  await ui.flush();
  assert.deepEqual(copied, [url]);
  assert.ok(ui.text().includes('Link copied to clipboard.'));
});

test('share-link expiry formatting matches identically between Reports and public Passport views near UTC midnight', async () => {
  const shareExpiryPath = path.join(__dirname, '../src/utils/shareExpiry.js');
  const shareExpiryMod = { exports: {} };
  const shareExpiryCompiled = transformSync(fs.readFileSync(shareExpiryPath, 'utf8'), { loader: 'js', format: 'cjs' });
  new Function('module', 'exports', 'require', shareExpiryCompiled.code)(shareExpiryMod, shareExpiryMod.exports, require);

  const expiresAt = '2027-01-27T21:30:00.000Z';
  const expected = shareExpiryMod.exports.formatShareExpiry(expiresAt);
  assert.match(expected, /27 Jan 2027, 21:30 UTC/);

  const token = 'b'.repeat(48);
  const report = { _id: 'rep-tz', title: 'Passport', totalEmissions: 100, scope1Emissions: 100, scope2Emissions: 0, scope3Emissions: 0 };
  const reportsUi = renderReports(
    {
      get: async (url) => ({
        data: url === '/reports' ? [report] : url.endsWith('/shares') ? [{ _id: 'link-tz', expiresAt }] : null,
      }),
      post: async () => ({ data: { id: 'link-tz', token, sharePath: '/passport/' + token, expiresAt } }),
    },
    { writeText: async () => {} }
  );
  await reportsUi.flush();
  assert.ok(reportsUi.text().includes(`expires ${expected}`));

  // Mount Passport.jsx with the same authoritative timestamp
  const state = [], effects = [];
  let cursor, effectIndex, tree;
  const hooks = {
    ...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
    useEffect(run, deps) {
      const i = effectIndex++, previous = effects[i];
      if (!previous || !deps || deps.some((d, k) => !Object.is(d, previous.deps[k]))) {
        previous?.cleanup?.();
        effects[i] = { run, deps };
      }
    },
  };
  const stubs = {
    react: hooks,
    'react-router-dom': { useParams: () => ({ token }) },
    '../services/api': {
      get: async () => ({
        data: {
          title: 'Supplier Carbon Passport',
          organizationName: 'GH Manufacturing Pvt. Ltd.',
          reportingPeriod: '2026-05',
          reportId: 'rep-tz',
          industry: 'manufacturing',
          companySize: 'small',
          generatedDate: '2026-12-28',
          expiresAt,
          summary: { total: 100, scope1: 100, scope2: 0, scope3: 0, carbonIntensity: null },
          dataQuality: {},
          activityRows: [],
          evidenceDocuments: [],
          factorSnapshots: [],
          disclosures: [],
        },
      }),
    },
    '../components/EmissionFactorVerificationBox': { EmissionFactorVerificationBox: 'section' },
    '../components/TransparencyDisclosuresBox': { TransparencyDisclosuresBox: 'section' },
    '../utils/factorLabels': { geographicProxyLabels: () => [], pendingFactorNames: () => [] },
    '../utils/shareExpiry': shareExpiryMod.exports,
    'lucide-react': new Proxy({}, { get: () => 'span' }),
  };
  const passportFile = path.join(__dirname, '../src/pages/Passport.jsx');
  const { code } = transformSync(fs.readFileSync(passportFile, 'utf8'), { loader: 'jsx', format: 'cjs' });
  const mod = { exports: {} };
  new Function('module', 'require', code)(mod, (id) => stubs[id] || require(id));
  const renderPassport = () => {
    cursor = effectIndex = 0;
    tree = mod.exports.default();
    for (const effect of effects) {
      if (effect.run) {
        effect.cleanup = effect.run();
        effect.run = null;
      }
    }
  };
  renderPassport();
  await tick();
  renderPassport();
  assert.ok(text(tree).includes(`Link expires: ${expected}`));
});
