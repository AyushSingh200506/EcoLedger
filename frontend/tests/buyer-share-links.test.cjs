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

  const stubs = {
    react: hooks,
    '../services/api': api,
    '../context/AuthContext': { useAuth: () => ({ selectedPeriod: '2026-11' }) },
    '../components/EmissionFactorVerificationBox': { EmissionFactorVerificationBox: 'section' },
    '../components/TransparencyDisclosuresBox': { TransparencyDisclosuresBox: 'section' },
    '../utils/factorLabels': require('../src/utils/factorLabels.js'),
    '../utils/pdfDownload': pdfMod.exports,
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
