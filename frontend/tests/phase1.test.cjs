// Run with node --test tests/phase1.test.cjs from frontend.
// Shallow component tests using the existing JSX compiler. No browser, Vite output or real storage.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');
const React = require('react');

const event = { preventDefault() {} };
const period = '2026-11';
const response = data => Promise.resolve({ data });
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

// Run the real page handlers and effects with deterministic state, requests and timers.
// Only the page itself is rendered. Child charts and icons are left as React elements.
function page(name, api, storage = new Map()) {
  const state = [], refs = [], callbacks = [], effects = [], timers = new Set();
  let cursor, refIndex, cbIndex, effectIndex, tree;
  const hooks = {
    ...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
    useRef(initial) {
      const i = refIndex++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
    useCallback(fn, deps) {
      const i = cbIndex++, previous = callbacks[i];
      if (previous && deps && deps.every((d, k) => Object.is(d, previous.deps[k]))) return previous.fn;
      callbacks[i] = { fn, deps };
      return fn;
    },
    useMemo: fn => fn(),
    useEffect(run, deps) {
      const i = effectIndex++, previous = effects[i];
      if (previous && deps && deps.every((d, k) => Object.is(d, previous.deps[k]))) return;
      previous?.cleanup?.();
      effects[i] = { run, deps };
    },
  };
  const srcModuleCache = new Map();
  function loadSrcModule(relId) {
    const resolved = path.resolve(__dirname, '../src/pages', relId);
    const fullPath = fs.existsSync(resolved) ? resolved : `${resolved}.js`;
    if (srcModuleCache.has(fullPath)) return srcModuleCache.get(fullPath).exports;
    const compiled = transformSync(fs.readFileSync(fullPath, 'utf8'), { loader: 'jsx', format: 'cjs', sourcefile: fullPath });
    const subMod = { exports: {} };
    srcModuleCache.set(fullPath, subMod);
    new Function('module', 'exports', 'require', compiled.code)(
      subMod,
      subMod.exports,
      dep => (dep === 'react' ? hooks : require(dep))
    );
    return subMod.exports;
  }
  const imports = {
    react: hooks, '../services/api': api,
    '../context/AuthContext': { useAuth: () => ({ selectedPeriod: period, organization: api.organization }) },
    '../components/ScopeBadge': { ScopeBadge: 'span' },
    '../components/EmissionFactorVerificationBox': { EmissionFactorVerificationBox: 'section' },
    '../components/TransparencyDisclosuresBox': { TransparencyDisclosuresBox: 'section' },
    '../utils/factorLabels': { getPlainFactorName: item => item.name, geographicProxyLabels: () => [] },
    'lucide-react': new Proxy({}, { get: () => 'span' }),
  };
  const file = path.join(__dirname, '../src', name === 'AuthProvider' ? 'context/AuthContext.jsx' : 'pages/' + name + '.jsx');
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'jsx', format: 'cjs', sourcefile: file });
  const mod = { exports: {} };
  const localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  // Keep a rejected effect local to its test instead of leaking it into the next test.
  const errors = [];
  class EffectPromise extends Promise {
    finally(onFinally) {
      const result = super.finally(onFinally);
      result.catch(error => errors.push(error));
      return result;
    }
  }
  const load = new Function('module', 'require', 'localStorage', 'setTimeout', 'clearTimeout', 'Promise', code);
  load(mod, id => imports[id] || (id.startsWith('../') ? loadSrcModule(id) : require(id)), localStorage,
    fn => { timers.add(fn); return fn; }, fn => timers.delete(fn), EffectPromise);
  const component = mod.exports.default || mod.exports.AuthProvider;
  function render() {
    cursor = refIndex = cbIndex = effectIndex = 0;
    tree = component({});
    for (const effect of effects) {
      if (effect.run) {
        effect.cleanup = effect.run();
        effect.run = null;
      }
    }
  }
  render();
  return {
    render, errors, props: () => tree.props, async flush() { await tick(); await tick(); render(); await tick(); render(); },
    find: (type, pattern = /./) => elements(tree).find(n => n.type === type && pattern.test(text(n))),
    inputs: () => elements(tree).filter(n => n.type === 'input'),
    text: () => text(tree),
    runTimer() {
      const [callback] = timers;
      assert.ok(callback, 'Expected a debounced request');
      timers.delete(callback);
      return callback();
    },
  };
}

async function reviewedInvoice() {
  const extractedData = { confidence: 0, activityType: 'electricity', quantity: 80, unit: 'kWh',
    invoiceNumber: 'INV-123', supplierName: 'Fixture company', billingMonth: period };
  const ui = page('Activities', {
    get: url => response(url.startsWith('/activities') ? [] : {}),
    post: url => response(url.endsWith('/process') ? { _id: 'doc', extractedData } : { _id: 'doc' }),
    patch: () => response({ activity: { _id: 'a' }, summary: { pendingCount: 1,
      excludedRecords: [{ activityId: 'a', status: 'pending_calculation', message: 'Pending calculation' }] } }),
  });
  await ui.flush();
  ui.find('button', /Upload Bill/).props.onClick();
  ui.render();
  ui.inputs().find(i => i.props.type === 'file').props.onChange({ target: { files: [new Blob(['fixture'])] } });
  ui.render();
  await ui.find('form', /Extract Invoice Data/).props.onSubmit(event);
  ui.render();
  assert.ok(ui.find('form', /Verify & Add/), 'Expected human verification form');
  return ui;
}

test('control: upload pre-fills the extracted quantity before confirmation', async () => {
  const ui = await reviewedInvoice();
  assert.ok(ui.inputs().some(i => i.props.value === 80));
});

test('zero extraction confidence is shown as zero', async () => {
  const ui = await reviewedInvoice();
  assert.equal(ui.text().match(/Confidence:\s*(\d+%)/)?.[1], '0%');
});

for (const value of ['INV-123', 'Fixture company']) {
  test('review allows correction of ' + value, async () => {
    const ui = await reviewedInvoice();
    assert.ok(ui.inputs().some(i => i.props.value === value && i.props.onChange && !i.props.disabled));
  });
}

test('pending invoice confirmation never claims recalculation succeeded', async () => {
  const ui = await reviewedInvoice();
  await ui.find('form', /Verify & Add/).props.onSubmit(event);
  await ui.flush();
  assert.ok(!/emissions recalculated/i.test(ui.text()), 'Pending entry reported as calculated');
  assert.ok(/pending|not counted/i.test(ui.text()));
});

async function productionInput(productionSource) {
  const ui = page('Analytics', {
    get: url => response(url.includes('/intensity') ? { unitsProduced: 5000, productionSource } : []),
  });
  await ui.flush();
  return ui.inputs().find(i => i.props.type === 'number').props;
}

test('assumed capacity is never prefilled as reported production', async () => {
  assert.equal((await productionInput('capacity_assumed')).value, '');
});

test('control: actual reported production is prefilled', async () => {
  assert.equal((await productionInput('reported')).value, '5000');
});

test('a shutdown month can be reported with zero production', async () => {
  assert.ok(Number((await productionInput('reported')).min) <= 0);
});

test('a transient session error preserves the stored credential for retry', async () => {
  const storage = new Map([['ecoledger_token', 'synthetic']]);
  const ui = page('AuthProvider', { get: async () => { throw new Error('Offline'); } }, storage);
  await ui.flush();
  assert.ok(storage.has('ecoledger_token'));
});

test('failed passport preview presents a recoverable error', async () => {
  const ui = page('Reports', {
    get: url => url.includes('/preview') ? Promise.reject(new Error('Offline')) : response([]),
  });
  await ui.flush();
  assert.ok(/unable|unavailable|error|retry|failed/i.test(ui.text()), 'Preview error was hidden');
});

test('an unavailable recommendation service cannot turn a valid inventory into zero', async () => {
  const ui = page('Dashboard', {
    get: url => {
      if (url.startsWith('/recommendations')) return Promise.reject(new Error('Scoring offline'));
      if (url.includes('/summary')) return response({ scope2: 675, total: 675 });
      return response([]);
    },
  });
  await ui.flush();
  assert.ok(ui.text().includes('675') || /retry|failed|unavailable/i.test(ui.text()),
    'Dashboard displayed neither the ledger nor an error. Unhandled failures: ' + ui.errors.length);
});

test('sign-in keeps bearer credentials out of persistent browser storage', async () => {
  const storage = new Map();
  const ui = page('AuthProvider', {
    post: () => response({ accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh',
      user: { organizationId: 'fixture' }, organization: { _id: 'fixture' } }),
  }, storage);
  await ui.props().value.login('fixture@example.test', 'synthetic');
  assert.ok(![...storage.values()].some(value => value.startsWith('synthetic-')));
});

test('a zero production capacity survives a profile edit', async () => {
  const ui = page('CompanyProfile', {
    get: () => response([]),
    organization: { name: 'Factory', production: { monthlyCapacity: 0 } },
  });
  await ui.flush();
  assert.equal(Number(ui.inputs().find(i => i.props.type === 'number').props.value), 0);
});

function result(kg) {
  return { totalAnnualEmissionReductionKg: kg, totalAnnualCostSavingsInr: 800,
    totalInvestment: 1000, remainingBudget: 0, npv: 3000, costPerTonneCo2: null, selectedActions: [] };
}

async function optimizer(post) {
  const rec = { _id: 'a', title: 'LED', reportingPeriod: period, estimatedInvestment: 100000,
    annualCostSavings: 5000, annualEmissionReduction: 100, status: 'suggested' };
  const ui = page('Recommendations', {
    get: url => response(url.includes('/summary') ? { scope2: 100 } : url.includes('investments') ? [] : [rec]),
    post: (url, body) => url.endsWith('/frontier') ? response({ points: [] }) : post(body),
  });
  await ui.flush();
  return ui;
}

function changeBudget(ui) {
  ui.inputs().find(i => i.props.type === 'range').props.onChange({ target: { value: 50000 } });
  ui.render();
}

test('a late optimizer response cannot replace the current budget result', async () => {
  let release;
  const ui = await optimizer(({ budget }) => budget === 100000
    ? new Promise(resolve => { release = resolve; }) : response(result(222)));
  const older = ui.runTimer();
  changeBudget(ui);
  await ui.runTimer();
  ui.render();
  assert.ok(ui.text().includes('222 kg/yr'));
  release({ data: result(111) });
  await older;
  ui.render();
  assert.ok(ui.text().includes('222 kg/yr'), 'Stale result replaced the latest budget');
});

test('a failed optimization cannot show an old portfolio as current', async () => {
  const ui = await optimizer(({ budget }) => budget === 100000
    ? response(result(111)) : Promise.reject(new Error('Offline')));
  await ui.runTimer();
  ui.render();
  assert.ok(ui.text().includes('111 kg/yr'));
  changeBudget(ui);
  await ui.runTimer();
  ui.render();
  assert.ok(!ui.text().includes('111 kg/yr') || /stale|retry|failed|unavailable/i.test(ui.text()));
});
